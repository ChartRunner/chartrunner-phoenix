/**
 * Where real-perps money moves: /portfolio. The ticket and the dock link there (Terminal Pro 5) instead of depositing in the
 * order panel; the link carries the page to come back to. Pure string work: nothing here signs or reads anything.
 */
export const PORTFOLIO_PATH = "/portfolio";
export const PHOENIX_FUND_HASH = "#phoenix";

/**
 * A `back` target is only ever a page of this app where trading happens: the terminal or a room. Anything else (another
 * origin, a protocol-relative or backslash path, a different page, a control character) is dropped, so the link cannot be
 * turned into an open redirect.
 */
export function safeBack(raw: string | null | undefined): string | null {
  if (!raw || raw.length > 600) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return null;
  if (!raw.startsWith("/") || raw.startsWith("//")) return null;
  const path = raw.split(/[?#]/)[0] ?? "";
  if (path === "/terminal" || path.startsWith("/terminal/") || path.startsWith("/r/")) return raw;
  return null;
}

/** /portfolio?fund=phoenix[&back=<terminal url>]: opens the deposit dialog there, and offers the way back. */
export function fundingHref(back?: string | null): string {
  const safe = safeBack(back);
  return `${PORTFOLIO_PATH}?fund=phoenix${safe ? `&back=${encodeURIComponent(safe)}` : ""}`;
}

/** The current page as a `back` value: the path and its query, never the hash. */
export function currentPage(pathname: string | null | undefined, search: string | null | undefined): string | null {
  if (!pathname) return null;
  const q = search ? (search.startsWith("?") ? search : `?${search}`) : "";
  return safeBack(`${pathname}${q === "?" ? "" : q}`);
}

/** Does this location ask for the deposit dialog? `?fund=phoenix` or `#phoenix`. */
export function wantsPhoenixFund(search: string, hash: string): boolean {
  return new URLSearchParams(search).get("fund") === "phoenix" || hash === PHOENIX_FUND_HASH;
}

/** The validated `back` of a location's query, or null. */
export function backFromSearch(search: string): string | null {
  return safeBack(new URLSearchParams(search).get("back"));
}
