"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { track } from "@/lib/analytics";
import type { ExecuteResponse, PrepareResponse } from "@/lib/perps/types";
import { base64ToBytes, bytesToBase64 } from "@/components/swap/api";
import { buildSigner } from "@/components/swap/signer";
import { execute, fetchStatus, prepare, type PrepareKind } from "./api";
import { perpsErrorText, perpsFriendlyError } from "./errors";

/** The per-kind outcome events of a settled transaction: a close, a withdraw and a cancel each have their own (perps_landed / perps_failed fire for all). */
function settledEvents(kind: PrepareKind | null, result: "landed" | "failed"): void {
  if (kind === "close") track("perps_position_closed", { result });
  else if (kind === "withdraw") track("perps_withdraw", { result });
  else if (kind === "cancel") track("perps_cancel", { result });
}

const POLL_MS = 1500;
const POLL_FOR_MS = 90_000;

export type Phase = "idle" | "preparing" | "signing" | "submitting";
export type FlowResult = { status: "pending" | "landed" | "failed"; signature?: string; message?: string | null };
export type Signer = { walletName: string; address: string } | null;

export type TxFlow = {
  /** The inspected transaction under review (null when no review is open). */
  prepared: PrepareResponse | null;
  kind: PrepareKind | null;
  phase: Phase;
  /** Error from preparing or signing, shown in the form or the review dialog. */
  error: string | null;
  result: FlowResult | null;
  now: number;
  /** Prepare and open the review. Resolves true when there is a transaction to review. */
  start: (kind: PrepareKind, body: Record<string, unknown>) => Promise<boolean>;
  sign: () => Promise<void>;
  /** Close the review (or clear a finished result). */
  dismiss: () => void;
};

const sleep = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

/**
 * One real transaction at a time: prepare (the server builds and inspects it) -> review -> the wallet signs -> the server
 * forwards -> poll until it lands or fails. Only wallets that can sign WITHOUT sending are supported, because the server
 * must forward exactly the message it inspected.
 */
export function useTxFlow(signer: Signer, onSettled: () => void, onRefused?: (code: string) => void): TxFlow {
  const [prepared, setPrepared] = useState<PrepareResponse | null>(null);
  const [kind, setKind] = useState<PrepareKind | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<FlowResult | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const alive = useRef(true);
  const pollSeq = useRef(0);
  const settled = useRef(onSettled);
  const refused = useRef(onRefused);
  useEffect(() => {
    settled.current = onSettled;
    refused.current = onRefused;
  });
  // The kind of the flow in progress, for the settle callback (perps_position_closed).
  const kindRef = useRef<PrepareKind | null>(null);
  useEffect(() => {
    kindRef.current = kind;
  });
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Countdown while a review is open.
  const expiresAt = prepared?.expiresAt;
  useEffect(() => {
    if (expiresAt == null) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [expiresAt]);

  const finish = useCallback((res: ExecuteResponse) => {
    if (res.status === "landed") {
      setResult({ status: "landed", signature: res.signature });
      track("perps_landed", { kind: kindRef.current ?? "order" });
      settledEvents(kindRef.current, "landed");
      settled.current();
    } else if (res.status === "failed") {
      const code = kindRef.current === "register" && res.error === "rejected" ? "register_refused" : (res.error ?? "tx_failed");
      setResult({ status: "failed", signature: res.signature, message: perpsErrorText(code) });
      track("perps_failed", { reason: res.error ?? "tx_failed" });
      settledEvents(kindRef.current, "failed");
      settled.current();
    } else setResult({ status: "pending", signature: res.signature });
  }, []);

  const poll = useCallback(
    async (intentId: string) => {
      const mine = ++pollSeq.current;
      const end = Date.now() + POLL_FOR_MS;
      while (Date.now() < end) {
        await sleep(POLL_MS);
        if (mine !== pollSeq.current || !alive.current) return;
        try {
          const s = await fetchStatus(intentId);
          if (mine !== pollSeq.current) return;
          if (s.status !== "pending") return finish(s);
          setResult((r) => (r?.status === "pending" ? { ...r, signature: s.signature ?? r.signature } : r));
        } catch {
          // Keep polling: a missed status call says nothing about the transaction.
        }
      }
      if (mine === pollSeq.current) setResult((r) => (r?.status === "pending" ? { ...r, message: perpsErrorText("timeout") } : r));
    },
    [finish],
  );

  const start = useCallback(async (k: PrepareKind, body: Record<string, unknown>): Promise<boolean> => {
    setError(null);
    setResult(null);
    setPhase("preparing");
    try {
      const p = await prepare(k, body);
      if (!alive.current) return false;
      setKind(k);
      setPrepared(p);
      setNow(Date.now());
      track("perps_review", { kind: k });
      return true;
    } catch (e) {
      if (!alive.current) return false;
      setPrepared(null);
      setError(perpsFriendlyError(e));
      track("perps_failed", { reason: (e as { code?: string }).code ?? "error" });
      refused.current?.((e as { code?: string }).code ?? "error");
      return false;
    } finally {
      if (alive.current) setPhase("idle");
    }
  }, []);

  const sign = useCallback(async () => {
    if (!prepared || !signer) return;
    const s = buildSigner(signer.walletName, signer.address);
    if (!s) {
      setError(perpsErrorText("no_signer"));
      return;
    }
    if (s.mode !== "sign") {
      setError(perpsErrorText("send_only"));
      return;
    }
    setError(null);
    setPhase("signing");
    let signed: Awaited<ReturnType<typeof s.run>>;
    try {
      signed = await s.run(base64ToBytes(prepared.transaction));
    } catch (e) {
      setPhase("idle");
      setError(perpsFriendlyError(e));
      return;
    }
    if (!("signedTransaction" in signed)) return;
    track("perps_signed", { kind: kind ?? "order" });
    setPhase("submitting");
    try {
      const res = await execute(prepared.intentId, bytesToBase64(signed.signedTransaction), prepared.transaction);
      if (!alive.current) return;
      setPrepared(null);
      setPhase("idle");
      finish(res);
      if (res.status === "pending") void poll(prepared.intentId);
    } catch (e) {
      if (!alive.current) return;
      setPhase("idle");
      setError(perpsFriendlyError(e));
      track("perps_failed", { reason: (e as { code?: string }).code ?? "error" });
    }
  }, [prepared, signer, kind, finish, poll]);

  const dismiss = useCallback(() => {
    pollSeq.current++;
    setPrepared(null);
    setKind(null);
    setError(null);
    setResult(null);
    setPhase("idle");
  }, []);

  return { prepared, kind, phase, error, result, now, start, sign, dismiss };
}
