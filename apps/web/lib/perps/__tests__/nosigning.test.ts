import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../../", import.meta.url).pathname;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === "__tests__" || name === "node_modules") return [];
    const p = join(dir, name);
    return statSync(p).isDirectory() ? sources(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

/** The server builds, inspects and forwards; wallets sign. Nothing under perps (server side) may import or call signing. */
const FORBIDDEN: [string, RegExp][] = [
  ["@solana/signers", /@solana\/signers/],
  ["@solana/web3.js", /@solana\/web3\.js/],
  ["the Phoenix Rise SDK (kit 4; not used, see lib/perps/phoenix.ts)", /@ellipsis-labs\/rise/],
  ["tweetnacl / nacl", /tweetnacl|from ["']nacl/],
  ["noble ed25519 signing", /@noble\/(curves|ed25519)/],
  ["key signer constructors", /createKeyPairSigner|createSignerFromKeyPair|generateKeyPair|generateKeyPairSigner|createNoopSigner/],
  ["transaction signing", /signTransaction|partiallySignTransaction|signTransactionMessage|signBytes|signAndSend/],
  ["node crypto signing", /\bcreateSign\b|\bcreatePrivateKey\b|crypto\.sign\b|\bsign\(\s*null/],
  ["private key material", /PRIVATE_KEY|SECRET_KEY|secretKey|privateKey|Keypair/],
];

describe("no server-side signing under perps", () => {
  const files = [...sources(join(ROOT, "lib/perps")), ...sources(join(ROOT, "app/api/perps"))];

  it("scans the perps sources", () => expect(files.length).toBeGreaterThan(15));

  for (const [label, re] of FORBIDDEN) {
    it(`has no ${label}`, () => {
      const hits = files.filter((f) => re.test(readFileSync(f, "utf8").replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "")));
      expect(hits.map((f) => f.replace(ROOT, ""))).toEqual([]);
    });
  }

  it("only verifies signatures (the wallet's signature is checked through the swap inspector's verifySigned)", () => {
    expect(readFileSync(join(ROOT, "lib/perps/inspect.ts"), "utf8")).toContain("swapVerifySigned");
  });

  it("the package manifest does not depend on the Phoenix SDK", () => {
    expect(readFileSync(join(ROOT, "package.json"), "utf8")).not.toContain("@ellipsis-labs");
  });
});
