import { DEFAULT_BASE_URL } from "./types.js";

/** Exact trusted origins. Regional origins must be approved by the host. */
export function validateApiOrigin(raw: string, extra: readonly string[] = []): string {
  const origin = parseApiOrigin(raw);
  const allowed = [DEFAULT_BASE_URL, ...extra.map(parseApiOrigin)];
  if (!allowed.includes(origin)) throw new Error("Untrusted Weixin API origin");
  return origin;
}

function parseApiOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid Weixin API origin");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.weixin\.qq\.com$/.test(url.hostname) ||
    !/^https:\/\/[a-z0-9.-]+(?::443)?\/?$/i.test(raw)
  ) {
    throw new Error("Invalid Weixin API origin");
  }
  return url.origin;
}
