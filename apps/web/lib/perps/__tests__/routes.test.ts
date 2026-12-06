import { createHash } from "node:crypto";
import { getBase58Decoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder, getTransactionEncoder } from "@solana/kit";
import { LIGHTHOUSE } from "@/lib/swap/resolved";
import { walletSign } from "@/lib/swap/__tests__/harness";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHOENIX_IX, traderAccount } from "../pins";
import { FLIGHT_PROGRAM } from "../pins";
import { hawkeyeLiquidationData, hawkeyeMarginData, BUILDER_STATE_OF_TEST_BUILDER, builderStateData, BUILDER_AUTHORITY, BUILDER_COLLECTOR, BUILDER_ENV, builderAnswer, fixture, jsonRes, KEYS, MARKET_SOL, MARKET_SYMBOL_BY_ADDRESS, MARKETS, marketAccountData, POSITION, pythAccountData, PYTH_SYMBOL_BY_ADDRESS, sha256Hex, signedTx, STRANGER, TAKER, testWallet, traderAccountData, USER_ID, type BuilderRequest } from "./harness";
import { cancelAllIx } from "../ix";
import { HAWKEYE_IX, HAWKEYE_PROGRAM } from "../hawkeye";

const h = vi.hoisted(() => {
  const state = {
    authError: null as { name: string; status?: number; code?: string; message: string } | null,
    user: { id: "aaaaaaaa-0000-4000-8000-000000000001" } as Record<string, unknown> | null,
    link: null as string | null,
    ack: true,
    ackError: false,
    /** public.legal_accepted's answer (the terms gate), or "error" for a failed lookup. */
    terms: true as boolean | "error",
    row: null as Record<string, unknown> | null,
    history: [] as unknown[],
    rate: (_key: string) => true,
    /** Table holding a landed intent for the session user (a proven account), or null. */
    landed: null as string | null,
    /** Taker with a landed perps deposit/order intent of the session user (a perps footprint), or null. */
    footprint: null as string | null,
    footprintUser: "aaaaaaaa-0000-4000-8000-000000000001",
    footprintStatus: "landed",
    footprintKind: "deposit",
    footprintError: false,
    /** public.sanctions_screens rows by key. */
    screens: new Map<string, { sanctioned: boolean; checked_at: string }>(),
    rpc: [] as { name: string; args: Record<string, unknown> }[],
    claim: true,
    /** What perps_take_resend hands back (the stored signed bytes when a rebroadcast is due, else null). */
    resend: null as string | null,
    /** Runs when perps_claim_execute is called (e.g. a newer prepare superseded the row meanwhile). */
    onClaim: null as (() => void) | null,
    createError: false,
    noSupabase: false,
  };
  const chain = (result: () => unknown) => {
    const c: Record<string, unknown> = {};
    for (const m of ["select", "eq", "order", "limit", "returns"]) c[m] = () => c;
    c.maybeSingle = async () => ({ data: result() });
    c.then = (resolve: (v: unknown) => unknown) => resolve({ data: state.history, error: null });
    return c;
  };
  const userClient = {
    auth: { getUser: async () => (state.user ? { data: { user: state.user }, error: null } : { data: { user: null }, error: state.authError ?? { name: "AuthSessionMissingError", message: "no" } }) },
    from: () => chain(() => state.row),
  };
  const service = {
    from: (table: string) => {
      const c: Record<string, unknown> = {};
      c.select = () => c;
      c.eq = (col: string, v: unknown) => {
        (c as { f?: Record<string, unknown> }).f = { ...((c as { f?: Record<string, unknown> }).f ?? {}), [col]: v };
        return c;
      };
      c.gte = (col: string, v: unknown) => {
        (c as { since?: string }).since = String(v);
        void col;
        return c;
      };
      c.limit = () => c;
      c.in = (col: string, v: unknown) => {
        (c as { kinds?: unknown }).kinds = v;
        void col;
        return c;
      };
      c.upsert = async (row: { key: string; sanctioned: boolean; checked_at: string }) => {
        if (table !== "sanctions_screens") return { data: null, error: { message: "x" } };
        state.screens.set(row.key, { sanctioned: row.sanctioned, checked_at: row.checked_at });
        return { data: null, error: null };
      };
      c.maybeSingle = async () => {
        const sf = (c as { f?: Record<string, unknown> }).f ?? {};
        if (table === "sanctions_screens") {
          const row = state.screens.get(String(sf.key));
          const since = (c as { since?: string }).since;
          return { data: row && (!since || row.checked_at >= since) ? { sanctioned: row.sanctioned, checked_at: row.checked_at } : null, error: null };
        }
        if (table === "perps_intents" && "taker" in sf) {
          if (state.footprintError) return { data: null, error: { message: "x" } };
          // One stored intent, filtered like Postgres would: every filter the query sets must hold; a missing one does not constrain.
          const kinds = (c as { kinds?: unknown }).kinds as string[] | undefined;
          const i: Record<string, string | null> = { user_id: state.footprintUser, taker: state.footprint, status: state.footprintStatus, kind: state.footprintKind };
          const match = i.taker !== null && Object.entries(sf).every(([col, v]) => i[col] === v) && (!kinds || kinds.includes(i.kind!));
          return { data: match ? { id: "footprint" } : null, error: null };
        }
        if (table === "swap_intents" || table === "perps_intents") return { data: state.landed === table ? { id: "landed" } : null, error: null };
        const f = (c as { f?: Record<string, unknown> }).f ?? {};
        if (table === "perps_acks") return state.ackError ? { data: null, error: { message: "x" } } : { data: state.ack ? { version: "1" } : null, error: null };
        if (table === "wallet_links") return { data: state.link && f.wallet === state.link ? { wallet: state.link } : null, error: null };
        return { data: null, error: { message: "x" } };
      };
      return c;
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      state.rpc.push({ name, args });
      if (name === "rate_limit_hit") return { data: state.rate(String(args.p_key)), error: null };
      // The sharded global counters' total (observeGlobal): past the alert when every shard is refused.
      if (name === "rate_limit_sum") return { data: (args.p_keys as string[]).every((k) => !state.rate(k)) ? 1_000_000 : 0, error: null };
      if (name === "legal_accepted") return state.terms === "error" ? { data: null, error: { message: "x" } } : { data: state.terms, error: null };
      if (name === "perps_create_intent") return state.createError ? { data: null, error: { message: "x" } } : { data: "11111111-2222-4333-8444-555555555555", error: null };
      if (name === "perps_claim_execute") {
        state.onClaim?.();
        return { data: state.claim, error: null };
      }
      if (name === "perps_take_resend") return { data: state.resend, error: null };
      return { data: null, error: null };
    },
  };
  return { state, userClient, service };
});

vi.mock("@/lib/env", () => ({
  publicEnv: { NEXT_PUBLIC_SUPABASE_URL: "http://supabase.test", NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon", NEXT_PUBLIC_SITE_URL: "https://app.test" },
  supabaseConfigured: () => true,
}));
vi.mock("@/lib/supabase/server", () => ({ supabaseServer: async () => (h.state.noSupabase ? null : h.userClient) }));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => h.service }));
// These tests are about the routes' answers, not the pace of Phoenix requests (lib/venue/__tests__/pacer.test.ts is): every
// request gets its turn at once. The real pacer would make a test that sends dozens of requests in a few ms wait seconds.
vi.mock("@/lib/venue/phoenixPacer", () => ({ perpsPacer: { take: async () => undefined }, phoenixPacer: { take: async () => undefined } }));
// /status schedules the fill read of a landed order with after() (plan perps-fills S1): captured here, never run by these tests.
const afterCalls = vi.hoisted(() => ({ list: [] as unknown[], throws: false, hook: null as ((fn: unknown) => void) | null }));
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: unknown) => {
    if (afterCalls.throws) throw new Error("after() outside a request scope");
    afterCalls.hook?.(fn);
    afterCalls.list.push(fn);
  },
}));

import { POST as ackPOST } from "@/app/api/perps/ack/route";
import { POST as cancelPOST } from "@/app/api/perps/cancel/route";
import { POST as closePOST } from "@/app/api/perps/close/route";
import { POST as depositPOST } from "@/app/api/perps/deposit/route";
import { POST as executePOST } from "@/app/api/perps/execute/route";
import { GET as historyGET } from "@/app/api/perps/history/route";
import { GET as marketsGET } from "@/app/api/perps/markets/route";
import { POST as orderPOST } from "@/app/api/perps/order/route";
import { POST as registerPOST } from "@/app/api/perps/register/route";
import { GET as statusGET } from "@/app/api/perps/status/route";
import { GET as traderGET } from "@/app/api/perps/trader/route";
import { POST as withdrawPOST } from "@/app/api/perps/withdraw/route";
import { clearSwapCaches } from "@/lib/swap/cache";
import { clearPhoenixCaches } from "../phoenix";
import { paidScope, upstreamOpen } from "@/lib/swap/upstream";
import { inviteStatus } from "../phoenix";
import { simulate, tokenBalanceRaw } from "../rpc";
import { PerpsError } from "../types";

const API = "https://perp-api.phoenix.trade";
const RPC = "https://api.mainnet-beta.solana.com";
const HELIUS_RPC = "https://mainnet.helius-rpc.com/?api-key=test";
const ALL_OWNED = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";

type Net = {
  state?: unknown | null;
  status?: Record<string, unknown>;
  invite?: boolean | "down";
  /** What Phoenix's API says about the markets (default: the recorded list). */
  markets?: unknown[];
  simulation?: { err: unknown; logs?: string[] } | "down";
  /** unitsConsumed the simulation reports (default 700_000), or "none" for a node that leaves it out. */
  units?: number | "none";
  /** Per simulated compute budget: an error for that budget only (e.g. only the rebuilt, tighter transaction fails), or "busy" for a 429. */
  simulationAt?: (cuLimit: number | null) => unknown;
  /** Per simulated compute budget: the logs of that simulation (overrides simulation.logs). */
  simulationLogsAt?: (cuLimit: number | null) => string[] | undefined;
  /** Per simulated compute budget: the isolated subaccount's collateral after the transaction (overrides childCollateral). */
  childCollateralAt?: (cuLimit: number | null) => bigint | undefined;
  owner?: string;
  mark?: number;
  usdc?: string;
  sol?: number | "down";
  send?: "ok" | "reject" | "down";
  /** Phoenix's answer to send-register-ixs: an HTTP status other than 200 (default 200 with a signature). */
  registerSend?: number;
  sigStatus?: unknown;
  height?: number;
  /** getRecentPrioritizationFees (micro-lamports per CU), or "down". Default: the RPC does not answer it (the floor is used). */
  prioFees?: number[] | "down";
  /** Helius getPriorityFeeEstimate's priorityFeeEstimate (only asked when the RPC is Helius). */
  heliusFee?: number;
  /** Pyth's price for the market being traded (default: Phoenix's mark), "missing" = no account, or an object to age it / change its verification. */
  oracle?: number | "missing" | { price?: number; ageSeconds?: number; verification?: number; conf?: number };
  /** Overrides what the market account says on-chain, and who owns it. */
  market?: { tickSize?: number; decimals?: number; symbol?: string; owner?: string; missing?: boolean };
  /** What the simulation reports as the isolated subaccount's collateral after the transaction (raw USDC). */
  childCollateral?: bigint;
  /** What Flight's builder_state account says on-chain (default: exactly the configured builder), or "missing". */
  builderState?: "missing" | (Parameters<typeof builderStateData>[0] & { owner?: string });
  /**
   * What Hawkeye answers in a view simulation (default: no return data, i.e. unavailable): `margin` for view_margin alone (pre-trade),
   * `after` for view_margin behind an order (post-trade), `liq` for view_liquidation_price; `programId` overrides who set the return data.
   */
  hawkeye?: { margin?: Buffer; after?: Buffer; liq?: Buffer; programId?: string };
};

/** Which Hawkeye view the simulated transaction ends with, and whether a Flight-wrapped order runs before it. */
function hawkeyeViewOf(base64: string): { view: "margin" | "liq" | null; withOrder: boolean } {
  const tx = getTransactionDecoder().decode(new Uint8Array(Buffer.from(base64, "base64")));
  const m = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as { staticAccounts: readonly string[]; instructions: readonly { programAddressIndex: number; data?: Uint8Array }[] };
  const keys = m.staticAccounts;
  const last = m.instructions.at(-1)!;
  const withOrder = m.instructions.some((i) => keys[i.programAddressIndex] === FLIGHT_PROGRAM);
  if (keys[last.programAddressIndex] !== HAWKEYE_PROGRAM) return { view: null, withOrder };
  const d = Buffer.from(last.data ?? new Uint8Array()).subarray(0, 8);
  return { view: d.equals(Buffer.from(HAWKEYE_IX.viewMargin)) ? "margin" : d.equals(Buffer.from(HAWKEYE_IX.viewLiquidationPrice)) ? "liq" : null, withOrder };
}
/** The SetComputeUnitLimit of a built transaction, or null when it has none (registration). */
function cuLimitOf(base64: string): number | null {
  const tx = getTransactionDecoder().decode(new Uint8Array(Buffer.from(base64, "base64")));
  const m = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as { staticAccounts: readonly string[]; instructions: readonly { programAddressIndex: number; data?: Uint8Array }[] };
  const ix = m.instructions.find((i) => m.staticAccounts[i.programAddressIndex] === "ComputeBudget111111111111111111111111111111" && i.data?.[0] === 2);
  return ix?.data ? Buffer.from(ix.data).readUInt32LE(1) : null;
}
let net: Net = {};
let calls: { url: string; body?: unknown }[] = [];

/** `keepSwapCaches`: keep the in-memory limiter and breaker state (tests about the breaker across several requests). */
function mockNetwork(n: Net = {}, keepSwapCaches = false) {
  net = n;
  calls = [];
  if (!keepSwapCaches) clearSwapCaches();
  clearPhoenixCaches();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: u, body });
      if (u.startsWith(API)) {
        const path = u.slice(API.length);
        if (path === "/v1/view/exchange/keys") return jsonRes(KEYS);
        if (path === "/v1/view/exchange/markets") return jsonRes(net.markets ?? MARKETS);
        if (path === "/v1/view/exchange/status") return jsonRes({ ...fixture("status"), ...net.status });
        const mark = /^\/v1\/market\/([A-Za-z0-9]+)\/mark-price/.exec(path);
        if (mark) return jsonRes({ ...fixture("mark_SOL"), symbol: mark[1], markPrice: { price: mark[1] === "SOL" ? (net.mark ?? 119.52) : 0.0174, slot: 1 } });
        if (path.startsWith("/v1/trader/state/")) return net.state === null ? jsonRes({ error: "Trader not found for provided authority and trader_pda_index" }, 404) : jsonRes(net.state ?? fixture("state"));
        if (path.startsWith("/v1/invite/check/")) return net.invite === "down" ? jsonRes({}, 500) : jsonRes({ whitelisted: net.invite ?? true });
        if (path === "/v1/ix/place-isolated-market-order-enhanced") return jsonRes(builderAnswer("market", body as BuilderRequest));
        if (path === "/v1/ix/place-isolated-limit-order-enhanced") return jsonRes(builderAnswer("limit", body as BuilderRequest));
        if (path === "/v1/exchange/build-register-ixs") return jsonRes(fixture("build_register"));
        if (path === "/v1/exchange/send-register-ixs") return net.registerSend && net.registerSend !== 200 ? jsonRes({ error: "Wallet is not whitelisted" }, net.registerSend) : jsonRes({ signature: "S".repeat(88) });
        return jsonRes({}, 404);
      }
      if (u === RPC || u === HELIUS_RPC) {
        switch (body.method) {
          case "getLatestBlockhash":
            return jsonRes({ result: { value: { blockhash: "4NCYB3kRT8sCNodPNuCZo8VUh4xqpxfkuq5xV4tvSGWb", lastValidBlockHeight: 1_000_000 } } });
          case "simulateTransaction": {
            if (net.simulation === "down") return jsonRes({}, 500);
            const hv = hawkeyeViewOf(body.params[0] as string);
            const cu = cuLimitOf(body.params[0] as string);
            const atErr = net.simulationAt?.(cu);
            if (atErr === "busy") return jsonRes({}, 429);
            const child = net.childCollateralAt?.(cu) ?? net.childCollateral;
            const rd = hv.view === "margin" ? (hv.withOrder ? net.hawkeye?.after : net.hawkeye?.margin) : hv.view === "liq" ? net.hawkeye?.liq : undefined;
            return jsonRes({
              result: {
                value: {
                  err: atErr ?? net.simulation?.err ?? null,
                  logs: net.simulationLogsAt?.(cu) ?? net.simulation?.logs ?? [],
                  ...(net.units === "none" ? {} : { unitsConsumed: net.units ?? 700_000 }),
                  ...(child !== undefined && (body.params[1] as { accounts?: unknown }).accounts ? { accounts: [{ data: [traderAccountData(child).toString("base64"), "base64"] }] } : {}),
                  ...(rd ? { returnData: { programId: net.hawkeye?.programId ?? HAWKEYE_PROGRAM, data: [rd.toString("base64"), "base64"] } } : {}),
                },
              },
            });
          }
          case "getAccountInfo": {
            const address = body.params[0] as string;
            const symbol = MARKET_SYMBOL_BY_ADDRESS.get(address);
            if (symbol) {
              if (net.market?.missing) return jsonRes({ result: { value: null } });
              return jsonRes({ result: { value: { owner: net.market?.owner ?? ALL_OWNED, data: [marketAccountData(symbol, { symbol: net.market?.symbol, tickSize: net.market?.tickSize, decimals: net.market?.decimals }).toString("base64"), "base64"] } } });
            }
            const feedSymbol = PYTH_SYMBOL_BY_ADDRESS.get(address);
            if (feedSymbol) {
              if (net.oracle === "missing") return jsonRes({ result: { value: null } });
              const o = typeof net.oracle === "object" ? net.oracle : { price: net.oracle };
              const price = o.price ?? (feedSymbol === "SOL" ? (net.mark ?? 119.52) : 1);
              return jsonRes({ result: { value: { owner: "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ", data: [pythAccountData(feedSymbol, price, Math.floor(Date.now() / 1000) - (o.ageSeconds ?? 5), { verification: o.verification, conf: o.conf }).toString("base64"), "base64"] } } });
            }
            if (address === BUILDER_STATE_OF_TEST_BUILDER) {
              if (net.builderState === "missing") return jsonRes({ result: { value: null } });
              const { owner, ...over } = net.builderState ?? {};
              return jsonRes({ result: { value: { owner: owner ?? FLIGHT_PROGRAM, data: [builderStateData(over).toString("base64"), "base64"] } } });
            }
            return jsonRes({ result: { value: null } });
          }
          case "getMultipleAccounts":
            return jsonRes({ result: { value: (body.params[0] as string[]).map(() => ({ owner: net.owner ?? ALL_OWNED })) } });
          case "sendTransaction":
            if (net.send === "down") return jsonRes({}, 500);
            if (net.send === "reject") return jsonRes({ error: { code: -32002, message: "Transaction simulation failed: Blockhash not found" } });
            return jsonRes({ result: "RPC-SIGNATURE" });
          case "getSignatureStatuses":
            return jsonRes({ result: { value: [net.sigStatus ?? null] } });
          case "getRecentPrioritizationFees":
            if (net.prioFees === undefined || net.prioFees === "down") return jsonRes({}, 500);
            return jsonRes({ result: net.prioFees.map((f, i) => ({ slot: 1_000 + i, prioritizationFee: f })) });
          case "getPriorityFeeEstimate":
            return net.heliusFee === undefined ? jsonRes({ error: { code: -32601, message: "Method not found" } }) : jsonRes({ result: { priorityFeeEstimate: net.heliusFee } });
          case "getBlockHeight":
            return jsonRes({ result: net.height ?? 500 });
          case "getTokenAccountBalance":
            return jsonRes({ result: { value: { amount: net.usdc ?? "42000000" } } });
          case "getBalance":
            return net.sol === "down" ? jsonRes({}, 500) : jsonRes({ result: { value: net.sol ?? 120_000_000 } });
        }
      }
      if (u.includes("chainalysis")) return jsonRes({ identifications: [] });
      return jsonRes({}, 404);
    }),
  );
}

const req = (path: string, body?: unknown, headers: Record<string, string> = {}, method = body === undefined ? "GET" : "POST") =>
  new Request(`https://app.test${path}`, { method, headers: { origin: "https://app.test", "content-type": "application/json", "x-vercel-ip-country": "DE", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const call = async (r: Response) => ({ status: r.status, body: await r.json() });

const OPEN = { taker: TAKER, symbol: "SOL", side: "long", type: "market", size: 0.1, leverage: 5 };
const order = (body: unknown = OPEN, headers: Record<string, string> = {}) => orderPOST(req("/api/perps/order", body, headers)).then(call);
const web3User = (wallet: string, over: Record<string, unknown> = {}) => ({ id: USER_ID, identities: [{ provider: "web3", provider_id: `web3:solana:${wallet}`, identity_data: {} }], ...over });
const builderCalls = () => calls.filter((c) => c.url.includes("/v1/ix/"));

beforeEach(() => {
  h.state.user = web3User(TAKER);
  h.state.link = null;
  h.state.ack = true;
  h.state.ackError = false;
  h.state.terms = true;
  h.state.row = null;
  h.state.history = [];
  h.state.rate = () => true;
  clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
  h.state.landed = null;
  h.state.footprint = TAKER;
  h.state.footprintUser = USER_ID;
  h.state.footprintStatus = "landed";
  h.state.footprintKind = "deposit";
  h.state.footprintError = false;
  h.state.screens.clear();
  h.state.rpc = [];
  h.state.resend = null;
  h.state.claim = true;
  h.state.onClaim = null;
  h.state.createError = false;
  h.state.noSupabase = false;
  vi.stubEnv("PERPS_ENABLED", "true");
  for (const [k, v] of Object.entries(BUILDER_ENV)) vi.stubEnv(k, v);
  vi.stubEnv("PERPS_DEV_ALLOW", "true"); // NODE_ENV is "test" here: real perps are refused outside production without it (startup.ts)
  // There are no caps by default (see "no ChartRunner caps by default"); the suite exercises the optional operator caps.
  vi.stubEnv("PERPS_MAX_NOTIONAL_USD", "100");
  vi.stubEnv("PERPS_MAX_LEVERAGE", "5");
  vi.stubEnv("PERPS_MAX_DEPOSIT_USD", "100");
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("SWAP_TRUSTED_PROXY", "");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service");
  clearSwapCaches();
  clearPhoenixCaches();
  mockNetwork();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("flag and gate", () => {
  it("answers 404 not_enabled on every route when the flag is off, before touching anything", async () => {
    vi.stubEnv("PERPS_ENABLED", "false");
    h.state.user = null;
    const rs = await Promise.all([
      orderPOST(req("/api/perps/order", OPEN)),
      closePOST(req("/api/perps/close", {})),
      cancelPOST(req("/api/perps/cancel", {})),
      depositPOST(req("/api/perps/deposit", {})),
      withdrawPOST(req("/api/perps/withdraw", {})),
      registerPOST(req("/api/perps/register", {})),
      ackPOST(req("/api/perps/ack", {})),
      executePOST(req("/api/perps/execute", {})),
      statusGET(req("/api/perps/status?intentId=x")),
      historyGET(req("/api/perps/history")),
      marketsGET(req("/api/perps/markets")),
      traderGET(req(`/api/perps/trader?taker=${TAKER}`)),
    ]);
    for (const r of rs) {
      expect(r.status).toBe(404);
      expect((await r.json()).error).toBe("not_enabled");
    }
    expect(h.state.rpc).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("is off unless the server-only PERPS_ENABLED is exactly 'true'; the public flag does not enable the routes", async () => {
    vi.stubEnv("PERPS_ENABLED", "1");
    expect((await marketsGET(req("/api/perps/markets"))).status).toBe(404);
    vi.stubEnv("PERPS_ENABLED", "");
    vi.stubEnv("NEXT_PUBLIC_PERPS_ENABLED", "true");
    expect((await marketsGET(req("/api/perps/markets"))).status).toBe(404);
    vi.stubEnv("PERPS_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_PERPS_ENABLED", "");
    expect((await marketsGET(req("/api/perps/markets"))).status).toBe(200);
  });

  it("not_configured (503) without Supabase or the service key", async () => {
    h.state.noSupabase = true;
    expect(await order()).toMatchObject({ status: 503, body: { error: "not_configured" } });
    h.state.noSupabase = false;
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    expect(await order()).toMatchObject({ status: 503, body: { error: "not_configured" } });
  });

  it("never runs fee-free: any of the three builder variables missing or invalid answers 503 not_configured before Phoenix is called", async () => {
    for (const [k, v] of [["PERPS_BUILDER_FEE_BPS", ""], ["PHOENIX_BUILDER_AUTHORITY", ""], ["PERPS_BUILDER_FEE_BPS", "0"], ["PERPS_BUILDER_FEE_BPS", "11"], ["PHOENIX_BUILDER_FEE_COLLECTOR", "nope"], ["PHOENIX_BUILDER_AUTHORITY", "nope"]] as const) {
      vi.stubEnv(k, v);
      expect(await order()).toMatchObject({ status: 503, body: { error: "not_configured" } });
      expect(builderCalls()).toHaveLength(0);
      vi.stubEnv(k, BUILDER_ENV[k]);
    }
  });

  it("markets and trader answer 503 not_configured without the builder fee configured", async () => {
    vi.stubEnv("PERPS_BUILDER_FEE_BPS", "");
    expect(await call(await marketsGET(req("/api/perps/markets")))).toMatchObject({ status: 503, body: { error: "not_configured" } });
    expect(await call(await traderGET(req(`/api/perps/trader?taker=${TAKER}`)))).toMatchObject({ status: 503, body: { error: "not_configured" } });
  });

  it("markets report the configured builder fee for the UI", async () => {
    const r = await call(await marketsGET(req("/api/perps/markets")));
    expect(r.body.builderFeeBps).toBe(5);
  });

  it("the gate tells a missing session, a gone session and a failing auth upstream apart (only session_invalid may replace a guest)", async () => {
    h.state.user = null;
    try {
      h.state.authError = { name: "AuthApiError", status: 403, code: "user_not_found", message: "gone" };
      expect(await order()).toMatchObject({ status: 401, body: { error: "session_invalid" } });
      for (const e of [{ name: "AuthRetryableFetchError", status: 0, message: "fetch failed" }, { name: "AuthApiError", status: 503, message: "down" }]) {
        h.state.authError = e;
        expect(await order()).toMatchObject({ status: 503, body: { error: "auth_unavailable" } });
      }
      h.state.authError = { name: "AuthApiError", status: 401, code: "bad_jwt", message: "expired" };
      expect(await order()).toMatchObject({ status: 401, body: { error: "not_authenticated" } });
    } finally {
      h.state.authError = null;
    }
  });

  it("bad_origin, not_authenticated, wallet_not_verified", async () => {
    expect((await call(await orderPOST(req("/api/perps/order", OPEN, { origin: "https://evil.test" })))).body.error).toBe("bad_origin");
    h.state.user = null;
    expect(await order()).toMatchObject({ status: 401, body: { error: "not_authenticated" } });
    h.state.user = { id: USER_ID, is_anonymous: true };
    expect(await order()).toMatchObject({ status: 403, body: { error: "wallet_not_verified" } });
    h.state.user = web3User(STRANGER);
    expect(await order()).toMatchObject({ status: 403, body: { error: "wallet_not_verified" } });
    expect(builderCalls()).toHaveLength(0);
  });

  it("rate limits fail closed, per user, per IP and per wallet, and the wallet and global counters only count verified wallets", async () => {
    h.state.rate = (k) => !k.includes(":u:");
    clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
    expect((await order()).body.error).toBe("rate_limited");
    h.state.rate = (k) => !k.includes(":w:");
    clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
    expect((await order()).body.error).toBe("rate_limited");
    expect(h.state.rpc.filter((r) => r.name === "rate_limit_hit").map((r) => r.args.p_key)).toContain(`perps:order:w:${TAKER}`);
    h.state.rpc = [];
    h.state.user = web3User(STRANGER);
    await order();
    expect(h.state.rpc.some((r) => String(r.args.p_key).startsWith("perps:order:global:") || String(r.args.p_key).includes(":w:"))).toBe(false);
    h.state.user = web3User(TAKER);
    h.state.rate = () => true;
    clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
    const orig = h.service.rpc;
    h.service.rpc = async () => ({ data: null, error: { message: "db down" } }) as never;
    expect((await order()).body.error).toBe("rate_limited");
    h.service.rpc = orig;
  });

  it("invalid_request for malformed bodies", async () => {
    for (const bad of [{ ...OPEN, size: 0 }, { ...OPEN, size: -1 }, { ...OPEN, leverage: 0.5 }, { ...OPEN, side: "up" }, { ...OPEN, type: "stop" }, { ...OPEN, symbol: "SOL-PERP!" }, { ...OPEN, taker: "nope" }, { ...OPEN, slippageBps: 5000 }]) {
      expect((await order(bad)).body.error).toBe("invalid_request");
    }
    const bad = await call(await orderPOST(new Request("https://app.test/api/perps/order", { method: "POST", headers: { origin: "https://app.test" }, body: "{nope" })));
    expect(bad.body.error).toBe("invalid_request");
    expect((await call(await orderPOST(req("/api/perps/order", { ...OPEN, pad: "x".repeat(5000) })))).body.error).toBe("invalid_request");
  });
});

describe("geofence (US, UK and sanctioned jurisdictions; fail closed in production)", () => {
  const prod = () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("SWAP_SANCTIONS_PROVIDER", "chainalysis");
    vi.stubEnv("SWAP_SANCTIONS_API_KEY", "ck");
  };
  const IP = { "x-vercel-forwarded-for": "203.0.113.9" };

  it("blocks the US, its territories, the UK and the comprehensively sanctioned countries, on every real-money route", async () => {
    vi.stubEnv("VERCEL", "1"); // the country header is only read where the platform sets it
    for (const country of ["US", "PR", "GB", "IM", "CU", "IR", "KP", "SY"]) {
      const r = await order(OPEN, { "x-vercel-ip-country": country });
      expect(r).toMatchObject({ status: 403, body: { error: "geo_blocked" } });
    }
    for (const [route, body] of [[depositPOST, { taker: TAKER, amount: "5" }], [withdrawPOST, { taker: TAKER, amount: "5" }], [closePOST, { taker: TAKER, symbol: "SKR" }], [cancelPOST, { taker: TAKER, symbol: "SKR", subaccountIndex: 5 }], [registerPOST, { taker: TAKER }]] as const) {
      const r = await call(await route(req("/api/perps/x", body, { "x-vercel-ip-country": "US" })));
      expect(r).toMatchObject({ status: 403, body: { error: "geo_blocked" } });
    }
    expect(builderCalls()).toHaveLength(0);
  });

  it("blocks Crimea/Donetsk/Luhansk but not the rest of Ukraine on Vercel, and honours PERPS_BLOCKED_COUNTRIES", async () => {
    prod();
    expect((await order(OPEN, { ...IP, "x-vercel-ip-country": "UA", "x-vercel-ip-country-region": "43" })).body.error).toBe("geo_blocked");
    expect((await order(OPEN, { ...IP, "x-vercel-ip-country": "UA", "x-vercel-ip-country-region": "30" })).status).toBe(200);
    vi.stubEnv("PERPS_BLOCKED_COUNTRIES", "FR, de");
    expect((await order(OPEN, { ...IP, "x-vercel-ip-country": "DE" })).body.error).toBe("geo_blocked");
  });

  it("a flood past the global counter alerts but never switches perps off for everyone", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      h.state.rate = (k) => !/:global:\d+$/.test(k);
      clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
      expect((await order()).status).toBe(200);
      expect(h.state.rpc.filter((r) => r.name === "rate_limit_hit").map((r) => String(r.args.p_key).replace(/:global:\d+$/, ":global"))).toContain("perps:order:global");
      expect(warn.mock.calls.some((c) => String(c[0]).includes("perps:order:global"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("blocks Sevastopol (UA-40), and Ukraine when Vercel sends no region (fail closed)", async () => {
    prod();
    expect((await order(OPEN, { ...IP, "x-vercel-ip-country": "UA", "x-vercel-ip-country-region": "40" })).body.error).toBe("geo_blocked");
    expect((await order(OPEN, { ...IP, "x-vercel-ip-country": "UA" })).body.error).toBe("geo_blocked");
    expect((await order(OPEN, { ...IP, "x-vercel-ip-country": "UA", "x-vercel-ip-country-region": "30" })).status).toBe(200);
  });

  it("fails closed in production when the country is unknown, and ignores a client-sent country header off-platform", async () => {
    prod();
    expect((await order(OPEN, { ...IP, "x-vercel-ip-country": "" })).body.error).toBe("geo_blocked");
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("SWAP_TRUSTED_PROXY", "true");
    // Behind a generic trusted proxy only cf-ipcountry is read; a forged x-vercel-ip-country must not count.
    expect((await order(OPEN, { "x-real-ip": "203.0.113.7", "x-vercel-ip-country": "DE" })).body.error).toBe("geo_blocked");
    expect((await order(OPEN, { "x-real-ip": "203.0.113.7", "cf-ipcountry": "US" })).body.error).toBe("geo_blocked");
    expect((await order(OPEN, { "x-real-ip": "203.0.113.7", "cf-ipcountry": "DE" })).status).toBe(200);
  });

  it("production without a sanctions provider is not_configured; a sanctioned wallet is refused; a provider outage fails closed", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL", "1");
    expect(await order(OPEN, IP)).toMatchObject({ status: 503, body: { error: "not_configured" } });
    prod();
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (u: string | URL, i?: RequestInit) => (String(u).includes("chainalysis") ? jsonRes({ identifications: [{ category: "sanctions" }] }) : (base as typeof fetch)(u, i))));
    expect(await order(OPEN, IP)).toMatchObject({ status: 403, body: { error: "sanctioned" } });
    clearSwapCaches();
    h.state.screens.clear();
    vi.stubGlobal("fetch", vi.fn(async (u: string | URL, i?: RequestInit) => (String(u).includes("chainalysis") ? jsonRes({}, 500) : (base as typeof fetch)(u, i))));
    expect(await order(OPEN, IP)).toMatchObject({ status: 502, body: { error: "upstream_error" } });
  });
});

describe("POST /api/perps/order: caps and the happy path", () => {
  it("returns an inspected unsigned transaction with a summary, and records the intent", async () => {
    const r = await order();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ intentId: "11111111-2222-4333-8444-555555555555", summary: { kind: "order", symbol: "SOL", side: "long", orderType: "market", size: 0.1, leverage: 5, reduceOnly: false, markPrice: 119.52, liquidationPrice: 93.5 } });
    expect(r.body.transaction).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(r.body.expiresAt).toBeGreaterThan(Date.now());
    // 10 lots at the worst price (mark + 1%, rounded up to a tick); collateral = notional / leverage + taker fee.
    const worst = 12_072 * 100 * 100 / 1e6; // ticks x tickSize x 10^baseLotsDecimals / 1e6
    const notional = 0.1 * worst;
    expect(r.body.summary.notionalUsd).toBeCloseTo(notional, 6);
    const want = Math.ceil((notional / 5 + notional * (0.00035 + 0.0005)) * 1e6); // Phoenix taker fee + the 5 bps builder fee
    expect(r.body.summary.collateralRaw).toBe(String(want));
    expect(r.body.summary).toMatchObject({ builderFeeBps: 5 });
    expect(r.body.summary.builderFeeUsd).toBeCloseTo(notional * 0.0005, 8);
    const sent = builderCalls()[0]!.body as Record<string, unknown>;
    // The two Flight fields come from the config on every order request (market and limit), never from the caller.
    expect(sent).toMatchObject({ flightBuilderAuthority: BUILDER_AUTHORITY, flightFeeCollectorTrader: BUILDER_COLLECTOR });
    expect(sent).toMatchObject({ authority: TAKER, symbol: "SOL", side: "bid", numBaseLots: 10, isReduceOnly: false, transferAmount: want, maxPriceInTicks: 12_072, allowCrossAndIsolatedForAsset: false });
    const created = h.state.rpc.find((x) => x.name === "perps_create_intent")!.args;
    expect(created).toMatchObject({ p_user: USER_ID, p_taker: TAKER, p_kind: "order", p_symbol: "SOL", p_side: "long", p_order_type: "market", p_base_lots: "10", p_collateral: String(want), p_leverage: 5 });
    expect(created.p_message_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("shorts, limits (rounded to a tick) and reduce-only variants build and pass inspection", async () => {
    expect((await order({ ...OPEN, side: "short" })).status).toBe(200);
    const lim = await order({ ...OPEN, type: "limit", price: 115.123 });
    expect(lim.status).toBe(200);
    expect(builderCalls().at(-1)!.body).toMatchObject({ side: "bid", priceInTicks: 11_512, isPostOnly: false });
    expect(lim.body.warnings.join(" ")).toMatch(/limit order/i);
  });

  it("caps: notional per market, leverage, market allowlist", async () => {
    expect(await order({ ...OPEN, size: 1 })).toMatchObject({ status: 422, body: { error: "size_cap" } }); // ~$121 > $100
    expect(await order({ ...OPEN, leverage: 6 })).toMatchObject({ status: 422, body: { error: "leverage_too_high" } });
    expect(await order({ ...OPEN, symbol: "HYPE" })).toMatchObject({ status: 422, body: { error: "market_not_allowed" } });
    expect(await order({ ...OPEN, symbol: "NOPE" })).toMatchObject({ status: 422, body: { error: "market_not_allowed" } });
    expect(builderCalls()).toHaveLength(0);
    vi.stubEnv("PERPS_MAX_NOTIONAL_USD", "500");
    vi.stubEnv("PERPS_MAX_LEVERAGE", "10");
    vi.stubEnv("PERPS_MARKETS", "SOL-PERP, HYPE-PERP");
    expect((await order({ ...OPEN, size: 1, leverage: 10 })).status).toBe(200);
  });

  it("the notional cap counts the position the order adds to", async () => {
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[1].positions = [{ symbol: "SOL", basePositionLots: "60", entryPriceUsd: "119", unsettledFundingQuoteLots: "0" }]; // 0.6 SOL ~ $72 held
    mockNetwork({ state });
    expect(await order({ ...OPEN, size: 0.3 })).toMatchObject({ status: 422, body: { error: "size_cap" } });
    expect((await order({ ...OPEN, size: 0.2 })).status).toBe(200);
  });

  it("refuses a size below one lot, a missing or far-away limit price, and a stale mark", async () => {
    expect((await order({ ...OPEN, size: 0.001 })).body.error).toBe("invalid_request");
    expect((await order({ ...OPEN, type: "limit" })).body.error).toBe("invalid_request");
    expect((await order({ ...OPEN, type: "limit", price: 200 })).body.error).toBe("invalid_request");
  });

  it("requires the risk acknowledgement, a Phoenix account, enough collateral and access", async () => {
    h.state.ack = false;
    expect(await order()).toMatchObject({ status: 403, body: { error: "ack_required" } });
    h.state.ack = true;
    h.state.ackError = true;
    expect((await order()).body.error).toBe("upstream_error");
    h.state.ackError = false;
    mockNetwork({ state: null });
    expect(await order()).toMatchObject({ status: 409, body: { error: "not_registered" } });
    const poor = structuredClone(fixture("state"));
    poor.snapshot.subaccounts[0].collateral = "1000000";
    mockNetwork({ state: poor });
    expect(await order()).toMatchObject({ status: 422, body: { error: "insufficient_funds" } });
    mockNetwork({ invite: false });
    expect(await order()).toMatchObject({ status: 403, body: { error: "exchange_gated" } });
    mockNetwork({ status: { active: false } });
    expect((await order()).body.error).toBe("market_closed");
  });

  it("reduce-only orders only reduce an existing position, on the other side, and move no collateral", async () => {
    const lots = Number(POSITION.lots);
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[1].positions = [{ symbol: "SOL", basePositionLots: String(lots > 0 ? 20 : -20), entryPriceUsd: "119", unsettledFundingQuoteLots: "0" }];
    mockNetwork({ state });
    const side = lots > 0 ? "short" : "long";
    const ok = await order({ ...OPEN, side, size: 0.1, reduceOnly: true });
    expect(ok.status).toBe(200);
    expect(ok.body.summary.collateralRaw).toBeUndefined();
    expect(builderCalls().at(-1)!.body).not.toHaveProperty("transferAmount");
    expect((await order({ ...OPEN, side, size: 0.5, reduceOnly: true })).body.error).toBe("invalid_request"); // larger than the position
    expect((await order({ ...OPEN, side: lots > 0 ? "long" : "short", size: 0.1, reduceOnly: true })).body.error).toBe("invalid_request"); // would add
  });

  it("rejects, before any wallet sees it, a builder answer that does not match the request", async () => {
    const base = globalThis.fetch;
    const tamper = (fn: (b: ReturnType<typeof builderAnswer>) => void) =>
      vi.stubGlobal("fetch", vi.fn(async (u: string | URL, i?: RequestInit) => {
        if (String(u).includes("place-isolated-market-order-enhanced")) {
          const a = builderAnswer("market", JSON.parse(String(i!.body)));
          fn(a);
          return jsonRes(a);
        }
        return (base as typeof fetch)(u, i);
      }));
    // Phoenix answers for twice the size.
    tamper((a) => { const o = a.instructions.find((x) => x.data.length === 73)!; o.data[27] = 20; });
    expect(await order()).toMatchObject({ status: 502, body: { error: "inspection_failed" } });
    // ...moves more collateral...
    tamper((a) => { a.instructions.find((x) => x.data.length === 16)!.data[10] = 9; });
    expect((await order()).body.error).toBe("inspection_failed");
    // ...adds a transfer to a stranger.
    tamper((a) => a.instructions.push({ programId: "11111111111111111111111111111111", keys: [{ pubkey: TAKER, isSigner: true, isWritable: true }, { pubkey: STRANGER, isSigner: false, isWritable: true }], data: [2, 0, 0, 0, 0, 202, 154, 59, 0, 0, 0, 0] }));
    expect((await order()).body.error).toBe("inspection_failed");
    expect(h.state.rpc.some((r) => r.name === "perps_create_intent")).toBe(false);
  });

  it("refuses an order the API answers without the Flight wrapper (no fee-free order), and a foreign builder in the answer", async () => {
    const base = globalThis.fetch;
    const answer = (fn: (req: Record<string, unknown>) => Record<string, unknown>) =>
      vi.stubGlobal("fetch", vi.fn(async (u: string | URL, i?: RequestInit) => (String(u).includes("place-isolated-market-order-enhanced") ? jsonRes(builderAnswer("market", fn(JSON.parse(String(i!.body))) as never)) : (base as typeof fetch)(u, i))));
    answer((r) => ({ ...r, flightBuilderAuthority: undefined, flightFeeCollectorTrader: undefined })); // API ignored the fields
    expect(await order()).toMatchObject({ status: 502, body: { error: "inspection_failed" } });
    answer((r) => ({ ...r, flightBuilderAuthority: STRANGER })); // someone else's builder code
    expect(await order()).toMatchObject({ status: 502, body: { error: "inspection_failed" } });
    answer((r) => ({ ...r, flightFeeCollectorTrader: STRANGER })); // fee routed elsewhere
    expect(await order()).toMatchObject({ status: 502, body: { error: "inspection_failed" } });
    expect(h.state.rpc.some((x) => x.name === "perps_create_intent")).toBe(false);
  });

  it("the on-chain builder_state must match the configuration before any order is built (fee shown = fee charged)", async () => {
    const cases: Net["builderState"][] = ["missing", { feeBps: 6n }, { feeBps: 0n }, { collector: STRANGER }, { authority: STRANGER }, { version: 2n }, { owner: STRANGER }, { size: 200 }, { disc: new Uint8Array(8) }];
    for (const builderState of cases) {
      mockNetwork({ builderState });
      expect(await order(), JSON.stringify(builderState, (_, v) => (typeof v === "bigint" ? String(v) : v))).toMatchObject({ status: 503, body: { error: "not_configured" } });
      expect(builderCalls()).toHaveLength(0);
    }
    // An unreadable RPC fails closed too (never an unchecked order).
    mockNetwork();
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (u: string | URL, i?: RequestInit) => (i?.body && String(i.body).includes("getAccountInfo") && String(i.body).includes(BUILDER_STATE_OF_TEST_BUILDER) ? jsonRes({}, 500) : (base as typeof fetch)(u, i))));
    expect((await order()).status).toBe(502);
    expect(builderCalls()).toHaveLength(0);
  });

  it("reads builder_state once per minute (success cached), and a matching state lets the order through", async () => {
    const reads = () => calls.filter((c) => (c.body as { method?: string } | undefined)?.method === "getAccountInfo" && (c.body as { params: string[] }).params[0] === BUILDER_STATE_OF_TEST_BUILDER).length;
    expect((await order()).status).toBe(200);
    expect((await order()).status).toBe(200);
    expect(reads()).toBe(1);
  });

  it("works without PHOENIX_BUILDER_FEE_COLLECTOR: it defaults to the authority's trader account 0/0", async () => {
    vi.stubEnv("PHOENIX_BUILDER_FEE_COLLECTOR", "");
    expect((await order()).status).toBe(200);
    expect(builderCalls()[0]!.body).toMatchObject({ flightFeeCollectorTrader: BUILDER_COLLECTOR });
  });

  it("a configured collector that differs from builder_state's is refused", async () => {
    vi.stubEnv("PHOENIX_BUILDER_FEE_COLLECTOR", STRANGER);
    expect(await order()).toMatchObject({ status: 503, body: { error: "not_configured" } });
  });

  it("refuses a shared account that is not owned by the Phoenix program", async () => {
    mockNetwork({ owner: "11111111111111111111111111111111" });
    expect(await order()).toMatchObject({ status: 502, body: { error: "inspection_failed" } });
  });

  it("maps a doomed simulation to plain errors and ignores an unreachable RPC", async () => {
    mockNetwork({ simulation: { err: { InstructionError: [4, { Custom: 6028 }] }, logs: ["Program log: Insufficient balance"] } });
    expect(await order()).toMatchObject({ status: 422, body: { error: "insufficient_funds" } });
    mockNetwork({ simulation: { err: "ProgramFailedToComplete", logs: [] } });
    expect(await order()).toMatchObject({ status: 422, body: { error: "simulation_failed" } });
    mockNetwork({ simulation: "down" });
    expect((await order()).status).toBe(200);
  });

  it("classifies Phoenix's own refusals and never returns its raw text", async () => {
    const base = globalThis.fetch;
    const refuse = (status: number, error: string) =>
      vi.stubGlobal("fetch", vi.fn(async (u: string | URL, i?: RequestInit) => (String(u).includes("/v1/ix/") ? jsonRes({ error }, status) : (base as typeof fetch)(u, i))));
    refuse(400, "Cannot place isolated order: Cross margin position already exists for SOL. Close it");
    const a = await order();
    expect(a).toMatchObject({ status: 400, body: { error: "invalid_request" } });
    refuse(500, "internal secret: db password hunter2");
    const b = await order();
    expect(b.status).toBe(502);
    expect(JSON.stringify(b.body)).not.toContain("hunter2");
  });

  it("answers 502 upstream_error when the intent cannot be recorded", async () => {
    h.state.createError = true;
    expect(await order()).toMatchObject({ status: 502, body: { error: "upstream_error" } });
  });
});

describe("close, cancel, deposit, withdraw, register", () => {
  const sub = (fixture("state") as { snapshot: { subaccounts: { subaccountIndex: number }[] } }).snapshot.subaccounts[1]!.subaccountIndex;

  it("closes a whole isolated position with a reduce-only order on the other side", async () => {
    const lots = BigInt(POSITION.lots);
    const r = await call(await closePOST(req("/api/perps/close", { taker: TAKER, symbol: POSITION.symbol })));
    expect(r.status).toBe(200);
    expect(r.body.summary).toMatchObject({ kind: "close", symbol: POSITION.symbol, side: lots > 0n ? "short" : "long", reduceOnly: true });
    expect(builderCalls().at(-1)!.body).toMatchObject({ symbol: POSITION.symbol, isReduceOnly: true, numBaseLots: Number(lots < 0n ? -lots : lots) });
    expect((await call(await closePOST(req("/api/perps/close", { taker: TAKER, symbol: "SOL" })))).body.error).toBe("invalid_request"); // no position
  });

  it("will not close a cross-margin position through the isolated builder", async () => {
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[0].positions = [{ symbol: "SOL", basePositionLots: "5", entryPriceUsd: "119", unsettledFundingQuoteLots: "0" }];
    mockNetwork({ state });
    const r = await call(await closePOST(req("/api/perps/close", { taker: TAKER, symbol: "SOL" })));
    expect(r).toMatchObject({ status: 400, body: { error: "invalid_request" } });
  });

  it("cancels the resting orders of one market in one isolated subaccount", async () => {
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[1].orders = [{ symbol: POSITION.symbol, orders: [{ orderSequenceNumber: "7", side: "bid", priceTicks: "10", priceUsd: "0.00001", sizeRemainingLots: "3" }] }];
    mockNetwork({ state });
    const r = await call(await cancelPOST(req("/api/perps/cancel", { taker: TAKER, symbol: POSITION.symbol, subaccountIndex: sub })));
    expect(r.status).toBe(200);
    expect(r.body.summary).toMatchObject({ kind: "cancel", symbol: POSITION.symbol });
    expect((await call(await cancelPOST(req("/api/perps/cancel", { taker: TAKER, symbol: "SOL", subaccountIndex: sub })))).body.error).toBe("invalid_request");
    expect((await call(await cancelPOST(req("/api/perps/cancel", { taker: TAKER, symbol: "SOL", subaccountIndex: 0 })))).body.error).toBe("invalid_request");
  });

  it("deposit: amount parsing, the deposit cap, registration required, and the decoded amount", async () => {
    const dep = (amount: string) => depositPOST(req("/api/perps/deposit", { taker: TAKER, amount })).then(call);
    const ok = await dep("25.5");
    expect(ok.status).toBe(200);
    expect(ok.body.summary).toMatchObject({ kind: "deposit", collateralRaw: "25500000" });
    for (const bad of ["0", "-1", "1e3", "1.1234567", "abc", ""]) expect((await dep(bad)).body.error).toBe("invalid_request");
    expect(await dep("100.01")).toMatchObject({ status: 422, body: { error: "size_cap" } });
    mockNetwork({ state: null });
    expect((await dep("5")).body.error).toBe("not_registered");
  });

  it("withdraw: cannot exceed the Phoenix collateral, builds the one allowed Approve", async () => {
    const wd = (amount: string) => withdrawPOST(req("/api/perps/withdraw", { taker: TAKER, amount })).then(call);
    const ok = await wd("10");
    expect(ok.status).toBe(200);
    expect(ok.body.summary).toMatchObject({ kind: "withdraw", collateralRaw: "10000000" });
    expect(ok.body.warnings.join(" ")).toMatch(/queue/i);
    expect((await wd("99999999")).body.error).toBe("insufficient_funds");
  });

  describe("withdraw guard: margin in use by cross-margin positions (applies with the cross flag off)", () => {
    // The recorded cross account holds 2,982.521147 USDC. SOL mark 119.52, first tier 25x (fixtures/markets.json).
    const wd = (amount: string) => withdrawPOST(req("/api/perps/withdraw", { taker: TAKER, amount })).then(call);
    // Phoenix's tiers only here (the operator cap is exercised in the cross describe below).
    beforeEach(() => vi.stubEnv("PERPS_MAX_LEVERAGE", "none"));
    const withCross = (positions: unknown[], orders: unknown[] = []) => {
      const state = structuredClone(fixture("state"));
      state.snapshot.subaccounts[0].positions = positions;
      state.snapshot.subaccounts[0].orders = orders;
      mockNetwork({ state });
    };

    it("a flat cross account keeps the whole balance withdrawable (no extra Phoenix calls)", async () => {
      expect((await wd("2982.52")).status).toBe(200);
      expect(calls.some((c) => c.url.includes("/mark-price"))).toBe(false);
    });

    it("an open cross position: only the free collateral can leave (collateral less the position's margin)", async () => {
      withCross([{ symbol: "SOL", basePositionLots: "10000", entryPriceUsd: "119.52", unsettledFundingQuoteLots: "0" }]); // long 100 SOL: margin 11,952 / 25 = 478.08
      const refused = await wd("2600");
      expect(refused).toMatchObject({ status: 422, body: { error: "insufficient_funds" } });
      expect(refused.body.message).toMatch(/margin in use/);
      expect(refused.body.message).toMatch(/2504\.44/);
      expect((await wd("2504")).status).toBe(200);
      expect(h.state.rpc.filter((r) => r.name === "perps_create_intent")).toHaveLength(1);
    });

    it("a losing cross position counts its loss in full; a winning one is not credited", async () => {
      withCross([{ symbol: "SOL", basePositionLots: "10000", entryPriceUsd: "140", unsettledFundingQuoteLots: "0" }]); // -2,048 uPnL
      expect((await wd("500")).body.error).toBe("insufficient_funds");
      expect((await wd("450")).status).toBe(200);
      withCross([{ symbol: "SOL", basePositionLots: "10000", entryPriceUsd: "100", unsettledFundingQuoteLots: "0" }]); // +1,952 uPnL, not withdrawable here
      expect((await wd("2600")).body.error).toBe("insufficient_funds");
    });

    it("risk-increasing resting cross orders reserve margin; reduce-only orders do not", async () => {
      const bid = (reduceOnly: boolean) => ({ symbol: "SOL", orders: [{ orderSequenceNumber: "1", side: "bid", priceTicks: "11000", priceUsd: "110", sizeRemainingLots: "5000", reduceOnly }] });
      withCross([], [bid(false)]); // 50 SOL at the mark: 239.04 margin
      expect((await wd("2800")).body.error).toBe("insufficient_funds");
      expect((await wd("2700")).status).toBe(200);
      withCross([], [bid(true)]);
      expect((await wd("2900")).status).toBe(200);
    });

    it("fails closed when the margin cannot be estimated (no entry price, unknown market, unreadable order)", async () => {
      withCross([{ symbol: "SOL", basePositionLots: "10000" }]);
      expect((await wd("1")).body.error).toBe("upstream_error");
      withCross([{ symbol: "SOL", basePositionLots: "10000", entryPriceUsd: "119.52" }]); // unsettled funding unknown: not zero
      expect((await wd("1")).body.error).toBe("upstream_error");
      withCross([{ symbol: "SOL", basePositionLots: "10000", entryPriceUsd: "119.52", unsettledFundingQuoteLots: 12 }]); // not an integer string
      expect((await wd("1")).body.error).toBe("upstream_error");
      withCross([{ symbol: "NOPE", basePositionLots: "1", entryPriceUsd: "1", unsettledFundingQuoteLots: "0" }]);
      expect((await wd("1")).body.error).toBe("upstream_error");
      withCross([], [{ symbol: "SOL", orders: [{ orderSequenceNumber: "1", side: "sideways", priceTicks: "1", priceUsd: "1", sizeRemainingLots: "5" }] }]);
      expect((await wd("1")).body.error).toBe("upstream_error");
      expect(h.state.rpc.filter((r) => r.name === "perps_create_intent")).toHaveLength(0);
    });
  });

  it("register: only for a wallet without an account, only through Phoenix's onboarder, and gated by Phoenix's allowlist", async () => {
    mockNetwork({ state: null });
    const r = await call(await registerPOST(req("/api/perps/register", { taker: TAKER })));
    expect(r.status).toBe(200);
    expect(r.body.summary).toMatchObject({ kind: "register" });
    expect(r.body.summary.rentCeilingLamports).toBeGreaterThanOrEqual(38_196_480);
    expect(calls.find((c) => c.url.endsWith("/v1/exchange/build-register-ixs"))!.body).toMatchObject({ traderAuthority: TAKER, txFeePayer: TAKER, maxPositions: 32 });
    mockNetwork();
    expect((await call(await registerPOST(req("/api/perps/register", { taker: TAKER })))).body.error).toBe("invalid_request"); // already registered
    mockNetwork({ state: null, invite: false });
    expect((await call(await registerPOST(req("/api/perps/register", { taker: TAKER })))).body.error).toBe("exchange_gated");
  });

  it("Phoenix's 200 'uninitialized' answer for a never-registered wallet means no account (measured 04.12.2026)", async () => {
    const fresh = { authority: TAKER, traderPdaIndex: 0, slot: 477442763, slotIndex: 48, snapshot: { version: 1, capabilities: { flags: 0, state: "uninitialized", capabilities: {} }, makerFeeOverrideMultiplier: 1.0, takerFeeOverrideMultiplier: 1.0, subaccounts: [] } };
    mockNetwork({ state: fresh, invite: false });
    expect((await call(await traderGET(req(`/api/perps/trader?taker=${TAKER}`)))).body).toMatchObject({ registered: false, whitelisted: false, collateralRaw: "0" });
    vi.stubEnv("PERPS_GATED_ONBOARDING", "true");
    const r = await call(await registerPOST(req("/api/perps/register", { taker: TAKER })));
    expect(r.status).toBe(200);
    expect(r.body.summary).toMatchObject({ kind: "register" });
    mockNetwork({ state: fresh, invite: false });
    expect(await depositPOST(req("/api/perps/deposit", { taker: TAKER, amount: "5" })).then(call)).toMatchObject({ status: 409, body: { error: "not_registered" } });
    // With a subaccount the account stays visible even if Phoenix labels it uninitialized: collateral is never hidden.
    const withSub = structuredClone(fixture("state"));
    withSub.snapshot.capabilities = { state: "uninitialized" };
    mockNetwork({ state: withSub });
    expect((await call(await traderGET(req(`/api/perps/trader?taker=${TAKER}`)))).body).toMatchObject({ registered: true });
  });

  it("PERPS_GATED_ONBOARDING: while gated, registration skips the invite pre-check (Phoenix decides); deposit and order still need an account", async () => {
    vi.stubEnv("PERPS_GATED_ONBOARDING", "true");
    {
      mockNetwork({ state: null, invite: false });
      const r = await call(await registerPOST(req("/api/perps/register", { taker: TAKER })));
      expect(r.status).toBe(200);
      expect(r.body.summary).toMatchObject({ kind: "register" });
      expect(calls.some((c) => c.url.includes("/v1/invite/check/"))).toBe(false);
      mockNetwork({ state: null, invite: false });
      expect((await depositPOST(req("/api/perps/deposit", { taker: TAKER, amount: "5" })).then(call)).body.error).toBe("not_registered");
      // The invite lookup being down is no longer a reason to refuse either.
      mockNetwork({ state: null, invite: "down" });
      expect((await call(await registerPOST(req("/api/perps/register", { taker: TAKER })))).status).toBe(200);
      // An existing account off the invite list is not stopped by ChartRunner (Phoenix's program and API decide).
      mockNetwork({ invite: false });
      expect((await depositPOST(req("/api/perps/deposit", { taker: TAKER, amount: "5" })).then(call)).body.error).not.toBe("exchange_gated");
      // Switch off again: today's behaviour.
      vi.stubEnv("PERPS_GATED_ONBOARDING", "false");
      mockNetwork({ state: null, invite: false });
      expect((await call(await registerPOST(req("/api/perps/register", { taker: TAKER })))).body.error).toBe("exchange_gated");
    }
  });
});

describe("markets, trader, ack, history", () => {
  it("lists the allowlisted markets with the caps and the acknowledgement state", async () => {
    const r = await call(await marketsGET(req("/api/perps/markets")));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ enabled: true, maxNotionalUsd: 100, maxLeverage: 5, maxDepositUsd: 100, ackVersion: "1", acknowledged: true, exchange: { active: true, gated: true } });
    // The fixture list holds SOL, BTC, ETH, HYPE and SKR; the default allowlist is SOL, BTC, ETH.
    expect(r.body.markets.map((m: { id: string }) => m.id)).toEqual(["SOL-PERP", "BTC-PERP", "ETH-PERP"]);
    expect(r.body.markets[0]).toMatchObject({ symbol: "SOL", chartSymbol: "SOLUSDT", tickSize: 100, baseLotsDecimals: 2, takerFee: 0.00035, makerFee: 0.00005 });
    // Cached: a second call does not hit Phoenix again.
    const before = calls.filter((c) => c.url.endsWith("/markets")).length;
    await marketsGET(req("/api/perps/markets"));
    expect(calls.filter((c) => c.url.endsWith("/markets")).length).toBe(before);
  });

  it("returns the trader's collateral, positions and orders, and the wallet's USDC", async () => {
    const r = await call(await traderGET(req(`/api/perps/trader?taker=${TAKER}`)));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ registered: true, walletUsdcRaw: "42000000" });
    expect(r.body.positions[0]).toMatchObject({ symbol: POSITION.symbol, subaccountIndex: POSITION.subaccountIndex });
    // A registered account: no SOL read on the poll.
    expect(r.body.walletSolLamports).toBeNull();
    expect(calls.some((c) => (c.body as { method?: string } | undefined)?.method === "getBalance")).toBe(false);
    mockNetwork({ state: null });
    // Before the account exists the wallet's SOL is shown ("Create account" needs ~0.04 SOL).
    expect((await call(await traderGET(req(`/api/perps/trader?taker=${TAKER}`)))).body).toMatchObject({ registered: false, whitelisted: true, collateralRaw: "0", walletSolLamports: "120000000" });
    mockNetwork({ state: null, sol: "down" });
    expect((await call(await traderGET(req(`/api/perps/trader?taker=${TAKER}`)))).body).toMatchObject({ registered: false, walletSolLamports: null });
    h.state.user = web3User(STRANGER);
    expect((await call(await traderGET(req(`/api/perps/trader?taker=${TAKER}`)))).body.error).toBe("wallet_not_verified");
    expect((await call(await traderGET(req("/api/perps/trader?taker=nope")))).body.error).toBe("invalid_request");
  });

  it("stores the acknowledgement for the current notice version only", async () => {
    expect((await call(await ackPOST(req("/api/perps/ack", { version: "1" })))).body).toEqual({ acknowledged: true });
    expect(h.state.rpc.find((r) => r.name === "perps_ack")!.args).toEqual({ p_user: USER_ID, p_version: "1" });
    expect((await call(await ackPOST(req("/api/perps/ack", { version: "0" })))).body.error).toBe("invalid_request");
  });

  it("lists the user's own history", async () => {
    h.state.history = [{ id: "i1", created_at: "2026-10-03T00:00:00Z", kind: "order", symbol: "SOL", side: "long", notional_usd: "12.5", status: "executing", signature: null }];
    const r = await call(await historyGET(req("/api/perps/history")));
    expect(r.body.items).toEqual([{ intentId: "i1", createdAt: "2026-10-03T00:00:00Z", kind: "order", symbol: "SOL", side: "long", notionalUsd: 12.5, status: "pending", signature: null }]);
  });

  it("history follows the /status rule: an unsigned intent is pending through expiry plus the grace, then failed", async () => {
    const at = (id: string, agoMs: number) => ({ id, created_at: "2026-10-03T00:00:00Z", kind: "order", symbol: "SOL", side: "long", notional_usd: "1", status: "created", signature: null, expires_at: new Date(Date.now() - agoMs).toISOString() });
    h.state.history = [at("live", -30_000), at("grace", 60_000), at("dead", 121_000)];
    const r = await call(await historyGET(req("/api/perps/history")));
    expect(r.body.items.map((i: { intentId: string; status: string }) => [i.intentId, i.status])).toEqual([
      ["live", "pending"],
      ["grace", "pending"],
      ["dead", "failed"],
    ]);
  });
});

describe("the terms gate (TERMS_GATE_ENABLED)", () => {
  const legalCalls = () => h.state.rpc.filter((r) => r.name === "legal_accepted");
  const close = () => closePOST(req("/api/perps/close", { taker: TAKER, symbol: POSITION.symbol })).then(call);
  const cancel = () => {
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[1].orders = [{ symbol: POSITION.symbol, orders: [{ orderSequenceNumber: "7", side: "bid", priceTicks: "10", priceUsd: "0.00001", sizeRemainingLots: "3" }] }];
    mockNetwork({ state });
    const sub = (fixture("state") as { snapshot: { subaccounts: { subaccountIndex: number }[] } }).snapshot.subaccounts[1]!.subaccountIndex;
    return cancelPOST(req("/api/perps/cancel", { taker: TAKER, symbol: POSITION.symbol, subaccountIndex: sub })).then(call);
  };
  const withdraw = () => withdrawPOST(req("/api/perps/withdraw", { taker: TAKER, amount: "10" })).then(call);

  it("off (the default): no lookup at all, orders go through, the config says accepted", async () => {
    h.state.terms = false;
    expect((await order()).status).toBe(200);
    expect((await call(await marketsGET(req("/api/perps/markets")))).body.termsAccepted).toBe(true);
    expect(legalCalls()).toHaveLength(0);
  });

  it("on: an opening order is refused with terms_required (403) before Phoenix is asked, and goes through after acceptance", async () => {
    vi.stubEnv("TERMS_GATE_ENABLED", "true");
    h.state.terms = false;
    expect(await order()).toMatchObject({ status: 403, body: { error: "terms_required" } });
    expect(builderCalls()).toHaveLength(0);
    expect(legalCalls().at(-1)!.args).toEqual({ p_user: USER_ID, p_terms: "1", p_privacy: "1" });
    expect((await call(await marketsGET(req("/api/perps/markets")))).body).toMatchObject({ termsAccepted: false, acknowledged: true });
    h.state.terms = true;
    expect((await order()).status).toBe(200);
    expect((await call(await marketsGET(req("/api/perps/markets")))).body.termsAccepted).toBe(true);
  });

  it("on: an order with reduceOnly omitted is gated (only reduceOnly: true is exempt)", async () => {
    vi.stubEnv("TERMS_GATE_ENABLED", "true");
    h.state.terms = false;
    expect("reduceOnly" in OPEN).toBe(false);
    expect(await order(OPEN)).toMatchObject({ status: 403, body: { error: "terms_required" } });
    expect(await order({ ...OPEN, reduceOnly: false })).toMatchObject({ status: 403, body: { error: "terms_required" } });
    expect(builderCalls()).toHaveLength(0);
  });

  it("on: deposit and register stay ungated on the server (own funds into the own account; no position can open without a gated order)", async () => {
    vi.stubEnv("TERMS_GATE_ENABLED", "true");
    for (const terms of [false, "error"] as const) {
      h.state.terms = terms;
      h.state.rpc = [];
      mockNetwork();
      expect((await depositPOST(req("/api/perps/deposit", { taker: TAKER, amount: "5" })).then(call)).status).toBe(200);
      mockNetwork({ state: null });
      expect((await registerPOST(req("/api/perps/register", { taker: TAKER })).then(call)).status).toBe(200);
      expect(legalCalls()).toHaveLength(0);
    }
  });

  it("on: the terms come before the risk notice (a missing acceptance answers terms_required, not ack_required)", async () => {
    vi.stubEnv("TERMS_GATE_ENABLED", "true");
    h.state.terms = false;
    h.state.ack = false;
    expect((await order()).body.error).toBe("terms_required");
    h.state.terms = true;
    expect((await order()).body.error).toBe("ack_required");
  });

  it("on: a failed lookup fails closed on orders; the config answers termsAccepted: false (the panel asks) instead of failing", async () => {
    vi.stubEnv("TERMS_GATE_ENABLED", "true");
    h.state.terms = "error";
    expect(await order()).toMatchObject({ status: 502, body: { error: "upstream_error" } });
    expect(builderCalls()).toHaveLength(0);
    const config = await call(await marketsGET(req("/api/perps/markets")));
    expect(config.status).toBe(200);
    expect(config.body).toMatchObject({ termsAccepted: false, acknowledged: true });
  });

  it("on: close, cancel, withdraw and a reduce-only order are never blocked, not even by a failed lookup", async () => {
    vi.stubEnv("TERMS_GATE_ENABLED", "true");
    for (const terms of [false, "error"] as const) {
      h.state.terms = terms;
      h.state.rpc = [];
      mockNetwork();
      expect((await close()).status).toBe(200);
      expect((await withdraw()).status).toBe(200);
      expect((await cancel()).status).toBe(200);
      mockNetwork();
      const lots = BigInt(POSITION.lots);
      const r = await order({ ...OPEN, symbol: POSITION.symbol, side: lots > 0n ? "short" : "long", reduceOnly: true });
      expect(r.body.error).not.toBe("terms_required");
      expect(r.body.error).not.toBe("upstream_error");
      expect(legalCalls()).toHaveLength(0);
    }
  });
});

describe("priority fee follows the network load (plan perps-rebroadcast S4)", () => {
  const fee = async () => (await order()).body.summary?.networkFeeLamports as number;
  // The default simulation uses 700_000 CU, so an order is rebuilt with 840_000 (plan perps-cu-limit) and pays on that budget.
  const feeFor = (microPerCu: number) => Math.ceil((840_000 * microPerCu) / 1_000_000) + 5_000;

  it("uses the 75th percentile of recent fees on the order's writable accounts, never below the floor", async () => {
    mockNetwork({ prioFees: [0, 1_000, 50_000, 100_000, 200_000, 300_000, 400_000, 900_000] });
    expect(await fee()).toBe(feeFor(400_000));
    const asked = calls.find((c) => (c.body as { method?: string } | undefined)?.method === "getRecentPrioritizationFees")!.body as { params: [string[]] };
    expect(asked.params[0]).toContain(MARKET_SOL.marketPubkey);
    mockNetwork({ prioFees: [0, 0, 5, 10] });
    expect(await fee()).toBe(feeFor(20_000)); // the configured floor (PERPS_PRIORITY_MICROLAMPORTS default)
  });

  it("is capped so the whole budget never costs more than PERPS_MAX_PRIORITY_LAMPORTS, and falls back to the floor when no estimate can be read", async () => {
    mockNetwork({ prioFees: [50_000_000] });
    // (1_000_000 - 5_001) * 1e6 / 840_000 = 1_184_522 µL/CU -> ceil(994_998.5) + 5_000 = 999_999 lamports.
    expect(await fee()).toBe(999_999);
    // A deposit's smaller budget (CU_MONEY 500_000) has its own, higher price ceiling; the fee cap is the same.
    const dep = await depositPOST(req("/api/perps/deposit", { taker: TAKER, amount: "1" })).then(call);
    expect(dep.body.summary?.networkFeeLamports).toBe(999_999);
    mockNetwork({ prioFees: "down" });
    expect(await fee()).toBe(feeFor(20_000));
    mockNetwork({ prioFees: [] });
    expect(await fee()).toBe(feeFor(20_000));
  });

  it("ignores malformed estimates (NaN, negative, strings, null) and lets the cap win over a higher floor, never going below 0", async () => {
    mockNetwork({ prioFees: [Number.NaN, -5, "9" as unknown as number, null as unknown as number] });
    expect(await fee()).toBe(feeFor(20_000));
    // A cap below the floor: the cap wins (the fee limit is the rule), and a cap below one signature never turns negative.
    vi.stubEnv("PERPS_MAX_PRIORITY_LAMPORTS", "6000");
    mockNetwork({ prioFees: [400_000] });
    expect(await fee()).toBeLessThanOrEqual(6_000);
    vi.stubEnv("PERPS_MAX_PRIORITY_LAMPORTS", "5000");
    mockNetwork({ prioFees: [400_000] });
    expect(await fee()).toBe(5_000); // price 0: the signature fee alone
    // The case the review found: a deposit (CU_MONEY) at this cap computed a negative price before; now it is 0.
    mockNetwork({ prioFees: [400_000] });
    const dep = await depositPOST(req("/api/perps/deposit", { taker: TAKER, amount: "1" })).then(call);
    expect(dep.body.summary?.networkFeeLamports).toBe(5_000);
  });

  it("asks nothing for a registration (Phoenix builds it without a compute budget)", async () => {
    mockNetwork({ state: null, prioFees: [400_000] });
    await registerPOST(req("/api/perps/register", { taker: TAKER })).then(call);
    expect(calls.some((c) => ["getRecentPrioritizationFees", "getPriorityFeeEstimate"].includes((c.body as { method?: string } | undefined)?.method ?? ""))).toBe(false);
  });

  it("asks Helius' estimate when the RPC is Helius", async () => {
    vi.stubEnv("PERPS_RPC_URL", HELIUS_RPC);
    mockNetwork({ heliusFee: 250_000, prioFees: [1] });
    expect(await fee()).toBe(feeFor(250_000));
    const asked = calls.find((c) => (c.body as { method?: string } | undefined)?.method === "getPriorityFeeEstimate")!.body as { params: [{ accountKeys: string[]; options: unknown }] };
    expect(asked.params[0]).toMatchObject({ options: { priorityLevel: "High" } });
    expect(asked.params[0].accountKeys).toContain(MARKET_SOL.marketPubkey);
    // Helius without an estimate: the floor, not the other source and not an invented value.
    mockNetwork({ prioFees: [400_000] });
    expect(await fee()).toBe(feeFor(20_000));
  });
});

describe("compute budget from the simulation (plan perps-cu-limit)", () => {
  const simulated = () => calls.filter((c) => (c.body as { method?: string } | undefined)?.method === "simulateTransaction").map((c) => cuLimitOf((c.body as { params: [string] }).params[0]));
  const orderLimit = async () => {
    const r = await order();
    expect(r.status).toBe(200);
    return cuLimitOf(r.body.transaction);
  };

  it("rebuilds an order with what it used plus 20%, simulates that too, and pays the fee on it (the measured 2026-12-04 open)", async () => {
    mockNetwork({ units: 257_700, prioFees: [400_000] });
    expect(await orderLimit()).toBe(309_240);
    expect(simulated()).toEqual([1_400_000, 309_240]);
    const r = await order();
    expect(r.body.summary?.networkFeeLamports).toBe(Math.ceil((309_240 * 400_000) / 1_000_000) + 5_000);
  });

  it("keeps at least 50k CU of headroom and never asks above the flow's maximum", async () => {
    mockNetwork({ units: 36_887 });
    const dep = await depositPOST(req("/api/perps/deposit", { taker: TAKER, amount: "1" })).then(call);
    expect(dep.status).toBe(200);
    expect(cuLimitOf(dep.body.transaction)).toBe(86_887);
    mockNetwork({ units: 1_300_000 });
    expect(await orderLimit()).toBe(1_400_000);
    expect(simulated()).toEqual([1_400_000]); // nothing tighter to try
  });

  it("keeps the maximum when the simulation says nothing about what it used, or cannot be reached", async () => {
    for (const n of [{ units: "none" as const }, { units: 0 }, { simulation: "down" as const }]) {
      mockNetwork(n);
      expect(await orderLimit()).toBe(1_400_000);
      expect(simulated()).toHaveLength(1);
    }
  });

  it("keeps the simulated maximum when the tighter budget runs out of compute units (the runtime's own signals only)", async () => {
    const meter = ["Program FLiGHT invoke [1]", "Program FLiGHT consumed 309240 of 309240 compute units", "Program FLiGHT failed: exceeded CUs meter at BPF instruction #812"];
    for (const [err, logs] of [
      [{ InstructionError: [2, "ComputationalBudgetExceeded"] }, []],
      [{ InstructionError: [2, "ProgramFailedToComplete"] }, meter],
      [{ InstructionError: [2, "ProgramFailedToComplete"] }, ["Program FLiGHT consumed 309240 of 309240 compute units"]],
    ] as [unknown, string[]][]) {
      mockNetwork({ units: 257_700, simulationAt: (cu) => (cu === 309_240 ? err : null), simulationLogsAt: (cu) => (cu === 309_240 ? logs : undefined) });
      expect(await orderLimit()).toBe(1_400_000);
      expect(simulated()).toEqual([1_400_000, 309_240]);
    }
  });

  it("ProgramFailedToComplete without the meter's log (a panic, an access violation) refuses like any other failure", async () => {
    const panic = ["Program FLiGHT invoke [1]", "Program log: panicked at src/math.rs:41:9: attempt to multiply with overflow", "Program FLiGHT consumed 120000 of 309240 compute units"];
    mockNetwork({ units: 257_700, simulationAt: (cu) => (cu === 309_240 ? { InstructionError: [2, "ProgramFailedToComplete"] } : null), simulationLogsAt: (cu) => (cu === 309_240 ? panic : undefined) });
    expect(await order()).toMatchObject({ status: 422, body: { error: "simulation_failed" } });
  });

  it("refuses when the tighter transaction fails for any other reason (the state changed between the simulations), before the user signs", async () => {
    mockNetwork({ units: 257_700, simulationAt: (cu) => (cu === 309_240 ? { InstructionError: [2, { Custom: 6000 }] } : null) });
    expect(await order()).toMatchObject({ status: 422, body: { error: "simulation_failed" } });
    // An insufficient-funds refusal reads the same as on the first simulation
    mockNetwork({ units: 257_700, simulationAt: (cu) => (cu === 309_240 ? "InsufficientFundsForFee" : null) });
    expect(await order()).toMatchObject({ status: 422, body: { error: "insufficient_funds" } });
    expect(h.state.rpc.filter((x) => x.name === "perps_create_intent")).toHaveLength(0);
  });

  it("a 429 on the second simulation stops the prepare like every other paid call", async () => {
    mockNetwork({ units: 257_700, simulationAt: (cu) => (cu === 309_240 ? "busy" : null) });
    expect(await order()).toMatchObject({ status: 503, body: { error: "upstream_busy" } });
  });

  it("the post-trade collateral check reads the simulation of the transaction that is returned", async () => {
    const shown = Number((await order()).body.summary.collateralRaw);
    // The maximum keeps enough, the tighter one (the one returned) does not: refused.
    mockNetwork({ units: 257_700, childCollateralAt: (cu) => (cu === 1_400_000 ? BigInt(shown) : 1_000_000n) });
    expect(await order()).toMatchObject({ status: 502, body: { error: "inspection_failed" } });
    // And the reverse passes, with the tighter budget.
    mockNetwork({ units: 257_700, childCollateralAt: (cu) => (cu === 1_400_000 ? 1_000_000n : BigInt(shown)) });
    expect(await orderLimit()).toBe(309_240);
  });

  it("records the message hash of the bytes it returns (what /execute checks the signed transaction against)", async () => {
    mockNetwork({ units: 257_700 });
    const r = await order();
    const tx = getTransactionDecoder().decode(new Uint8Array(Buffer.from(r.body.transaction, "base64")));
    const created = h.state.rpc.filter((x) => x.name === "perps_create_intent").at(-1)!.args;
    expect(cuLimitOf(r.body.transaction)).toBe(309_240);
    expect(created.p_message_hash).toBe(createHash("sha256").update(Buffer.from(tx.messageBytes)).digest("hex"));
  });

  it("still refuses when the maximum itself fails, without trying a tighter budget", async () => {
    mockNetwork({ units: 257_700, simulation: { err: { InstructionError: [2, { Custom: 6000 }] } } });
    expect(await order()).toMatchObject({ status: 422, body: { error: "simulation_failed" } });
    expect(simulated()).toEqual([1_400_000]);
  });

  it("holds PERPS_MAX_PRIORITY_LAMPORTS at the tighter budget too", async () => {
    mockNetwork({ units: 257_700, prioFees: [50_000_000] });
    expect((await order()).body.summary?.networkFeeLamports).toBe(999_999);
    vi.stubEnv("PERPS_MAX_PRIORITY_LAMPORTS", "2000000");
    mockNetwork({ units: 257_700, prioFees: [1_000_003] }); // the peak measured on the order's accounts, 2026-12-05 00:06
    expect((await order()).body.summary?.networkFeeLamports).toBe(Math.ceil((309_240 * 1_000_003) / 1_000_000) + 5_000);
  });

  it("registration: no compute budget, one simulation", async () => {
    mockNetwork({ state: null, units: 24_637 });
    const r = await registerPOST(req("/api/perps/register", { taker: TAKER })).then(call);
    expect(r.status).toBe(200);
    expect(cuLimitOf(r.body.transaction)).toBeNull();
    expect(simulated()).toEqual([null]);
  });
});

describe("POST /api/perps/execute and GET /api/perps/status", () => {
  const wallet = testWallet();
  const INTENT = "11111111-2222-4333-8444-555555555555";
  let signed: Awaited<ReturnType<typeof signedTx>>;
  const row = (over: Record<string, unknown> = {}) => ({
    id: INTENT,
    taker: wallet.address,
    kind: "cancel",
    message_hash: signed.hash,
    status: "created",
    signature: null,
    error: null,
    expires_at: new Date(Date.now() + 40_000).toISOString(),
    last_valid_block_height: 1_000,
    ...over,
  });
  const exec = (body: unknown = { intentId: INTENT, signedTransaction: signed.signed }) => executePOST(req("/api/perps/execute", body)).then(call);
  const status = () => statusGET(req(`/api/perps/status?intentId=${INTENT}`)).then(call);
  const finished = () => h.state.rpc.filter((r) => r.name === "perps_finish").map((r) => r.args);
  const rpcMethods = () => calls.filter((c) => c.url === RPC).map((c) => (c.body as { method: string }).method);

  beforeEach(async () => {
    h.state.user = web3User(wallet.address);
    signed = await signedTx(wallet, [await cancelAllIx(wallet.address, 5, MARKET_SOL, KEYS)]);
    h.state.row = row();
  });

  it("forwards the wallet-signed transaction through Solana RPC and records it pending with its own signature", async () => {
    const r = await exec();
    expect(r).toMatchObject({ status: 200, body: { status: "pending", signature: signed.signature } });
    expect(rpcMethods()).toContain("sendTransaction");
    expect(calls.find((c) => (c.body as { method?: string } | undefined)?.method === "sendTransaction")!.body).toMatchObject({ params: [signed.signed, { encoding: "base64", skipPreflight: false, maxRetries: 0 }] }); // we resend through /execute, the node never does
    expect(finished()).toEqual([{ p_intent: INTENT, p_user: USER_ID, p_status: "pending", p_signature: signed.signature, p_error: null }]);
    expect(h.state.rpc.some((x) => x.name === "perps_claim_execute")).toBe(true);
  });

  it("Solflare/Phantom: a Lighthouse assertion the wallet appended is sent as signed when the prepared transaction comes back (#160 for perps)", async () => {
    // The wallet's edit: Lighthouse (pinned program) appended last, on the fee payer; the message is re-signed by the taker.
    const tx = getTransactionDecoder().decode(new Uint8Array(Buffer.from(signed.unsigned, "base64")));
    const m = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as never as { header: { numReadonlyNonSignerAccounts: number }; staticAccounts: string[]; instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[] };
    const edited = { ...m, header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts + 1 }, staticAccounts: [...m.staticAccounts, LIGHTHOUSE], instructions: [...m.instructions] };
    edited.instructions.push({ programAddressIndex: edited.staticAccounts.length - 1, accountIndices: [0], data: new Uint8Array([4, 1]) });
    const bytes = new Uint8Array(getCompiledTransactionMessageEncoder().encode(edited as never));
    const sig = walletSign(wallet, bytes);
    const walletSigned = Buffer.from(getTransactionEncoder().encode({ messageBytes: bytes, signatures: { [wallet.address]: sig } } as never)).toString("base64");
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    // Without the prepared transaction: refused as today, nothing sent.
    expect(await exec({ intentId: INTENT, signedTransaction: walletSigned })).toMatchObject({ status: 502, body: { error: "inspection_failed" } });
    expect(rpcMethods()).not.toContain("sendTransaction");

    const r = await exec({ intentId: INTENT, signedTransaction: walletSigned, preparedTransaction: signed.unsigned });
    const signature = getBase58Decoder().decode(sig);
    expect(r).toMatchObject({ status: 200, body: { status: "pending", signature } });
    expect(calls.find((c) => (c.body as { method?: string } | undefined)?.method === "sendTransaction")!.body).toMatchObject({ params: [walletSigned, expect.anything()] });
    expect(info.mock.calls.some(([line]) => String(line).includes("wallet-edited transaction accepted") && String(line).includes("lighthouse") && !String(line).includes(wallet.address))).toBe(true);
    // The rebroadcast resends exactly the wallet's bytes (review of #447).
    expect(h.state.rpc.find((x) => x.name === "perps_store_signed")?.args).toEqual({ p_intent: INTENT, p_user: USER_ID, p_signed_tx: walletSigned });
    info.mockRestore();

    // Registration under the same wallet edit: Phoenix gets the wallet's bytes, nothing is kept for a rebroadcast.
    h.state.rpc = [];
    calls.length = 0;
    h.state.row = row({ kind: "register" });
    const reg = await exec({ intentId: INTENT, signedTransaction: walletSigned, preparedTransaction: signed.unsigned });
    expect(reg.body).toMatchObject({ status: "pending", signature });
    expect(calls.find((c) => c.url.endsWith("/v1/exchange/send-register-ixs"))!.body).toMatchObject({ transaction: walletSigned });
    expect(rpcMethods()).not.toContain("sendTransaction");
    expect(h.state.rpc.some((x) => x.name === "perps_store_signed")).toBe(false);
  });

  it("an incomplete builder config makes execute and status answer 503 not_configured, never pending or 502", async () => {
    vi.stubEnv("PHOENIX_BUILDER_AUTHORITY", "");
    const r = await exec();
    expect(r).toMatchObject({ status: 503, body: { error: "not_configured" } });
    expect(h.state.rpc.some((x) => x.name === "perps_claim_execute")).toBe(true); // the claim happened, so the throw is after it
    expect(finished()).toEqual([]); // nothing was sent, so nothing is recorded as maybe-sent
    expect(rpcMethods()).not.toContain("sendTransaction");
    h.state.row = row({ status: "pending", signature: signed.signature });
    expect(await status()).toMatchObject({ status: 503, body: { error: "not_configured" } });
  });

  it("execute of close/cancel/withdraw charges a screening miss only without a perps footprint", async () => {
    vi.stubEnv("SWAP_SANCTIONS_PROVIDER", "chainalysis");
    vi.stubEnv("SWAP_SANCTIONS_API_KEY", "ck");
    const sanctionsHits = () => h.state.rpc.filter((r) => r.name === "rate_limit_hit" && r.args.p_key === "upstream:sanctions");
    for (const kind of ["close", "cancel", "withdraw"]) {
      h.state.footprint = null;
      h.state.rpc = [];
      h.state.screens.clear();
      clearSwapCaches();
      h.state.row = row({ kind });
      expect((await exec()).status).toBe(200);
      expect(sanctionsHits()).toHaveLength(1);
      h.state.footprint = wallet.address;
      h.state.rpc = [];
      h.state.screens.clear();
      clearSwapCaches();
      expect((await exec()).status).toBe(200);
      expect(sanctionsHits()).toHaveLength(0);
    }
  });

  it("sends a registration through Phoenix (which adds its onboarder signature), never straight to RPC", async () => {
    h.state.row = row({ kind: "register" });
    const r = await exec();
    expect(r.body).toMatchObject({ status: "pending", signature: signed.signature });
    expect(rpcMethods()).not.toContain("sendTransaction");
    expect(calls.find((c) => c.url.endsWith("/v1/exchange/send-register-ixs"))!.body).toMatchObject({ transaction: signed.signed, traderAuthority: wallet.address, txFeePayer: wallet.address, traderPdaIndex: 0, traderSubaccountIndex: 0 });
    // No bytes kept for a rebroadcast: Phoenix sends the registration with its own signature.
    expect(h.state.rpc.some((x) => x.name === "perps_store_signed")).toBe(false);
  });

  it("refuses a transaction whose message differs from the inspected one, or that is not signed by the taker", async () => {
    const other = await signedTx(wallet, [await cancelAllIx(wallet.address, 6, MARKET_SOL, KEYS)]);
    expect(await exec({ intentId: INTENT, signedTransaction: other.signed })).toMatchObject({ status: 502, body: { error: "inspection_failed" } });
    expect(await exec({ intentId: INTENT, signedTransaction: signed.unsigned })).toMatchObject({ status: 502, body: { error: "inspection_failed" } });
    const forged = await signedTx(testWallet(), [await cancelAllIx(wallet.address, 5, MARKET_SOL, KEYS)]);
    expect((await exec({ intentId: INTENT, signedTransaction: forged.signed })).body.error).toBe("inspection_failed");
    expect(rpcMethods()).not.toContain("sendTransaction");
    expect(h.state.rpc.some((x) => x.name === "perps_claim_execute")).toBe(false);
  });

  it("is idempotent: a claim lost to another call reports that call's pending state without sending; a finished intent returns its stored result", async () => {
    h.state.claim = false;
    h.state.onClaim = () => (h.state.row = row({ status: "executing" }));
    expect((await exec()).body).toEqual({ status: "pending" });
    h.state.row = row();
    h.state.onClaim = () => (h.state.row = row({ status: "pending", signature: signed.signature }));
    expect((await exec()).body).toEqual({ status: "pending", signature: signed.signature });
    expect(rpcMethods()).not.toContain("sendTransaction");
    h.state.onClaim = null;
    h.state.row = row({ status: "landed", signature: "SIGLANDED" });
    expect((await exec()).body).toEqual({ status: "landed", signature: "SIGLANDED" });
    h.state.row = row({ status: "failed", error: "garbage text" });
    expect((await exec()).body).toEqual({ status: "failed", error: "tx_failed" });
  });

  it("a claim lost to a newer prepare (superseded) is a terminal failed/superseded, and nothing is sent", async () => {
    h.state.claim = false;
    // perps_create_intent marked the unsigned row failed/superseded between the check and the claim.
    h.state.onClaim = () => (h.state.row = row({ status: "failed", error: "superseded" }));
    const r = await exec();
    expect(r.body).toEqual({ status: "failed", error: "superseded" });
    expect(rpcMethods()).not.toContain("sendTransaction");
    expect(calls.some((c) => c.url !== RPC)).toBe(false);
    expect(finished()).toEqual([]);
    // The status route says the same.
    expect((await status()).body).toEqual({ status: "failed", error: "superseded" });
  });

  it("a lost claim on a row still unclaimed is a retryable error, never pending", async () => {
    h.state.claim = false;
    const r = await exec();
    expect(r.body.error).toBe("upstream_error");
    expect(r.body.status).toBeUndefined();
    expect(rpcMethods()).not.toContain("sendTransaction");
  });

  it("the stored reason is read as stored, never inferred: failed/expired means the blockhash died, with or without a signature", async () => {
    h.state.row = row({ status: "failed", error: "expired", signature: "SIGX" });
    expect((await status()).body).toEqual({ status: "failed", signature: "SIGX", error: "expired" });
    h.state.row = row({ status: "failed", error: "expired" });
    expect((await status()).body).toEqual({ status: "failed", error: "expired" });
    h.state.row = row({ status: "failed", error: "raw upstream text" });
    expect((await status()).body).toEqual({ status: "failed", error: "tx_failed" });
  });

  it("refuses an expired, foreign or unknown intent, and re-checks the wallet, geo and sanctions at execution", async () => {
    h.state.row = row({ expires_at: new Date(Date.now() - 1_000).toISOString() });
    expect(await exec()).toMatchObject({ status: 410, body: { error: "quote_expired" } });
    h.state.row = null;
    expect((await exec()).body.error).toBe("invalid_request");
    h.state.row = row();
    h.state.user = web3User(STRANGER);
    expect((await exec()).body.error).toBe("wallet_not_verified");
    h.state.user = web3User(wallet.address);
    vi.stubEnv("VERCEL", "1");
    expect((await call(await executePOST(req("/api/perps/execute", { intentId: INTENT, signedTransaction: signed.signed }, { "x-vercel-ip-country": "US" })))).body.error).toBe("geo_blocked");
    expect((await exec({ intentId: "nope", signedTransaction: signed.signed })).body.error).toBe("invalid_request");
    expect((await exec({ intentId: INTENT, signedTransaction: "not base64!" })).body.error).toBe("invalid_request");
  });

  it("records Phoenix refusing to co-sign a registration (4xx at send-register-ixs) as failed(rejected), a 5xx as pending", async () => {
    h.state.row = row({ kind: "register" });
    for (const refused of [400, 403, 422]) {
      h.state.row = row({ kind: "register" });
      mockNetwork({ registerSend: refused });
      expect((await exec()).body).toEqual({ status: "failed", error: "rejected" });
      // The signature is kept: Phoenix documents no error statuses, so the row stays matchable to the chain.
      expect(finished().at(-1)).toMatchObject({ p_status: "failed", p_error: "rejected", p_signature: signed.signature });
      expect(rpcMethods()).not.toContain("sendTransaction");
    }
    // Rate limit, timeout and server errors are not a refusal: outcome unknown, pending with the signature.
    for (const unknown of [408, 429, 503]) {
      h.state.row = row({ kind: "register" });
      mockNetwork({ registerSend: unknown });
      expect((await exec()).body).toMatchObject({ status: "pending", signature: signed.signature });
    }
  });

  it("records an RPC refusal as failed(rejected), and an unknown outcome as pending so the transaction can still settle", async () => {
    mockNetwork({ send: "reject" });
    expect((await exec()).body).toEqual({ status: "failed", error: "rejected" });
    expect(finished().at(-1)).toMatchObject({ p_status: "failed", p_error: "rejected" });
    mockNetwork({ send: "down" });
    expect((await exec()).body).toMatchObject({ status: "pending", signature: signed.signature });
    expect(finished().at(-1)).toMatchObject({ p_status: "pending", p_signature: signed.signature });
  });

  it("status: landed, failed on-chain, still in flight, and expired by blockhash", async () => {
    h.state.row = row({ status: "pending", signature: signed.signature });
    mockNetwork({ sigStatus: { err: null, confirmationStatus: "confirmed" } });
    expect((await status()).body).toEqual({ status: "landed", signature: signed.signature });
    expect(finished().at(-1)).toMatchObject({ p_status: "landed" });
    mockNetwork({ sigStatus: { err: { InstructionError: [3, "Custom"] }, confirmationStatus: "confirmed" } });
    expect((await status()).body).toEqual({ status: "failed", signature: signed.signature, error: "tx_failed" });
    mockNetwork({ sigStatus: null, height: 500 });
    expect((await status()).body).toEqual({ status: "pending", signature: signed.signature });
    mockNetwork({ sigStatus: null, height: 1_001 });
    expect((await status()).body).toEqual({ status: "failed", signature: signed.signature, error: "expired" });
    mockNetwork({ sigStatus: { err: null, confirmationStatus: "processed" }, height: 500 });
    expect((await status()).body.status).toBe("pending");
  });

  it("status: a landed order or close schedules the fill read once; a landed deposit or a pending order does not (perps-fills S1)", async () => {
    for (const [kind, want] of [["order", 1], ["close", 1], ["deposit", 0], ["withdraw", 0]] as const) {
      afterCalls.list = [];
      h.state.row = row({ kind, status: "pending", signature: signed.signature });
      mockNetwork({ sigStatus: { err: null, confirmationStatus: "confirmed" } });
      expect((await status()).body).toEqual({ status: "landed", signature: signed.signature });
      expect(afterCalls.list).toHaveLength(want);
    }
    // The scheduled read is for this wallet and this transaction.
    const seen: unknown[] = [];
    afterCalls.list = [];
    afterCalls.hook = (fn) => seen.push(fn);
    h.state.row = row({ kind: "order", status: "pending", signature: signed.signature });
    mockNetwork({ sigStatus: { err: null, confirmationStatus: "confirmed" } });
    await status();
    afterCalls.hook = null;
    expect(seen).toHaveLength(1);
    // Scheduling that throws never costs the answer: the order landed, the client hears it.
    afterCalls.throws = true;
    h.state.row = row({ kind: "close", status: "pending", signature: signed.signature });
    mockNetwork({ sigStatus: { err: null, confirmationStatus: "confirmed" } });
    expect((await status()).body).toEqual({ status: "landed", signature: signed.signature });
    afterCalls.throws = false;
    afterCalls.list = [];
    h.state.row = row({ kind: "order", status: "pending", signature: signed.signature });
    mockNetwork({ sigStatus: null, height: 500 });
    expect((await status()).body.status).toBe("pending");
    h.state.row = row({ kind: "order", status: "landed", signature: signed.signature });
    expect((await status()).body.status).toBe("landed"); // already recorded landed: no second read
    expect(afterCalls.list).toHaveLength(0);
  });

  it("execute keeps the signed bytes for the rebroadcast before the first send (never for register)", async () => {
    await exec();
    const stored = h.state.rpc.find((x) => x.name === "perps_store_signed");
    expect(stored?.args).toEqual({ p_intent: INTENT, p_user: USER_ID, p_signed_tx: signed.signed });
    expect(h.state.rpc.findIndex((x) => x.name === "perps_store_signed")).toBeLessThan(h.state.rpc.findIndex((x) => x.name === "perps_finish"));
  });

  it("status rebroadcasts the same signed bytes while the transaction is unseen and its blockhash lives (measured 04.12.2026: one send was dropped)", async () => {
    h.state.row = row({ status: "pending", signature: signed.signature });
    h.state.resend = signed.signed;
    mockNetwork({ sigStatus: null, height: 500 });
    expect((await status()).body).toEqual({ status: "pending", signature: signed.signature });
    expect(h.state.rpc.find((x) => x.name === "perps_take_resend")?.args).toEqual({ p_intent: INTENT, p_user: USER_ID, p_min_gap: "2 seconds" });
    const sends = calls.filter((c) => (c.body as { method?: string } | undefined)?.method === "sendTransaction");
    expect(sends).toHaveLength(1);
    expect(sends[0]!.body).toMatchObject({ params: [signed.signed, { encoding: "base64", skipPreflight: false, maxRetries: 0 }] });
    // Not due (another caller sent within the gap): nothing is sent.
    h.state.resend = null;
    calls.length = 0;
    expect((await status()).body.status).toBe("pending");
    expect(rpcMethods()).not.toContain("sendTransaction");
    // A failing resend changes nothing: still pending, nothing recorded.
    h.state.resend = signed.signed;
    mockNetwork({ sigStatus: null, height: 500, send: "down" });
    h.state.rpc = [];
    expect((await status()).body).toEqual({ status: "pending", signature: signed.signature });
    expect(finished()).toEqual([]);
  });

  it("status never rebroadcasts a landed, failed or expired transaction", async () => {
    h.state.row = row({ status: "pending", signature: signed.signature });
    h.state.resend = signed.signed;
    mockNetwork({ sigStatus: { err: null, confirmationStatus: "confirmed" } });
    await status();
    mockNetwork({ sigStatus: { err: { InstructionError: [3, "Custom"] }, confirmationStatus: "confirmed" } });
    await status();
    mockNetwork({ sigStatus: null, height: 1_001 });
    await status();
    expect(h.state.rpc.some((x) => x.name === "perps_take_resend")).toBe(false);
    expect(rpcMethods()).not.toContain("sendTransaction");
  });

  it("status: an unsigned order is pending through its expiry plus the 120 s pre-claim grace, then failed; a stored result is returned without asking the network", async () => {
    h.state.row = row({ expires_at: new Date(Date.now() - 1_000).toISOString() });
    expect((await status()).body).toEqual({ status: "pending" });
    h.state.row = row({ expires_at: new Date(Date.now() - 60_000).toISOString() });
    expect((await status()).body).toEqual({ status: "pending" });
    h.state.row = row({ expires_at: new Date(Date.now() - 121_000).toISOString() });
    expect((await status()).body).toEqual({ status: "failed", error: "quote_expired" });
    h.state.row = row({ status: "landed", signature: "SIG" });
    calls = [];
    expect((await status()).body).toEqual({ status: "landed", signature: "SIG" });
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Audit hardening (real-money): API-trusted market data, notional/deposit caps, post-open sweep, invite gate, dev posture.
// ---------------------------------------------------------------------------------------------------------------------

const ixDiscriminators = (base64: string): string[] => {
  const tx = getTransactionDecoder().decode(new Uint8Array(Buffer.from(base64, "base64")));
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as { instructions: { data?: Uint8Array }[] };
  return message.instructions.map((i) => Buffer.from(i.data ?? new Uint8Array()).subarray(0, 8).toString("hex"));
};
const SWEEPS = [PHOENIX_IX.transferCollateralChildToParent, PHOENIX_IX.transferNativeSolFromChildToParent].map((d) => Buffer.from(d).toString("hex"));

describe("market data is not taken from Phoenix's API", () => {
  const withMarket = (over: Record<string, unknown>) => MARKETS.map((m) => (m.symbol === "SOL" ? { ...m, ...over } : m));

  it("refuses a market account, spline, tick size or lot decimals that differ from the pins and the chain, and builds nothing", async () => {
    for (const over of [{ marketPubkey: STRANGER }, { splinePubkey: STRANGER }, { tickSize: 1 }, { baseLotsDecimals: 3 }]) {
      mockNetwork({ markets: withMarket(over) });
      expect(await order(), JSON.stringify(over)).toMatchObject({ status: 502, body: { error: "market_unverified" } });
    }
    expect(builderCalls()).toHaveLength(0);
  });

  it("refuses when the on-chain market account disagrees: other tick size, other lot decimals, other symbol, other owner, missing", async () => {
    for (const market of [{ tickSize: 1 }, { decimals: 3 }, { symbol: "BTC" }, { owner: STRANGER }, { missing: true }]) {
      mockNetwork({ market });
      expect(await order(), JSON.stringify(market)).toMatchObject({ status: 502, body: { error: "market_unverified" } });
    }
    expect(builderCalls()).toHaveLength(0);
  });

  it("sizes the order with the lot decimals read from the chain, which equal the pinned ones", async () => {
    const r = await order({ ...OPEN, size: 0.1 });
    expect(r.status).toBe(200);
    expect(r.body.summary).toMatchObject({ size: 0.1, baseLots: "10" });
  });

  it("applies to close and cancel too", async () => {
    const skr = MARKETS.map((m) => (m.symbol === POSITION.symbol ? { ...m, tickSize: 7 } : m));
    mockNetwork({ markets: skr });
    expect((await closePOST(req("/api/perps/close", { taker: TAKER, symbol: POSITION.symbol })).then(call)).body.error).toBe("market_unverified");
    expect((await cancelPOST(req("/api/perps/cancel", { taker: TAKER, symbol: POSITION.symbol, subaccountIndex: POSITION.subaccountIndex })).then(call)).body.error).not.toBe(undefined);
    expect(builderCalls()).toHaveLength(0);
  });

  it("a market outside the pin map cannot be traded even when the operator lists it", async () => {
    vi.stubEnv("PERPS_MARKETS", "SOL-PERP, DOGE-PERP");
    const doge = { ...MARKETS.find((m) => m.symbol === "SOL")!, symbol: "DOGE" };
    mockNetwork({ markets: [...MARKETS, doge] });
    expect(await order({ ...OPEN, symbol: "DOGE" })).toMatchObject({ status: 422, body: { error: "market_not_allowed" } });
  });
});

describe("the mark is checked against an independent oracle (Pyth)", () => {
  it("accepts a mark within 1% of Pyth and refuses beyond it, both ways", async () => {
    mockNetwork({ oracle: 119.52 * 1.009 });
    expect((await order()).status).toBe(200);
    for (const factor of [1.02, 0.98]) {
      mockNetwork({ oracle: 119.52 * factor });
      expect(await order(), String(factor)).toMatchObject({ status: 502, body: { error: "market_unverified" } });
    }
    expect(builderCalls()).toHaveLength(0);
  });

  it("refuses a stale, future-dated, too uncertain, partially verified or missing Pyth price", async () => {
    for (const oracle of [{ ageSeconds: 600 }, { ageSeconds: -120 }, { conf: 119.52 * 0.03 }, { verification: 0 }, "missing"] as const) {
      mockNetwork({ oracle });
      expect(await order(), JSON.stringify(oracle)).toMatchObject({ status: 502, body: { error: "market_unverified" } });
    }
  });

  it("the oracle guards limit orders and closes of markets that have a feed", async () => {
    mockNetwork({ oracle: 140 });
    expect((await order({ ...OPEN, type: "limit", price: 119 })).body.error).toBe("market_unverified");
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[1].positions = [{ symbol: "SOL", basePositionLots: "20", entryPriceUsd: "119", unsettledFundingQuoteLots: "0" }];
    mockNetwork({ oracle: 140, state });
    expect((await closePOST(req("/api/perps/close", { taker: TAKER, symbol: "SOL" })).then(call)).body.error).toBe("market_unverified");
  });

  it("a market without a feed cannot be opened, but its position can still be closed", async () => {
    vi.stubEnv("PERPS_MARKETS", "SOL-PERP, SKR-PERP");
    mockNetwork();
    const skr = await order({ ...OPEN, symbol: "SKR", size: 1, leverage: 3 });
    expect(skr, JSON.stringify(skr.body)).toMatchObject({ status: 502, body: { error: "market_unverified" } });
    const close = await closePOST(req("/api/perps/close", { taker: TAKER, symbol: POSITION.symbol })).then(call);
    expect(close.status).toBe(200);
  });
});

describe("no ChartRunner caps by default: only Phoenix's own limits", () => {
  beforeEach(() => {
    for (const k of ["PERPS_MAX_NOTIONAL_USD", "PERPS_MAX_LEVERAGE", "PERPS_MAX_DEPOSIT_USD"]) vi.stubEnv(k, undefined);
  });

  it("reports no caps in the market list", async () => {
    const r = await call(await marketsGET(req("/api/perps/markets")));
    expect(r.body).toMatchObject({ maxNotionalUsd: null, maxLeverage: null, maxDepositUsd: null });
    expect(r.body.markets[0]).toMatchObject({ symbol: "SOL", maxLeverage: 25 });
  });

  it("allows any size at up to the market's Phoenix leverage, and nothing above it", async () => {
    expect((await order({ ...OPEN, size: 10, leverage: 25 })).status).toBe(200); // ~$1,210, over the old $100 and 5x
    expect(await order({ ...OPEN, size: 10, leverage: 26 })).toMatchObject({ status: 422, body: { error: "leverage_too_high" } });
  });

  it("follows Phoenix's leverage tier for the size the market would hold, 1x above every tier", async () => {
    // SOL tiers (fixture): 25x up to 32,164,684 lots, then 1x; the last tier ends at 32,164,687 lots.
    expect(await order({ ...OPEN, size: 321646.86, leverage: 2 })).toMatchObject({ status: 422, body: { error: "leverage_too_high" } });
    expect(await order({ ...OPEN, size: 400000, leverage: 2 })).toMatchObject({ status: 422, body: { error: "leverage_too_high" } });
    expect((await order({ ...OPEN, size: 400000, leverage: 1 })).body.error).toBe("insufficient_funds"); // allowed by the tier, not by the balance
    expect(builderCalls()).toHaveLength(0);
  });

  it("counts the held position (long or short) and resting orders toward the tier", async () => {
    // Held at the very top of SOL's 25x tier (32,164,684 lots): one more lot is in the 1x tier.
    for (const held of ["32164684", "-32164684"]) {
      const state = structuredClone(fixture("state"));
      state.snapshot.subaccounts[1].positions = [{ symbol: "SOL", basePositionLots: held, entryPriceUsd: "119", unsettledFundingQuoteLots: "0" }];
      mockNetwork({ state });
      expect(await order({ ...OPEN, size: 0.01, leverage: 2 })).toMatchObject({ status: 422, body: { error: "leverage_too_high" } });
    }
  });

  it("reduce-only is never held to a tier, and an absurd size is refused, not a crash", async () => {
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[1].positions = [{ symbol: "SOL", basePositionLots: "32164684", entryPriceUsd: "119", unsettledFundingQuoteLots: "0" }];
    mockNetwork({ state });
    expect((await order({ ...OPEN, side: "short", size: 1, reduceOnly: true })).status).toBe(200);
    mockNetwork();
    expect(await order({ ...OPEN, size: 1e300 })).toMatchObject({ status: 400, body: { error: "invalid_request" } });
  });

  it("deposits any amount, and hands no cap to the database", async () => {
    expect((await depositPOST(req("/api/perps/deposit", { taker: TAKER, amount: "5000" })).then(call)).status).toBe(200);
    expect(h.state.rpc.find((x) => x.name === "perps_create_intent")!.args).toMatchObject({ p_kind: "deposit", p_max_deposit_raw: null });
  });
});

describe("notional cap: resting orders, concurrency, daily deposits", () => {
  const resting = (symbol: string, lots: string, reduceOnly = false) => {
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[1].orders = [{ symbol, orders: [{ orderSequenceNumber: "1", side: "bid", priceTicks: "11000", priceUsd: "110", sizeRemainingLots: lots, reduceOnly }] }];
    return state;
  };

  it("counts resting orders as if they had filled", async () => {
    mockNetwork({ state: resting("SOL", "60") }); // 0.6 SOL resting ~ $72
    expect(await order({ ...OPEN, size: 0.3 })).toMatchObject({ status: 422, body: { error: "size_cap" } });
    expect((await order({ ...OPEN, size: 0.2 })).status).toBe(200);
  });

  it("ignores resting reduce-only orders and orders in other markets", async () => {
    mockNetwork({ state: resting("SOL", "60", true) });
    expect((await order({ ...OPEN, size: 0.3 })).status).toBe(200);
    mockNetwork({ state: resting("BTC", "60") });
    expect((await order({ ...OPEN, size: 0.3 })).status).toBe(200);
  });

  it("an intent that races another in the same market is refused with order_in_flight (the database serialises prepares)", async () => {
    const orig = h.service.rpc;
    h.service.rpc = async (name: string, args: Record<string, unknown>) => (name === "perps_create_intent" ? { data: null, error: { message: "order_in_flight" } } : orig(name, args)) as never;
    expect(await order()).toMatchObject({ status: 409, body: { error: "order_in_flight" } });
    h.service.rpc = orig;
  });

  it("deposits: the cap is handed to the database to enforce cumulatively per 24 h, and its refusal is size_cap", async () => {
    const dep = (amount: string) => depositPOST(req("/api/perps/deposit", { taker: TAKER, amount })).then(call);
    expect((await dep("60")).status).toBe(200);
    expect(h.state.rpc.find((x) => x.name === "perps_create_intent")!.args).toMatchObject({ p_kind: "deposit", p_max_deposit_raw: 100_000_000 });
    const orig = h.service.rpc;
    h.service.rpc = async (name: string, args: Record<string, unknown>) => (name === "perps_create_intent" ? { data: null, error: { message: "deposit_cap" } } : orig(name, args)) as never;
    expect(await dep("60")).toMatchObject({ status: 422, body: { error: "size_cap" } });
    h.service.rpc = orig;
    // Orders never carry a deposit cap.
    await order();
    expect(h.state.rpc.filter((x) => x.name === "perps_create_intent").at(-1)!.args.p_max_deposit_raw).toBeNull();
  });
});

describe("the post-open collateral sweep", () => {
  it("is not in the transaction of an opening order, though Phoenix's builder returned it", async () => {
    // The recorded builder answer for an open carries both sweeps...
    expect(builderAnswer("market", { authority: TAKER, symbol: "SOL", side: "bid", numBaseLots: 10, transferAmount: 3_000_000, maxPriceInTicks: 12_072 }).instructions.map((i) => Buffer.from(i.data).subarray(0, 8).toString("hex"))).toEqual(expect.arrayContaining(SWEEPS));
    // ...and the server's transaction has neither, for market and limit opens.
    for (const body of [OPEN, { ...OPEN, type: "limit", price: 119 }, { ...OPEN, side: "short" }]) {
      const r = await order(body);
      expect(r.status).toBe(200);
      const found = ixDiscriminators(r.body.transaction);
      for (const sweep of SWEEPS) expect(found).not.toContain(sweep);
    }
  });

  it("asks the node for the isolated subaccount's post-trade state and refuses when the collateral left is below the margin shown", async () => {
    const shown = Number((await order()).body.summary.collateralRaw); // 0.1 SOL at 5x plus the taker fee
    mockNetwork({ childCollateral: BigInt(shown - 4_000) }); // the taker fee came out of it: fine
    expect((await order()).status).toBe(200);
    const sim = calls.find((c) => (c.body as { method?: string } | undefined)?.method === "simulateTransaction")!.body as { params: [string, { accounts: { addresses: string[] } }] };
    expect(sim.params[1].accounts.addresses).toHaveLength(1);
    mockNetwork({ childCollateral: 1_000_000n }); // something took most of it back
    expect(await order()).toMatchObject({ status: 502, body: { error: "inspection_failed" } });
  });

  it("closing keeps Phoenix's sweep (it returns the freed collateral) and asks for no account state", async () => {
    const r = await closePOST(req("/api/perps/close", { taker: TAKER, symbol: POSITION.symbol })).then(call);
    expect(r.status).toBe(200);
    expect(ixDiscriminators(r.body.transaction).some((d) => SWEEPS.includes(d))).toBe(true);
    const sim = calls.find((c) => (c.body as { method?: string } | undefined)?.method === "simulateTransaction")!.body as { params: [string, { accounts?: unknown }] };
    expect(sim.params[1].accounts).toBeUndefined();
  });
});

describe("Phoenix access and the dev posture", () => {
  it("refuses with 'Phoenix access required' when the invite lookup fails while the exchange is gated", async () => {
    mockNetwork({ invite: "down" });
    const r = await order();
    expect(r).toMatchObject({ status: 403, body: { error: "exchange_gated" } });
    expect(r.body.message).toMatch(/Phoenix access required/);
    expect((await depositPOST(req("/api/perps/deposit", { taker: TAKER, amount: "5" })).then(call)).body.error).toBe("exchange_gated");
    expect(builderCalls()).toHaveLength(0);
  });

  it("every route answers 404 on a non-production NODE_ENV unless PERPS_DEV_ALLOW=true (geo and sanctions fail open there)", async () => {
    vi.stubEnv("PERPS_DEV_ALLOW", "");
    expect(await order()).toMatchObject({ status: 404, body: { error: "not_enabled" } });
    expect((await marketsGET(req("/api/perps/markets"))).status).toBe(404);
    vi.stubEnv("PERPS_DEV_ALLOW", "true");
    expect((await marketsGET(req("/api/perps/markets"))).status).toBe(200);
  });
});

describe("paid-upstream budget and breaker (Phoenix, perps RPC, sanctions provider)", () => {
  const upstreamHits = () => h.state.rpc.filter((r) => r.name === "rate_limit_hit" && String(r.args.p_key).startsWith("upstream:")).map((r) => String(r.args.p_key));
  const paid = () => calls.filter((c) => c.url.startsWith(API) || c.url === RPC || c.url.includes("chainalysis"));
  const sub = (fixture("state") as { snapshot: { subaccounts: { subaccountIndex: number }[] } }).snapshot.subaccounts[1]!.subaccountIndex;
  const spyWarn = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);
  let warn: ReturnType<typeof spyWarn>;
  beforeEach(() => {
    warn = spyWarn();
  });
  afterEach(() => {
    warn.mockRestore();
    vi.useRealTimers();
  });
  const sanctionsOn = () => {
    vi.stubEnv("SWAP_SANCTIONS_PROVIDER", "chainalysis");
    vi.stubEnv("SWAP_SANCTIONS_API_KEY", "ck");
  };
  /** Risk-reducing actions on a state with a resting order to cancel. */
  const reduceRisk = async () => {
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[1].orders = [{ symbol: POSITION.symbol, orders: [{ orderSequenceNumber: "7", side: "bid", priceTicks: "10", priceUsd: "0.00001", sizeRemainingLots: "3" }] }];
    net = { state }; // not mockNetwork(): that would also reset the breaker
    return [
      await call(await closePOST(req("/api/perps/close", { taker: TAKER, symbol: POSITION.symbol }))),
      await call(await cancelPOST(req("/api/perps/cancel", { taker: TAKER, symbol: POSITION.symbol, subaccountIndex: sub }))),
      await call(await withdrawPOST(req("/api/perps/withdraw", { taker: TAKER, amount: "10" }))),
    ];
  };
  /** Phoenix answers every call with 429 while `fn` runs. */
  const phoenix429 = async (fn: () => Promise<unknown>) => {
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", (async (url: string | URL, init?: RequestInit) => (String(url).startsWith(API) ? jsonRes({ error: "slow down" }, 429) : base(url, init))) as typeof fetch);
    try {
      await fn();
    } finally {
      vi.stubGlobal("fetch", base);
    }
  };

  it("an order refused for the terms or the risk notice costs nothing: no budget unit, no screening, no paid call", async () => {
    sanctionsOn();
    vi.stubEnv("TERMS_GATE_ENABLED", "true");
    for (const [terms, ack, code] of [[false, true, "terms_required"], ["error", true, "upstream_error"], [true, false, "ack_required"]] as const) {
      h.state.terms = terms;
      h.state.ack = ack;
      h.state.rpc = [];
      mockNetwork();
      expect((await order()).body.error).toBe(code);
      expect(upstreamHits()).toEqual([]);
      expect(paid()).toEqual([]);
    }
    h.state.terms = true;
    h.state.ack = true;
    h.state.rpc = [];
    mockNetwork();
    expect((await order()).status).toBe(200);
    expect(upstreamHits()).toEqual(["upstream:perps", "upstream:sanctions"]);
  });

  it("charges new-risk prepares (order, deposit, register); never close, cancel or withdraw (their screening miss only takes the daily budget)", async () => {
    sanctionsOn();
    expect((await order()).status).toBe(200);
    expect(upstreamHits()).toEqual(["upstream:perps", "upstream:sanctions"]);
    h.state.rpc = [];
    h.state.screens.clear();
    clearSwapCaches();
    const r = await reduceRisk();
    expect(r.map((x) => x.status)).toEqual([200, 200, 200]);
    // One miss (then cached), counted per wallet per day only: no window budget, no breaker (audit 2026-11-03 L2).
    expect(upstreamHits()).toEqual([expect.stringMatching(/^upstream:sanctions:day:wallet:[0-9a-f]{32}$/)]);
    h.state.rpc = [];
    expect((await call(await marketsGET(req("/api/perps/markets")))).status).toBe(200);
    expect(upstreamHits()).toEqual([]);
  });

  it("close, cancel and withdraw still work with every budget spent and the breaker open", async () => {
    sanctionsOn();
    h.state.rate = (k) => !k.startsWith("upstream:");
    clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
    expect((await order()).body.error).toBe("upstream_busy");
    // open the perps and sanctions breakers too
    h.state.rate = () => true;
    clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
    await phoenix429(async () => {
      for (let i = 0; i < 3; i++) await order();
    });
    expect(upstreamOpen("perps")).toBe(true);
    h.state.rate = (k) => !k.startsWith("upstream:");
    expect((await reduceRisk()).map((x) => x.status)).toEqual([200, 200, 200]);
    expect(upstreamOpen("perps")).toBe(true);
  });

  it("unverified, anonymous and rate-limited callers never charge any budget", async () => {
    sanctionsOn();
    h.state.user = { id: USER_ID, is_anonymous: true };
    expect((await order()).body.error).toBe("wallet_not_verified");
    h.state.user = web3User(STRANGER);
    expect((await order()).body.error).toBe("wallet_not_verified");
    h.state.user = web3User(TAKER);
    for (const limited of [":u:", ":w:"]) {
      h.state.rate = (k) => !k.includes(limited);
      clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
      expect((await order()).body.error).toBe("rate_limited");
    }
    expect(upstreamHits()).toEqual([]);
    expect(paid()).toHaveLength(0);
  });

  it("past the soft budget only proven accounts get new-risk prepares, before any paid call; one alert", async () => {
    h.state.rate = (k) => k !== "upstream:perps";
    clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
    for (const [route, body] of [[orderPOST, OPEN], [depositPOST, { taker: TAKER, amount: "5" }], [registerPOST, { taker: TAKER }]] as const) {
      expect(await call(await route(req("/api/perps/x", body)))).toMatchObject({ status: 503, body: { error: "upstream_busy" } });
    }
    expect(paid()).toHaveLength(0);
    expect(warn.mock.calls.filter((c) => /upstream alert: perps passed 3000/.test(String(c[0])))).toHaveLength(1);
    h.state.landed = "swap_intents";
    expect((await order()).status).toBe(200);
  });

  it("one Phoenix 429 stops that prepare; three open the breaker for new-risk prepares until time passes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-03T12:00:00Z"));
    await phoenix429(async () => {
      expect((await order()).body.error).toBe("upstream_busy");
    });
    expect((await order()).status).toBe(200);
    clearPhoenixCaches();
    await phoenix429(async () => {
      await order();
      await order();
    });
    calls = [];
    expect(await order()).toMatchObject({ status: 503, body: { error: "upstream_busy" } });
    expect(paid()).toHaveLength(0);
    expect(warn.mock.calls.some((c) => /upstream alert: perps answered 429 3 times/.test(String(c[0])))).toBe(true);
    vi.setSystemTime(new Date("2026-10-03T12:00:02.100Z"));
    expect((await order()).status).toBe(200);
  });

  it("429s seen by read routes (markets, trader) neither count nor block prepares", async () => {
    await phoenix429(async () => {
      for (let i = 0; i < 4; i++) {
        clearPhoenixCaches();
        await marketsGET(req("/api/perps/markets"));
        await traderGET(req(`/api/perps/trader?taker=${TAKER}`));
      }
    });
    expect(warn.mock.calls.some((c) => /answered 429/.test(String(c[0])))).toBe(false);
    expect((await order()).status).toBe(200);
  });

  it("charges the sanctions budget only on a miss of the shared cache, and refuses before calling the provider when it is spent", async () => {
    sanctionsOn();
    expect((await order()).status).toBe(200);
    clearSwapCaches(); // another instance: the shared row still answers
    expect((await order()).status).toBe(200);
    expect(upstreamHits().filter((k) => k === "upstream:sanctions")).toHaveLength(1);
    mockNetwork();
    h.state.screens.clear();
    h.state.rate = (k) => k !== "upstream:sanctions";
    clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
    expect(await order()).toMatchObject({ status: 503, body: { error: "upstream_busy" } });
    expect(calls.filter((c) => c.url.includes("chainalysis"))).toHaveLength(0);
  });

  it("L2: a risk-reducing screening miss with keyless TRM counts the wallet's AND the global daily budget, never the window budget", async () => {
    vi.stubEnv("SWAP_SANCTIONS_PROVIDER", "trm");
    vi.stubEnv("SWAP_SANCTIONS_API_KEY", "");
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", (async (u: string | URL, i?: RequestInit) => (String(u).includes("api.trmlabs.com") ? jsonRes([{ address: TAKER, isSanctioned: false }], 201) : base(u, i))) as typeof fetch);
    const state = structuredClone(fixture("state"));
    net = { state };
    expect((await call(await closePOST(req("/api/perps/close", { taker: TAKER, symbol: POSITION.symbol })))).status).toBe(200);
    expect(upstreamHits()).toEqual([expect.stringMatching(/^upstream:sanctions:day:wallet:/), "upstream:sanctions:day:reserve"]);
  });

  it("L2: paid opens that spent their daily share cannot strand a close: the reserve still screens a wallet never seen clean", async () => {
    vi.stubEnv("SWAP_SANCTIONS_PROVIDER", "trm");
    vi.stubEnv("SWAP_SANCTIONS_API_KEY", "");
    const base = globalThis.fetch;
    let trmCalls = 0;
    vi.stubGlobal("fetch", (async (u: string | URL, i?: RequestInit) => (String(u).includes("api.trmlabs.com") ? (trmCalls++, jsonRes([{ address: TAKER, isSanctioned: false }], 201)) : base(u, i))) as typeof fetch);
    h.state.rate = (k) => k !== "upstream:sanctions:day"; // the paid share (60 of 90) is spent
    expect(await order()).toMatchObject({ status: 503, body: { error: "upstream_busy" } });
    expect(trmCalls).toBe(0);
    net = { state: structuredClone(fixture("state")) };
    expect((await call(await closePOST(req("/api/perps/close", { taker: TAKER, symbol: POSITION.symbol })))).status).toBe(200);
    expect(trmCalls).toBe(1);
  });

  it("L2: with the daily budget spent, a wallet screened clean within a day still closes; an unscreened one waits (provider never asked)", async () => {
    sanctionsOn();
    const provider = () => calls.filter((c) => c.url.includes("chainalysis")).length;
    h.state.rate = (k) => !k.startsWith("upstream:sanctions:day");
    clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
    // Never screened: refused before the provider is asked.
    const state = structuredClone(fixture("state"));
    net = { state };
    calls = [];
    expect(await call(await closePOST(req("/api/perps/close", { taker: TAKER, symbol: POSITION.symbol })))).toMatchObject({ status: 503, body: { error: "upstream_busy" } });
    expect(provider()).toBe(0);
    // Screened clean 3 hours ago (past the 10-minute cache, inside the day): let through, still without asking the provider.
    const key = createHash("sha256").update(`chainalysis:${TAKER}`).digest("hex"); // lib/swap/sanctions.ts screenKey
    h.state.screens.set(key, { sanctioned: false, checked_at: new Date(Date.now() - 3 * 3600_000).toISOString() });
    clearSwapCaches();
    net = { state };
    expect((await call(await closePOST(req("/api/perps/close", { taker: TAKER, symbol: POSITION.symbol })))).status).toBe(200);
    expect(provider()).toBe(0);
    // A sanctioned row is never a clean fallback.
    h.state.screens.set(key, { sanctioned: true, checked_at: new Date(Date.now() - 3 * 3600_000).toISOString() });
    clearSwapCaches();
    net = { state };
    expect((await call(await closePOST(req("/api/perps/close", { taker: TAKER, symbol: POSITION.symbol })))).body.error).toBe("upstream_busy");
  });

  it("F4: a refused perps admit never burns a sanctions unit", async () => {
    sanctionsOn();
    h.state.rate = (k) => k !== "upstream:perps";
    clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
    expect((await order()).body.error).toBe("upstream_busy");
    expect(upstreamHits()).toEqual(["upstream:perps"]);
    expect(calls.filter((c) => c.url.includes("chainalysis"))).toHaveLength(0);
  });
});

describe("F1: the close/cancel/withdraw exemption needs a perps footprint", () => {
  const upstreamHits = () => h.state.rpc.filter((r) => r.name === "rate_limit_hit" && String(r.args.p_key).startsWith("upstream:")).map((r) => String(r.args.p_key));
  const sub = (fixture("state") as { snapshot: { subaccounts: { subaccountIndex: number }[] } }).snapshot.subaccounts[1]!.subaccountIndex;
  const spyWarn = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);
  let warn: ReturnType<typeof spyWarn>;
  beforeEach(() => {
    warn = spyWarn();
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[1].orders = [{ symbol: POSITION.symbol, orders: [{ orderSequenceNumber: "7", side: "bid", priceTicks: "10", priceUsd: "0.00001", sizeRemainingLots: "3" }] }];
    mockNetwork({ state });
  });
  afterEach(() => warn.mockRestore());
  const reduceRisk = async () => [
    await call(await closePOST(req("/api/perps/close", { taker: TAKER, symbol: POSITION.symbol }))),
    await call(await cancelPOST(req("/api/perps/cancel", { taker: TAKER, symbol: POSITION.symbol, subaccountIndex: sub }))),
    await call(await withdrawPOST(req("/api/perps/withdraw", { taker: TAKER, amount: "10" }))),
  ];

  it("a wallet without a landed deposit/order intent is charged like an order, and refused when the budget is spent", async () => {
    h.state.footprint = null;
    expect((await reduceRisk()).map((x) => x.status)).toEqual([200, 200, 200]);
    expect(upstreamHits()).toEqual(["upstream:perps", "upstream:perps", "upstream:perps"]);
    h.state.rate = (k) => !k.startsWith("upstream:");
    clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
    expect((await reduceRisk()).map((x) => x.body.error)).toEqual(["upstream_busy", "upstream_busy", "upstream_busy"]);
  });

  it("the footprint must be this user's AND this taker's; a lookup error counts as none", async () => {
    h.state.rate = (k) => !k.startsWith("upstream:");
    clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
    h.state.footprint = STRANGER;
    expect((await reduceRisk()).map((x) => x.body.error)).toEqual(["upstream_busy", "upstream_busy", "upstream_busy"]);
    h.state.footprint = TAKER;
    h.state.footprintError = true;
    expect((await reduceRisk()).map((x) => x.body.error)).toEqual(["upstream_busy", "upstream_busy", "upstream_busy"]);
    h.state.footprintError = false;
    expect((await reduceRisk()).map((x) => x.status)).toEqual([200, 200, 200]);
  });

  it("only a LANDED deposit or order intent counts: pending/failed, register/withdraw, or another user's do not", async () => {
    h.state.rate = (k) => !k.startsWith("upstream:");
    clearSwapCaches(); // a new limiter state: forget what this instance remembered as refused
    const refused = async () => expect((await reduceRisk()).map((x) => x.body.error)).toEqual(["upstream_busy", "upstream_busy", "upstream_busy"]);
    for (const status of ["pending", "failed", "created", "executing"]) {
      h.state.footprintStatus = status;
      await refused();
    }
    h.state.footprintStatus = "landed";
    for (const kind of ["register", "withdraw", "close", "cancel"]) {
      h.state.footprintKind = kind;
      await refused();
    }
    h.state.footprintKind = "order";
    h.state.footprintUser = "bbbbbbbb-0000-4000-8000-000000000002"; // same taker, another user
    await refused();
    h.state.footprintUser = USER_ID;
    expect((await reduceRisk()).map((x) => x.status)).toEqual([200, 200, 200]);
  });

  it("without a footprint the breaker applies too", async () => {
    h.state.footprint = null;
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", (async (url: string | URL, init?: RequestInit) => (String(url).startsWith(API) ? jsonRes({}, 429) : base(url, init))) as typeof fetch);
    for (let i = 0; i < 3; i++) await order();
    vi.stubGlobal("fetch", base);
    expect(upstreamOpen("perps")).toBe(true);
    expect((await reduceRisk()).map((x) => x.body.error)).toEqual(["upstream_busy", "upstream_busy", "upstream_busy"]);
    h.state.footprint = TAKER;
    expect((await reduceRisk()).map((x) => x.status)).toEqual([200, 200, 200]);
  });

  it("close, cancel and withdraw bucket IPv6 by /48", async () => {
    vi.stubEnv("VERCEL", "1");
    const v6 = { "x-vercel-forwarded-for": "2001:db8:abcd:12:1::1" };
    for (const [route, path, body] of [[closePOST, "close", { taker: TAKER, symbol: POSITION.symbol }], [cancelPOST, "cancel", { taker: TAKER, symbol: POSITION.symbol, subaccountIndex: sub }], [withdrawPOST, "withdraw", { taker: TAKER, amount: "10" }]] as const) {
      await route(req(`/api/perps/${path}`, body, v6));
      expect(h.state.rpc.map((r) => String(r.args.p_key))).toContain(`perps:${path}:ip:2001:db8:abcd::/48`);
    }
  });
});

describe("a 429 inside a paid request stops it, even behind the catch-all helpers", () => {
  const busy = () => new PerpsError("upstream_busy", "busy");
  const rpc429 = () => vi.stubGlobal("fetch", (async () => jsonRes({}, 429)) as typeof fetch);

  it("simulate, inviteStatus and tokenBalanceRaw rethrow upstream_busy inside a paid scope", async () => {
    rpc429();
    for (const fn of [() => simulate("AA=="), () => inviteStatus(TAKER), () => tokenBalanceRaw(TAKER)] as (() => Promise<unknown>)[]) {
      await expect(paidScope("perps", busy, fn)).rejects.toMatchObject({ code: "upstream_busy" });
    }
    // outside a paid request (read routes) they keep their soft answers
    expect(await simulate("AA==")).toBeNull();
    expect(await inviteStatus(TAKER)).toBeNull();
  });
});


describe("cross margin (PERPS_CROSS_ENABLED): order, close, cancel", () => {
  const CROSS = { ...OPEN, marginMode: "cross" };
  const COLLATERAL = 2_982_521_147n; // the recorded cross account (fixtures/state.json)
  const created = () => h.state.rpc.filter((x) => x.name === "perps_create_intent").at(-1)?.args;
  const apiCalls = () => calls.filter((c) => c.url.startsWith(API));
  const staticKeys = (base64: string) => getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(new Uint8Array(Buffer.from(base64, "base64"))).messageBytes).staticAccounts as readonly string[];
  const withState = (edit: (s: { snapshot: { subaccounts: Record<string, unknown>[] } }) => void, extra: Parameters<typeof mockNetwork>[0] = {}) => {
    const state = structuredClone(fixture("state"));
    edit(state);
    mockNetwork({ state, ...extra });
  };
  const usd = (n: number) => BigInt(Math.round(n * 1e6));

  it("flag off (the default): a cross order is refused before anything is called; markets say crossEnabled false", async () => {
    const r = await order(CROSS);
    expect(r).toMatchObject({ status: 400, body: { error: "invalid_request" } });
    expect(apiCalls()).toHaveLength(0);
    expect(created()).toBeUndefined();
    expect((await call(await marketsGET(req("/api/perps/markets")))).body.crossEnabled).toBe(false);
    vi.stubEnv("PERPS_CROSS_ENABLED", "true");
    expect((await call(await marketsGET(req("/api/perps/markets")))).body.crossEnabled).toBe(true);
  });

  describe("flag on", () => {
    beforeEach(() => vi.stubEnv("PERPS_CROSS_ENABLED", "true"));

    it("happy path without Hawkeye: built locally (no /v1/ix call), subaccount 0, no collateral moved, local estimate, no liquidation price", async () => {
      const r = await order(CROSS);
      expect(r.status).toBe(200);
      expect(builderCalls()).toHaveLength(0);
      expect(r.body.summary).toMatchObject({ kind: "order", marginMode: "cross", marginSource: "local", liquidationPrice: null, reduceOnly: false, builderFeeBps: 5 });
      expect(r.body.summary.collateralRaw).toBeUndefined();
      expect(r.body.summary.marginUsedUsd).toBeCloseTo(2.3904, 6); // 0.1 SOL x 119.52 / 5x (PERPS_MAX_LEVERAGE=5 here, under Phoenix's 25x tier)
      expect(r.body.summary.freeCollateralUsd).toBeCloseTo(2982.521147, 6);
      expect(r.body.warnings.join(" ")).toMatch(/shares your whole Phoenix balance/);
      expect(created()).toMatchObject({ p_kind: "order", p_symbol: "SOL", p_collateral: null, p_margin_mode: "cross", p_opening: true, p_fee_bps: 5 });
      const keys = staticKeys(r.body.transaction);
      expect(keys).toContain(FLIGHT_PROGRAM);
      expect(keys).toContain(await traderAccount(TAKER, 0, 0));
      expect(keys).not.toContain(await traderAccount(TAKER, 0, 5));
      expect(keys).not.toContain(HAWKEYE_PROGRAM); // Hawkeye only ever runs in simulations
    });

    it("isolated orders now say so and are stored as isolated opening orders", async () => {
      const r = await order(OPEN);
      expect(r.body.summary.marginMode).toBe("isolated");
      // Isolated intents send neither new key: the old function (before 20261117100001) still matches them.
      expect(created()).not.toHaveProperty("p_margin_mode");
      expect(created()).not.toHaveProperty("p_opening");
      await order({ ...OPEN, symbol: "SOL", side: "short", reduceOnly: true });
    });

    it("with Hawkeye: its free collateral and Phoenix's liquidation estimate (simulation only, pinned program id)", async () => {
      mockNetwork({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_000) }), after: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(1_997) }), liq: hawkeyeLiquidationData({ assetId: 0, priceTicks: 9_000n }) } });
      const r = await order(CROSS);
      expect(r.status).toBe(200);
      expect(r.body.summary).toMatchObject({ marginSource: "hawkeye", freeCollateralUsd: 2_000, liquidationPrice: 90 });
    });

    it("Hawkeye answers that are not trustworthy fall back to the local estimate (and show no liquidation price)", async () => {
      for (const hawkeye of [
        { margin: hawkeyeMarginData({ collateral: COLLATERAL + usd(500), free: usd(2_000) }), liq: hawkeyeLiquidationData({ assetId: 0, priceTicks: 9_000n }) }, // disagrees with the API
        { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_000) }), programId: STRANGER }, // set by another program
        { margin: Buffer.alloc(112) }, // wrong magic
      ]) {
        mockNetwork({ hawkeye });
        const r = await order(CROSS);
        expect(r.status).toBe(200);
        expect(r.body.summary).toMatchObject({ marginSource: "local", liquidationPrice: null });
      }
    });

    it("refuses when the free collateral cannot carry the margin, fees and worst fill, or the leverage picked", async () => {
      mockNetwork({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(0.5) }) } });
      const tight = await order(CROSS);
      expect(tight).toMatchObject({ status: 422, body: { error: "insufficient_funds" } });
      expect(tight.body.message).toMatch(/needs about \$2\.52/); // margin at 5x 2.39 + fees 0.01 + worst fill 0.12
      mockNetwork({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(3) }) } });
      const lev = await order({ ...CROSS, leverage: 2 }); // 12.07 / 2x + fees = 6.05 > 3
      expect(lev).toMatchObject({ status: 422, body: { error: "insufficient_funds" } });
      expect(lev.body.message).toMatch(/for 2x/);
      mockNetwork({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(3) }) } });
      expect((await order(CROSS)).status).toBe(200);
      expect(builderCalls()).toHaveLength(0);
    });

    it("refuses when Phoenix's post-trade view says the account would not stay safe", async () => {
      mockNetwork({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_000) }), after: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(5), tier: "at_risk" }) } });
      expect(await order(CROSS)).toMatchObject({ status: 422, body: { error: "insufficient_funds" } });
      mockNetwork({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_000) }), after: hawkeyeMarginData({ collateral: COLLATERAL, free: -1n }) } });
      expect(await order(CROSS)).toMatchObject({ status: 422, body: { error: "insufficient_funds" } });
      expect(created()).toBeUndefined();
    });

    it("local estimate: a losing cross position elsewhere eats the free collateral; an unreadable account fails closed", async () => {
      // $3 in the cross account and 1 ETH long (the non-SOL mark stub is 0.0174). The order needs ~$2.42 at 5x.
      const eth = (entry: string) =>
        withState((s) => {
          s.snapshot.subaccounts[0]!.collateral = "3000000";
          s.snapshot.subaccounts[0]!.positions = [{ symbol: "ETH", basePositionLots: "1000", entryPriceUsd: entry, unsettledFundingQuoteLots: "0" }];
        });
      eth("0.0174"); // flat PnL: about $3 free
      expect((await order(CROSS)).status).toBe(200);
      eth("2"); // -1.98 uPnL: about $1.02 free
      const r = await order(CROSS);
      expect(r).toMatchObject({ status: 422, body: { error: "insufficient_funds" } });
      expect(r.body.message).toMatch(/about \$1\.0[12] is free/);
      h.state.rpc = [];
      withState((s) => {
        s.snapshot.subaccounts[0]!.positions = [{ symbol: "SOL", basePositionLots: "10" }]; // no entry price
      });
      expect(await order(CROSS)).toMatchObject({ status: 502, body: { error: "upstream_error" } });
      expect(created()).toBeUndefined();
    });

    it("one margin mode per market, both directions (margin_mode_conflict)", async () => {
      withState((s) => {
        s.snapshot.subaccounts[1]!.positions = [{ symbol: "SOL", basePositionLots: "10", entryPriceUsd: "119", unsettledFundingQuoteLots: "0" }];
      });
      expect(await order(CROSS)).toMatchObject({ status: 422, body: { error: "margin_mode_conflict" } });
      withState((s) => {
        s.snapshot.subaccounts[1]!.orders = [{ symbol: "SOL", orders: [{ orderSequenceNumber: "1", side: "bid", priceTicks: "11000", priceUsd: "110", sizeRemainingLots: "5" }] }];
      });
      expect(await order(CROSS)).toMatchObject({ status: 422, body: { error: "margin_mode_conflict" } });
      withState((s) => {
        s.snapshot.subaccounts[0]!.positions = [{ symbol: "SOL", basePositionLots: "10", entryPriceUsd: "119", unsettledFundingQuoteLots: "0" }];
      });
      const iso = await order(OPEN);
      expect(iso).toMatchObject({ status: 422, body: { error: "margin_mode_conflict" } });
      expect(iso.body.message).toMatch(/trade it with cross margin/);
      expect(builderCalls()).toHaveLength(0);
      expect(created()).toBeUndefined();
    });

    it("PERPS_MAX_LEVERAGE bounds the account: repeated orders cannot converge toward Phoenix's 25x tier", async () => {
      // $10 in the cross account, cap 5x. Each step already holds k x 0.1 SOL long (opened by the previous steps) and asks for 0.1 SOL more.
      // A per-order bound (notional / 5 + fees <= free, legs margined at Phoenix's 25x) let every step through, about 0.48 margin each, until the
      // account held ~25x. Margined at min(tier, cap) and checked at account level, the series stops once the account would pass 5x.
      const step = async (k: number) => {
        withState((s) => {
          s.snapshot.subaccounts[0]!.collateral = "10000000";
          s.snapshot.subaccounts[0]!.positions = k === 0 ? [] : [{ symbol: "SOL", basePositionLots: String(10 * k), entryPriceUsd: "119.52", unsettledFundingQuoteLots: "0" }];
        });
        return order(CROSS);
      };
      for (const k of [0, 1, 2, 3]) expect((await step(k)).status).toBe(200); // after: 0.4 SOL = $47.8 on ~$9.9, 4.86x
      const refused = await step(4); // after: 0.5 SOL = $59.8 on ~$9.9, ~6x
      expect(refused.status).toBe(422);
      expect(["insufficient_funds", "leverage_too_high"]).toContain(refused.body.error);
      for (const k of [4, 5, 6, 7, 8]) expect((await step(k)).status).toBe(422);
    });

    it("the account-level bound counts resting orders on both sides even where margin takes only the worse side", async () => {
      // $12, no position, 0.3 SOL resting on each side: margin reserves one side (7.17 at 5x), the account carries $71.7 of orders.
      withState((s) => {
        s.snapshot.subaccounts[0]!.collateral = "12000000";
        s.snapshot.subaccounts[0]!.orders = [{ symbol: "SOL", orders: [{ orderSequenceNumber: "1", side: "bid", priceTicks: "11000", priceUsd: "110", sizeRemainingLots: "30" }, { orderSequenceNumber: "2", side: "ask", priceTicks: "13000", priceUsd: "130", sizeRemainingLots: "30" }] }];
      });
      const r = await order(CROSS); // ($71.7 + $12.07) / ~$11.9 = ~7x > 5x
      expect(r).toMatchObject({ status: 422, body: { error: "leverage_too_high" } });
      expect(r.body.message).toMatch(/capped at 5x your Phoenix balance/);
      vi.stubEnv("PERPS_MAX_LEVERAGE", "none"); // no operator cap: Phoenix's tiers alone decide
      expect((await order(CROSS)).status).toBe(200);
    });

    it("an isolated order next to cross RESTING orders (no cross position) is a margin-mode conflict too", async () => {
      withState((s) => {
        s.snapshot.subaccounts[0]!.orders = [{ symbol: "SOL", orders: [{ orderSequenceNumber: "1", side: "bid", priceTicks: "11000", priceUsd: "110", sizeRemainingLots: "5" }] }];
      });
      const r = await order(OPEN);
      expect(r).toMatchObject({ status: 422, body: { error: "margin_mode_conflict" } });
      expect(r.body.message).toMatch(/open orders/);
      expect(builderCalls()).toHaveLength(0);
      vi.stubEnv("PERPS_CROSS_ENABLED", "false");
      expect(await order(OPEN)).toMatchObject({ status: 422, body: { error: "margin_mode_conflict" } });
    });

    it("an isolated-only market never takes a cross order", async () => {
      mockNetwork({ markets: MARKETS.map((m) => (m.symbol === "SOL" ? { ...m, isolatedOnly: true } : m)) });
      expect(await order(CROSS)).toMatchObject({ status: 400, body: { error: "invalid_request" } });
    });

    it("a cross reduce-only order needs no admission and is not an opening order", async () => {
      withState((s) => {
        s.snapshot.subaccounts[0]!.positions = [{ symbol: "SOL", basePositionLots: "10", entryPriceUsd: "119", unsettledFundingQuoteLots: "0" }];
      });
      const r = await order({ ...CROSS, side: "short", reduceOnly: true });
      expect(r.status).toBe(200);
      expect(r.body.summary.marginSource).toBeUndefined();
      expect(created()).toMatchObject({ p_margin_mode: "cross", p_opening: false, p_collateral: null });
    });

    it("closes a cross position with a locally built reduce-only order on subaccount 0", async () => {
      withState((s) => {
        s.snapshot.subaccounts[0]!.positions = [{ symbol: "SOL", basePositionLots: "-7", entryPriceUsd: "119", unsettledFundingQuoteLots: "0" }];
      });
      const r = await call(await closePOST(req("/api/perps/close", { taker: TAKER, symbol: "SOL" })));
      expect(r.status).toBe(200);
      expect(r.body.summary).toMatchObject({ kind: "close", side: "long", baseLots: "7", reduceOnly: true, marginMode: "cross" });
      expect(builderCalls()).toHaveLength(0);
      expect(created()).toMatchObject({ p_kind: "close", p_margin_mode: "cross" });
      expect(created()).not.toHaveProperty("p_opening");
      expect(staticKeys(r.body.transaction)).toContain(await traderAccount(TAKER, 0, 0));
    });

    describe("with the terms gate (TERMS_GATE_ENABLED)", () => {
      const upstreamHits = () => h.state.rpc.filter((r) => r.name === "rate_limit_hit" && String(r.args.p_key).startsWith("upstream:")).map((r) => String(r.args.p_key));
      const paid = () => calls.filter((c) => c.url.startsWith(API) || c.url === RPC || c.url.includes("chainalysis"));
      const withCrossPosition = () =>
        withState((s) => {
          s.snapshot.subaccounts[0]!.positions = [{ symbol: "SOL", basePositionLots: "-7", entryPriceUsd: "119", unsettledFundingQuoteLots: "0" }];
          s.snapshot.subaccounts[0]!.orders = [{ symbol: "SOL", orders: [{ orderSequenceNumber: "1", side: "bid", priceTicks: "11000", priceUsd: "110", sizeRemainingLots: "5" }] }];
        });
      beforeEach(() => {
        vi.stubEnv("TERMS_GATE_ENABLED", "true");
        vi.stubEnv("SWAP_SANCTIONS_PROVIDER", "chainalysis");
        vi.stubEnv("SWAP_SANCTIONS_API_KEY", "ck");
      });

      it("a cross open order without accepted terms (or a failed lookup) is refused before any paid call, budget unit, screening or cross read", async () => {
        for (const [terms, status, code] of [[false, 403, "terms_required"], ["error", 502, "upstream_error"]] as const) {
          h.state.terms = terms;
          h.state.rpc = [];
          mockNetwork({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_400) }) } });
          const r = await order(CROSS);
          expect(r).toMatchObject({ status, body: { error: code } });
          expect(paid()).toEqual([]);
          expect(upstreamHits()).toEqual([]);
          expect(created()).toBeUndefined();
        }
        // Accepted: the same request goes through, and only then does it reach the paid upstream, the screen and the cross read.
        h.state.terms = true;
        h.state.rpc = [];
        mockNetwork();
        expect((await order(CROSS)).status).toBe(200);
        expect(upstreamHits()).toEqual(["upstream:perps", "upstream:sanctions"]);
        expect(created()).toMatchObject({ p_margin_mode: "cross", p_opening: true });
      });

      it("the terms come before the risk notice for cross as for isolated", async () => {
        h.state.terms = false;
        h.state.ack = false;
        expect((await order(CROSS)).body.error).toBe("terms_required");
        h.state.terms = true;
        expect((await order(CROSS)).body.error).toBe("ack_required");
      });

      it("cross close, cancel and reduce-only orders are never terms-gated, not even by a failed lookup", async () => {
        for (const terms of [false, "error"] as const) {
          h.state.terms = terms;
          h.state.rpc = [];
          withCrossPosition();
          expect((await call(await closePOST(req("/api/perps/close", { taker: TAKER, symbol: "SOL" })))).status).toBe(200);
          withCrossPosition();
          expect((await call(await cancelPOST(req("/api/perps/cancel", { taker: TAKER, symbol: "SOL", subaccountIndex: 0 })))).status).toBe(200);
          withCrossPosition();
          const r = await order({ ...CROSS, side: "long", size: 0.05, reduceOnly: true }); // buys back part of the 7-lot short
          expect(r.status).toBe(200);
          expect(h.state.rpc.filter((x) => x.name === "legal_accepted")).toHaveLength(0);
        }
      });
    });

    it("cancels resting orders in the cross account (subaccount 0)", async () => {
      withState((s) => {
        s.snapshot.subaccounts[0]!.orders = [{ symbol: "SOL", orders: [{ orderSequenceNumber: "1", side: "bid", priceTicks: "11000", priceUsd: "110", sizeRemainingLots: "5" }] }];
      });
      const r = await call(await cancelPOST(req("/api/perps/cancel", { taker: TAKER, symbol: "SOL", subaccountIndex: 0 })));
      expect(r.status).toBe(200);
      expect(created()).toMatchObject({ p_kind: "cancel", p_margin_mode: "cross" });
    });
  });

  it("flag off: cross positions are still refused for close and cancel here (closable on phoenix.trade)", async () => {
    withState((s) => {
      s.snapshot.subaccounts[0]!.positions = [{ symbol: "SOL", basePositionLots: "10", entryPriceUsd: "119", unsettledFundingQuoteLots: "0" }];
      s.snapshot.subaccounts[0]!.orders = [{ symbol: "SOL", orders: [{ orderSequenceNumber: "1", side: "bid", priceTicks: "11000", priceUsd: "110", sizeRemainingLots: "5" }] }];
    });
    expect((await call(await closePOST(req("/api/perps/close", { taker: TAKER, symbol: "SOL" })))).body.error).toBe("invalid_request");
    expect((await call(await cancelPOST(req("/api/perps/cancel", { taker: TAKER, symbol: "SOL", subaccountIndex: 0 })))).body.error).toBe("invalid_request");
    const iso = await order(OPEN);
    expect(iso).toMatchObject({ status: 422, body: { error: "margin_mode_conflict" } });
    expect(iso.body.message).toMatch(/close or cancel them there first/);
  });
});

describe("cross margin: trader view and the Hawkeye-aware withdraw guard", () => {
  const COLLATERAL = 2_982_521_147n;
  const usd = (n: number) => BigInt(Math.round(n * 1e6));
  const trader = async () => call(await traderGET(req(`/api/perps/trader?taker=${TAKER}`)));
  const crossLong = (extra: Parameters<typeof mockNetwork>[0] = {}) => {
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[0].positions = [{ symbol: "SOL", basePositionLots: "10000", entryPriceUsd: "119.52", unsettledFundingQuoteLots: "0" }]; // 100 SOL, margin 478.08
    mockNetwork({ state, ...extra });
  };
  const simulations = () => calls.filter((c) => (c.body as { method?: string } | undefined)?.method === "simulateTransaction");

  it("flag off: no margin block and no extra simulation", async () => {
    crossLong();
    const r = await trader();
    expect(r.status).toBe(200);
    expect(r.body.margin).toBeUndefined();
    expect(simulations()).toHaveLength(0);
  });

  describe("flag on", () => {
    beforeEach(() => vi.stubEnv("PERPS_CROSS_ENABLED", "true"));

    it("a flat cross account: margin null, no simulation", async () => {
      const r = await trader();
      expect(r.body.margin).toBeNull();
      expect(simulations()).toHaveLength(0);
    });

    it("without Hawkeye: the local estimate, no risk tier, no liquidation price", async () => {
      vi.stubEnv("PERPS_MAX_LEVERAGE", "none"); // Phoenix's 25x tier alone
      crossLong();
      const r = await trader();
      expect(r.body.margin).toMatchObject({ source: "local", riskTier: null });
      expect(r.body.margin.initialMarginUsd).toBeCloseTo(478.08, 6);
      expect(r.body.margin.freeCollateralUsd).toBeCloseTo(2982.521147 - 478.08, 6);
      expect(r.body.positions.find((p: { subaccountIndex: number }) => p.subaccountIndex === 0).liquidationPrice).toBeNull();
    });

    it("local path with the operator leverage cap: the view applies the same cap as the withdraw guard, so it never shows more than a withdrawal may take", async () => {
      // PERPS_MAX_LEVERAGE=5 (the suite default): 100 SOL at 119.52 needs 2,390.40 of margin, not the 478.08 of Phoenix's 25x tier.
      crossLong();
      const r = await trader();
      expect(r.body.margin).toMatchObject({ source: "local" });
      expect(r.body.margin.initialMarginUsd).toBeCloseTo(2390.4, 6);
      const shown = r.body.margin.withdrawableCollateralUsd as number;
      expect(shown).toBeCloseTo(2982.521147 - 2390.4, 6);
      const wd = (amount: string) => withdrawPOST(req("/api/perps/withdraw", { taker: TAKER, amount })).then(call);
      crossLong();
      expect((await wd((shown - 0.01).toFixed(2))).status).toBe(200);
      crossLong();
      const over = await wd((shown + 1).toFixed(2));
      expect(over.body.error).toBe("insufficient_funds");
    });

    it("with Hawkeye: Phoenix's numbers, risk tier and a liquidation estimate per cross position", async () => {
      vi.stubEnv("PERPS_MAX_LEVERAGE", "none"); // Phoenix's figures as they are (the capped withdrawable is asserted in "the cross margin view and the withdraw guard agree")
      crossLong({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_400), effective: usd(2_900), initial: usd(500), maintenance: usd(250), tier: "safe" }), liq: hawkeyeLiquidationData({ assetId: 0, priceTicks: 9_525n }) } });
      const r = await trader();
      expect(r.body.margin).toEqual({ source: "hawkeye", effectiveCollateralUsd: 2_900, initialMarginUsd: 500, maintenanceMarginUsd: 250, freeCollateralUsd: 2_400, withdrawableCollateralUsd: 2_400, riskTier: "safe" });
      expect(r.body.positions.find((p: { subaccountIndex: number }) => p.subaccountIndex === 0).liquidationPrice).toBe(95.25);
      expect(r.body.positions.find((p: { subaccountIndex: number }) => p.subaccountIndex === 5).liquidationPrice).toBeUndefined();
    });

    it("withdrawableCollateralUsd is the withdraw guard's own figure: Hawkeye's withdrawable (not free), the local free collateral without Hawkeye", async () => {
      vi.stubEnv("PERPS_MAX_LEVERAGE", "none");
      crossLong({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_400), withdrawable: usd(1_900) }) } });
      const hk = await trader();
      expect(hk.body.margin).toMatchObject({ source: "hawkeye", freeCollateralUsd: 2_400, withdrawableCollateralUsd: 1_900 });
      clearSwapCaches();
      crossLong();
      const local = await trader();
      expect(local.body.margin.withdrawableCollateralUsd).toBeCloseTo(local.body.margin.freeCollateralUsd, 6);
    });

    it("caches a successful margin read per wallet for a few seconds (polling does not repeat the simulations)", async () => {
      crossLong({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_400) }), liq: hawkeyeLiquidationData({ assetId: 0, priceTicks: 9_525n }) } });
      const first = await trader();
      const n = simulations().length;
      expect(n).toBeGreaterThan(0);
      const second = await trader();
      expect(simulations()).toHaveLength(n);
      expect(second.body.margin).toEqual(first.body.margin);
      expect(second.body.positions.find((p: { subaccountIndex: number }) => p.subaccountIndex === 0).liquidationPrice).toBe(95.25);
    });

    it("counts against the paid-upstream budget; a refused budget or a busy upstream gives margin null, never a failed GET /trader", async () => {
      crossLong({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_400) }) } });
      h.state.rate = (k) => !k.startsWith("upstream:");
      clearSwapCaches();
      const refused = await trader();
      expect(refused.status).toBe(200);
      expect(refused.body.margin).toBeNull();
      expect(refused.body.positions.find((p: { subaccountIndex: number }) => p.subaccountIndex === 0).liquidationPrice).toBeNull();
      expect(simulations()).toHaveLength(0);
      // Budget available, but Phoenix answers 429 inside the read (mark prices for the local estimate): still a 200 without margin.
      h.state.rate = () => true;
      clearSwapCaches();
      crossLong();
      const base = globalThis.fetch;
      vi.stubGlobal("fetch", (async (url: string | URL, init?: RequestInit) => (String(url).includes("/mark-price") ? jsonRes({ error: "slow down" }, 429) : base(url, init))) as typeof fetch);
      const busyRead = await trader();
      expect(busyRead.status).toBe(200);
      expect(busyRead.body.margin).toBeNull();
      expect(busyRead.body.registered).toBe(true);
    });

    it("a liquidation answer for another asset, or 'no price in bounds', shows no price", async () => {
      crossLong({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_400) }), liq: hawkeyeLiquidationData({ assetId: 1, priceTicks: 9_525n }) } });
      expect((await trader()).body.positions.find((p: { subaccountIndex: number }) => p.subaccountIndex === 0).liquidationPrice).toBeNull();
    });
  });

  it("withdraw: Hawkeye's withdrawable figure when it agrees with the API (applies with the flag off too)", async () => {
    vi.stubEnv("PERPS_MAX_LEVERAGE", "none"); // the local fallback below at Phoenix's 25x tier
    const wd = (amount: string) => withdrawPOST(req("/api/perps/withdraw", { taker: TAKER, amount })).then(call);
    crossLong({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_400), withdrawable: usd(100) }) } });
    expect((await wd("150")).body.error).toBe("insufficient_funds");
    expect((await wd("100")).status).toBe(200);
    // Disagreeing with the API's collateral: ignored, the local estimate (2,504.44 free) decides.
    crossLong({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL / 2n, free: usd(2_400), withdrawable: usd(100) }) } });
    expect((await wd("2500")).status).toBe(200);
    expect((await wd("2600")).body.error).toBe("insufficient_funds");
  });

  it("withdraw with an operator cap: Hawkeye's figure (Phoenix's tier) is held to the capped local figure; without a cap it stands", async () => {
    const wd = (amount: string) => withdrawPOST(req("/api/perps/withdraw", { taker: TAKER, amount })).then(call);
    const hawk = { hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_400), withdrawable: usd(2_500) }) } };
    // Cap 5x: long 100 SOL (11,952 notional) keeps 2,390.40 as margin, so about 592.12 of the 2,982.52 can leave, not Hawkeye's 2,500.
    vi.stubEnv("PERPS_MAX_LEVERAGE", "5");
    crossLong(hawk);
    const refused = await wd("593.50");
    expect(refused).toMatchObject({ status: 422, body: { error: "insufficient_funds" } });
    expect(refused.body.message).toMatch(/592\.1/);
    crossLong(hawk);
    expect((await wd("592")).status).toBe(200);
    // No cap: Phoenix's figure, unchanged.
    vi.stubEnv("PERPS_MAX_LEVERAGE", "none");
    crossLong(hawk);
    expect((await wd("2500")).status).toBe(200);
    crossLong(hawk);
    expect((await wd("2501")).body.error).toBe("insufficient_funds");
  });

  it("withdraw with an operator cap and no local estimate (no entry price): the capped figure comes from Hawkeye's and the API's numbers", async () => {
    const wd = (amount: string) => withdrawPOST(req("/api/perps/withdraw", { taker: TAKER, amount })).then(call);
    vi.stubEnv("PERPS_MAX_LEVERAGE", "5");
    const net = () => {
      const state = structuredClone(fixture("state"));
      state.snapshot.subaccounts[0].positions = [{ symbol: "SOL", basePositionLots: "10000" }]; // the local estimate is unavailable
      mockNetwork({ state, hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_400), effective: COLLATERAL, withdrawable: usd(2_500) }) } });
    };
    // 100 SOL at the 119.52 mark over 5x keeps 2,390.40: 2,982.52 - 2,390.40 = 592.12 can leave, not Hawkeye's 2,500.
    net();
    const refused = await wd("593.50");
    expect(refused).toMatchObject({ status: 422, body: { error: "insufficient_funds" } });
    expect(refused.body.message).toMatch(/592\.1/);
    net();
    expect((await wd("592")).status).toBe(200);
    // Without a cap Hawkeye's figure stands.
    vi.stubEnv("PERPS_MAX_LEVERAGE", "none");
    net();
    expect((await wd("2500")).status).toBe(200);
  });

  it("withdraw with an operator cap and neither source able to produce a capped figure: a retryable 'cannot check' refusal naming phoenix.trade, never 'margin in use'", async () => {
    const wd = (amount: string) => withdrawPOST(req("/api/perps/withdraw", { taker: TAKER, amount })).then(call);
    vi.stubEnv("PERPS_MAX_LEVERAGE", "5");
    const state = structuredClone(fixture("state"));
    // A market Phoenix no longer lists: no local estimate and no mark or lot size for the Hawkeye-derived one; Hawkeye still agrees.
    state.snapshot.subaccounts[0].positions = [{ symbol: "NOPE", basePositionLots: "1" }];
    mockNetwork({ state, hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_400), withdrawable: usd(2_500) }) } });
    const r = await wd("1");
    expect(r).toMatchObject({ status: 502, body: { error: "upstream_error" } });
    expect(r.body.message).toBe("Your cross margin can't be checked right now, so withdrawals are paused for a moment. Try again shortly, or withdraw directly on phoenix.trade.");
    expect(r.body.message).not.toMatch(/margin in use/);
    expect(h.state.rpc.filter((x) => x.name === "perps_create_intent")).toHaveLength(0);
    // Without a cap Hawkeye's figure stands, so the same account can withdraw.
    vi.stubEnv("PERPS_MAX_LEVERAGE", "none");
    mockNetwork({ state, hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_400), withdrawable: usd(2_500) }) } });
    expect((await wd("1")).status).toBe(200);
  });
});

describe("the trader view's margin reads have their own upstream budget and breaker ('perps-view')", () => {
  const COLLATERAL = 2_982_521_147n;
  const trader = async () => call(await traderGET(req(`/api/perps/trader?taker=${TAKER}`)));
  const crossLong = (extra: Parameters<typeof mockNetwork>[0] = {}, keep = false) => {
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[0].positions = [{ symbol: "SOL", basePositionLots: "10000", entryPriceUsd: "119.52", unsettledFundingQuoteLots: "0" }];
    mockNetwork({ state, ...extra }, keep);
  };
  const budgetKeys = () => h.state.rpc.filter((r) => r.name === "rate_limit_hit").map((r) => String(r.args.p_key)).filter((k) => k.startsWith("upstream:"));
  beforeEach(() => vi.stubEnv("PERPS_CROSS_ENABLED", "true"));

  it("a view read is counted on upstream:perps-view only; the prepares' upstream:perps budget does not move", async () => {
    crossLong({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: BigInt(2_400e6) }) } });
    expect((await trader()).body.margin).toMatchObject({ source: "hawkeye" });
    expect(budgetKeys()).toContain("upstream:perps-view");
    expect(budgetKeys().filter((k) => k === "upstream:perps" || k.startsWith("upstream:perps:"))).toEqual([]);
  });

  it("a spent view budget hides the margin block but never refuses an order prepare", async () => {
    crossLong({ hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: BigInt(2_400e6) }) } });
    h.state.rate = (k) => !k.startsWith("upstream:perps-view");
    clearSwapCaches();
    expect((await trader()).body.margin).toBeNull();
    mockNetwork();
    expect((await order(OPEN)).status).toBe(200);
  });

  it("429s inside view reads open the perps-view breaker only: order prepares keep their own breaker closed", async () => {
    for (let i = 0; i < 3; i++) {
      crossLong({}, true);
      const inner = globalThis.fetch;
      vi.stubGlobal("fetch", (async (url: string | URL, init?: RequestInit) => (String(url).includes("/mark-price") ? jsonRes({ error: "slow down" }, 429) : inner(url, init))) as typeof fetch);
      const r = await trader();
      expect(r.status).toBe(200);
      expect(r.body.margin).toBeNull();
    }
    expect(upstreamOpen("perps-view")).toBe(true);
    expect(upstreamOpen("perps")).toBe(false);
    // The breaker lives in memory (clearSwapCaches would reset it): rebuild only the network, then prepare an isolated order.
    mockNetwork({}, true);
    expect((await order(OPEN)).status).toBe(200);
    expect(upstreamOpen("perps-view")).toBe(true);
  });
});

describe("the cross margin view and the withdraw guard agree (Hawkeye answering)", () => {
  const COLLATERAL = 2_982_521_147n;
  const usd = (n: number) => BigInt(Math.round(n * 1e6));
  const trader = async () => call(await traderGET(req(`/api/perps/trader?taker=${TAKER}`)));
  const wd = (amount: string) => withdrawPOST(req("/api/perps/withdraw", { taker: TAKER, amount })).then(call);
  const hawk = () => ({ margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_400), withdrawable: usd(2_500) }) });
  const crossLong = () => {
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[0].positions = [{ symbol: "SOL", basePositionLots: "10000", entryPriceUsd: "119.52", unsettledFundingQuoteLots: "0" }];
    mockNetwork({ state, hawkeye: hawk() });
  };
  let clock = Date.now();
  beforeEach(() => {
    vi.stubEnv("PERPS_CROSS_ENABLED", "true");
    clock += 60_000; // past the view's short margin cache
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(clock);
  });
  afterEach(() => vi.useRealTimers());

  it("with a cap the view shows the capped figure, the guard allows just under it and refuses $1 over it", async () => {
    vi.stubEnv("PERPS_MAX_LEVERAGE", "5");
    crossLong();
    const shown = (await trader()).body.margin.withdrawableCollateralUsd as number;
    expect(shown).toBeGreaterThan(592);
    expect(shown).toBeLessThan(593);
    crossLong();
    expect((await wd((Math.floor(shown * 100) / 100 - 0.01).toFixed(2))).status).toBe(200);
    crossLong();
    expect((await wd((shown + 1).toFixed(2))).body.error).toBe("insufficient_funds");
  });

  it("without a cap the view and the guard both use Phoenix's figure", async () => {
    vi.stubEnv("PERPS_MAX_LEVERAGE", "none");
    crossLong();
    expect((await trader()).body.margin.withdrawableCollateralUsd).toBeCloseTo(2_500, 2);
    crossLong();
    expect((await wd("2500")).status).toBe(200);
    crossLong();
    expect((await wd("2501")).body.error).toBe("insufficient_funds");
  });

  it("with a cap and no capped figure from either source, the view sends withdrawableCollateralUsd: null (unknown), not 0", async () => {
    vi.stubEnv("PERPS_MAX_LEVERAGE", "5");
    const state = structuredClone(fixture("state"));
    state.snapshot.subaccounts[0].positions = [{ symbol: "NOPE", basePositionLots: "1" }]; // an unlisted market: nothing to derive a cap from
    mockNetwork({ state, hawkeye: hawk() });
    const margin = (await trader()).body.margin;
    expect(margin).toMatchObject({ source: "hawkeye", withdrawableCollateralUsd: null });
    expect(margin.freeCollateralUsd).toBe(2_400);
  });

  it("with a cap and no local estimate, the view shows the Hawkeye-derived capped figure, which the guard then enforces", async () => {
    vi.stubEnv("PERPS_MAX_LEVERAGE", "5");
    const net = () => {
      const state = structuredClone(fixture("state"));
      state.snapshot.subaccounts[0].positions = [{ symbol: "SOL", basePositionLots: "10000" }]; // no entry price: no local estimate
      mockNetwork({ state, hawkeye: { margin: hawkeyeMarginData({ collateral: COLLATERAL, free: usd(2_400), effective: COLLATERAL, withdrawable: usd(2_500) }) } });
    };
    net();
    const shown = (await trader()).body.margin.withdrawableCollateralUsd as number;
    expect(shown).toBeCloseTo(592.12, 1);
    net();
    expect((await wd((shown - 0.01).toFixed(2))).status).toBe(200);
    net();
    expect((await wd((shown + 1).toFixed(2))).body.error).toBe("insufficient_funds");
  });

  it("the client's crossInUse agrees with the server's on the same account (reduce-only and isolated orders do not count)", async () => {
    const { crossInUse: serverInUse } = await import("../crossAccount");
    const { crossInUse: clientInUse } = await import("../marginMode");
    const position = { symbol: "SOL", basePositionLots: "10000", entryPriceUsd: "119.52", unsettledFundingQuoteLots: "0" };
    const order = (reduceOnly?: boolean) => ({ symbol: "SOL", orders: [{ orderSequenceNumber: "1", side: "bid", priceTicks: "11000", priceUsd: "110", sizeRemainingLots: "5", ...(reduceOnly === undefined ? {} : { reduceOnly }) }] });
    const cases: Array<[string, unknown[], unknown[], unknown[]]> = [
      ["empty", [], [], []],
      ["a position", [position], [], []],
      ["an order", [], [order()], []],
      ["a reduce-only order", [], [order(true)], []],
      ["a non-reduce-only order", [], [order(false)], []],
      ["an isolated order only", [], [], [order()]],
    ];
    for (const [name, positions, orders, isolatedOrders] of cases) {
      clock += 60_000;
      vi.setSystemTime(clock);
      const state = structuredClone(fixture("state"));
      state.snapshot.subaccounts[0].positions = positions;
      state.snapshot.subaccounts[0].orders = orders;
      state.snapshot.subaccounts[1].orders = isolatedOrders;
      state.snapshot.subaccounts[1].positions = [];
      mockNetwork({ state, hawkeye: hawk() });
      const body = (await trader()).body;
      expect([name, clientInUse({ positions: body.positions, orders: body.orders })]).toEqual([name, serverInUse(state.snapshot)]);
    }
  });
});
