// Perps with Solflare and Phantom (plan perps-wallet-lighthouse, #160 for perps): a wallet that appends Lighthouse
// assertions or changes the compute budget while signing is accepted only through verifySignedEquivalent, and only for
// exactly those changes. Every refusal below would otherwise send a transaction that is not the inspected one.
import { getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder, getTransactionEncoder } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { LIGHTHOUSE } from "@/lib/swap/resolved";
import { testWallet, walletSign } from "@/lib/swap/__tests__/harness";
import { messageHashOf, verifySignedEquivalent } from "../inspect";
import { COMPUTE_BUDGET } from "../pins";
import { PerpsError } from "../types";
import { IX, indexOfIx, ixsOf, STRANGER, TAKER, txOf } from "./harness";

const CAP = 1_000_000n; // PERPS_MAX_PRIORITY_LAMPORTS default

type Msg = {
  version: 0;
  header: { numSignerAccounts: number; numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number };
  staticAccounts: string[];
  lifetimeToken: string;
  instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[];
  addressTableLookups?: { lookupTableAddress: string; writableIndexes: number[]; readonlyIndexes: number[] }[];
};

const decodeMsg = (b64: string): Msg => {
  const tx = getTransactionDecoder().decode(new Uint8Array(Buffer.from(b64, "base64")));
  const m = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as never as Msg;
  return { ...m, header: { ...m.header }, staticAccounts: [...m.staticAccounts], instructions: m.instructions.map((i) => ({ ...i, accountIndices: [...(i.accountIndices ?? [])], data: new Uint8Array(i.data ?? []) })) };
};
const encode = (m: Msg, signatures: Record<string, Uint8Array | null>) => {
  const messageBytes = new Uint8Array(getCompiledTransactionMessageEncoder().encode(m as never));
  return { messageBytes, base64: Buffer.from(getTransactionEncoder().encode({ messageBytes, signatures } as never)).toString("base64") };
};
const hashOf = (b64: string) => messageHashOf(getTransactionDecoder().decode(new Uint8Array(Buffer.from(b64, "base64"))).messageBytes);

/** The recorded market open, rewritten for a test wallet we can sign with (the fixture's taker has no key). */
function setup(name = "build_market_open") {
  const w = testWallet();
  const ixs = ixsOf(name).map((ix) => ({ ...ix, keys: ix.keys.map((k) => ({ ...k, pubkey: k.pubkey === TAKER ? w.address : k.pubkey })) }));
  const prepared = txOf(ixs, { feePayer: w.address });
  /** The wallet signs `m` (after `edit`) the way a real wallet does: over the final message bytes. */
  const sign = (edit: (m: Msg) => void = () => {}, signer = w) => {
    const m = decodeMsg(prepared);
    edit(m);
    const signers = m.staticAccounts.slice(0, m.header.numSignerAccounts);
    const unsigned = encode(m, Object.fromEntries(signers.map((s) => [s, null])));
    return encode(m, Object.fromEntries(signers.map((s) => [s, s === w.address ? walletSign(signer, unsigned.messageBytes) : null]))).base64;
  };
  return { w, prepared, hash: hashOf(prepared), sign };
}

/** Append a read-only, non-signer static account (the end of the static list) and return its index. */
function addReadonly(m: Msg, key: string): number {
  m.staticAccounts.push(key);
  m.header.numReadonlyNonSignerAccounts += 1;
  return m.staticAccounts.length - 1;
}

/** What Solflare and Phantom do: a Lighthouse assertion on an account the transaction already names, appended last. */
function lighthouse(m: Msg, accountIndex = 0) {
  const p = addReadonly(m, LIGHTHOUSE);
  m.instructions.push({ programAddressIndex: p, accountIndices: [accountIndex], data: new Uint8Array([4, 1, 0, 0, 0, 0, 0, 0, 0]) });
}

/** Set the SetComputeUnitPrice of the transaction (micro-lamports per CU). */
function price(m: Msg, micro: bigint) {
  const budget = m.staticAccounts.indexOf(COMPUTE_BUDGET);
  const ix = m.instructions.find((i) => i.programAddressIndex === budget && i.data?.[0] === 3)!;
  const d = new Uint8Array(9);
  d[0] = 3;
  new DataView(d.buffer).setBigUint64(1, micro, true);
  ix.data = d;
}

const rejects = async (p: Promise<unknown>, re: RegExp) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(PerpsError);
    expect((e as PerpsError).code).toBe("inspection_failed");
    expect((e as PerpsError).message).toMatch(re);
    return;
  }
  throw new Error("expected a refusal");
};

describe("verifySignedEquivalent: Backpack (the wallet changes nothing)", () => {
  it("accepts the identical bytes with or without the prepared transaction, and reports no edits", async () => {
    const s = setup();
    const signed = s.sign();
    expect(await verifySignedEquivalent(signed, s.hash, s.w.address, undefined, CAP)).toBeNull();
    expect(await verifySignedEquivalent(signed, s.hash, s.w.address, s.prepared, CAP)).toBeNull();
  });
});

describe("verifySignedEquivalent: Solflare and Phantom (Lighthouse + budget)", () => {
  it("accepts an appended Lighthouse assertion and a changed priority within the cap, and names the edits", async () => {
    const s = setup();
    const signed = s.sign((m) => {
      lighthouse(m);
      price(m, 50_000n);
    });
    const edits = await verifySignedEquivalent(signed, s.hash, s.w.address, s.prepared, CAP);
    expect(edits).toMatch(/added: lighthouse/);
    expect(edits).toMatch(/budget changed/);
    expect(edits).not.toContain(s.w.address);
  });

  it("accepts a trader's first isolated order with Phoenix's register_trader in front (#418) under the same edits", async () => {
    const w = testWallet();
    const base = ixsOf("build_market_open").map((ix) => ({ ...ix, keys: ix.keys.map((k) => ({ ...k, pubkey: k.pubkey === TAKER ? w.address : k.pubkey })) }));
    const reg = structuredClone(base[indexOfIx(base, IX.reallocTrader)]!);
    reg.data = [...IX.registerTrader, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1];
    const prepared = txOf([reg, ...base], { feePayer: w.address });
    const m = decodeMsg(prepared);
    lighthouse(m);
    const signers = m.staticAccounts.slice(0, m.header.numSignerAccounts);
    const unsigned = encode(m, Object.fromEntries(signers.map((k) => [k, null])));
    const signed = encode(m, { [w.address]: walletSign(w, unsigned.messageBytes) }).base64;
    expect(await verifySignedEquivalent(signed, hashOf(prepared), w.address, prepared, CAP)).toMatch(/lighthouse/);
  });
});

describe("verifySignedEquivalent refuses everything else (fail closed)", () => {
  it("a changed transaction without the prepared one: today's refusal", async () => {
    const s = setup();
    await rejects(verifySignedEquivalent(s.sign((m) => lighthouse(m)), s.hash, s.w.address, undefined, CAP), /differs from the inspected one/);
  });

  it("a prepared transaction that is not the inspected one (hash bound)", async () => {
    const s = setup();
    const other = setup().prepared;
    await rejects(verifySignedEquivalent(s.sign((m) => lighthouse(m)), s.hash, s.w.address, other, CAP), /not the inspected one/);
  });

  it("Lighthouse naming an account the transaction does not name", async () => {
    const s = setup();
    const signed = s.sign((m) => {
      const foreign = addReadonly(m, STRANGER);
      lighthouse(m, foreign);
    });
    await rejects(verifySignedEquivalent(signed, s.hash, s.w.address, s.prepared, CAP), /foreign account/);
  });

  it("a changed byte in a Phoenix instruction", async () => {
    const s = setup();
    const signed = s.sign((m) => {
      lighthouse(m);
      const phx = m.instructions.find((i) => (i.data?.length ?? 0) > 9)!;
      const d = phx.data!;
      d[d.length - 1] = (d[d.length - 1] ?? 0) ^ 1;
    });
    await rejects(verifySignedEquivalent(signed, s.hash, s.w.address, s.prepared, CAP), /instruction #\d+ differs \(data\)/);
  });

  it("an extra instruction of a program the transaction does not run", async () => {
    const s = setup();
    const signed = s.sign((m) => {
      const p = addReadonly(m, "Stake11111111111111111111111111111111111111");
      m.instructions.push({ programAddressIndex: p, accountIndices: [0], data: new Uint8Array([1]) });
    });
    await rejects(verifySignedEquivalent(signed, s.hash, s.w.address, s.prepared, CAP), /program not allowed/);
  });

  it("a priority fee above PERPS_MAX_PRIORITY_LAMPORTS", async () => {
    const s = setup();
    const signed = s.sign((m) => {
      lighthouse(m);
      price(m, 10_000_000_000n);
    });
    await rejects(verifySignedEquivalent(signed, s.hash, s.w.address, s.prepared, CAP), /network fee above the cap/);
  });

  it("another blockhash", async () => {
    const s = setup();
    const signed = s.sign((m) => {
      lighthouse(m);
      m.lifetimeToken = "11111111111111111111111111111111";
    });
    await rejects(verifySignedEquivalent(signed, s.hash, s.w.address, s.prepared, CAP), /blockhash differs/);
  });

  it("lookup tables the wallet added", async () => {
    const s = setup();
    const signed = s.sign((m) => {
      m.addressTableLookups = [{ lookupTableAddress: STRANGER, writableIndexes: [], readonlyIndexes: [0] }];
    });
    await rejects(verifySignedEquivalent(signed, s.hash, s.w.address, s.prepared, CAP), /lookup tables/);
  });

  it("an extra signer the wallet added (fee payer stays the taker)", async () => {
    const s = setup();
    const extra = testWallet().address;
    const signed = s.sign((m) => {
      // A second writable signer right after the fee payer: every later index shifts by one.
      m.staticAccounts.splice(1, 0, extra);
      m.header.numSignerAccounts += 1;
      for (const ix of m.instructions) {
        ix.programAddressIndex += ix.programAddressIndex >= 1 ? 1 : 0;
        ix.accountIndices = (ix.accountIndices ?? []).map((i) => (i >= 1 ? i + 1 : i));
      }
    });
    await rejects(verifySignedEquivalent(signed, s.hash, s.w.address, s.prepared, CAP), /extra signer/);
  });

  it("Lighthouse naming a signer other than the taker (the onboarder of a registration)", async () => {
    const w = testWallet();
    const onboarder = testWallet().address;
    const base = ixsOf("build_market_open").map((ix) => ({ ...ix, keys: ix.keys.map((k) => ({ ...k, pubkey: k.pubkey === TAKER ? w.address : k.pubkey })) }));
    // The prepared transaction already carries a second signer, as a registration carries Phoenix's onboarder.
    const first = base[0]!;
    const withCosigner = [{ ...first, keys: [...first.keys, { pubkey: onboarder, isSigner: true, isWritable: false }] }, ...base.slice(1)];
    const prepared = txOf(withCosigner, { feePayer: w.address });
    const m = decodeMsg(prepared);
    lighthouse(m, m.staticAccounts.indexOf(onboarder));
    const signers = m.staticAccounts.slice(0, m.header.numSignerAccounts);
    const unsigned = encode(m, Object.fromEntries(signers.map((k) => [k, null])));
    const signed = encode(m, Object.fromEntries(signers.map((k) => [k, k === w.address ? walletSign(w, unsigned.messageBytes) : null]))).base64;
    await rejects(verifySignedEquivalent(signed, hashOf(prepared), w.address, prepared, CAP), /foreign signer/);
  });

  it("a changed account role (an account made writable)", async () => {
    const s = setup();
    const signed = s.sign((m) => {
      lighthouse(m);
      // Turn the last read-only non-signer before Lighthouse into a writable one: roles of kept instructions change.
      m.header.numReadonlyNonSignerAccounts -= 1;
    });
    await rejects(verifySignedEquivalent(signed, s.hash, s.w.address, s.prepared, CAP), /differs \((roles|accounts)\)|foreign account/);
  });

  it("a signature that is not the taker's over the signed message", async () => {
    const s = setup();
    const signed = s.sign((m) => lighthouse(m), testWallet());
    await rejects(verifySignedEquivalent(signed, s.hash, s.w.address, s.prepared, CAP), /invalid taker signature/);
  });
});
