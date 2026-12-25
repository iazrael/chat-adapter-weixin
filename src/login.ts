import {
  DEFAULT_BASE_URL,
  DEFAULT_BOT_TYPE,
  type WeixinLoginOptions,
  type WeixinLoginResult,
} from "./types.js";
import {
  abortError,
  DEFAULT_CHANNEL_VERSION,
  requestJson,
  routeUrl,
  WeixinProtocolClient,
  WeixinProtocolError,
} from "./protocol.js";
import { validateApiOrigin } from "./endpoint.js";

const MAX_QR_REFRESH_COUNT = 3;
const ACCTWEB = "https://weixin110.qq.com/security/acct/botrealnameverifycgi";
interface Ticket {
  value: string;
  content: string;
  expires: number;
}

export class WeixinLoginError extends Error {
  constructor(
    public readonly code:
      | "timeout"
      | "invalid_response"
      | "verify_required"
      | "verify_blocked"
      | "already_bound"
      | "realname_required"
      | "realname_rejected"
      | "invalid_ticket"
      | "cancelled",
    message: string,
  ) {
    super(message);
    this.name = "WeixinLoginError";
  }
}

function remaining(deadline: number): number {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new WeixinLoginError("timeout", "Weixin login timed out");
  return ms;
}
function record(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new WeixinLoginError("invalid_response", "Invalid Weixin login response");
  return raw as Record<string, unknown>;
}
function numberField(value: unknown): number {
  return typeof value === "number"
    ? value
    : typeof value === "string" && /^\d+$/.test(value)
      ? Number(value)
      : NaN;
}
function nonempty(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= max &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}
function fields(raw: unknown): Record<string, unknown> {
  const value = record(raw);
  if (
    (value.ret !== undefined && value.ret !== 0) ||
    (value.errcode !== undefined && value.errcode !== 0)
  )
    throw new WeixinLoginError("invalid_response", "Weixin rejected login request");
  return value.data === undefined ? value : record(value.data);
}
async function cancellable<T>(signal: AbortSignal, fn: () => T | Promise<T>): Promise<T> {
  if (signal.aborted) throw abortError();
  let listener: () => void = () => {};
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        listener = () => reject(abortError());
        signal.addEventListener("abort", listener, { once: true });
      }),
      Promise.resolve().then(() => {
        if (signal.aborted) throw abortError();
        return fn();
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", listener);
  }
}
async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await cancellable(
      signal,
      () =>
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
    );
  } finally {
    clearTimeout(timer);
  }
}

async function realNameTicket(
  options: WeixinLoginOptions,
  signal: AbortSignal,
  deadline: number,
): Promise<Ticket> {
  if (!options.onRealNameQRCode)
    throw new WeixinLoginError(
      "realname_required",
      "Other-owner binding requires a real-name QR callback",
    );
  const query = (step: string, params: Record<string, string>) => {
    const url = new URL(ACCTWEB);
    url.searchParams.set("step", step);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return requestJson<unknown>(
      options.fetchFn ?? fetch,
      routeUrl(url, options.routeTag).toString(),
      { method: "GET", headers: { Accept: "application/json" } },
      Math.min(10_000, remaining(deadline)),
      "realName",
      signal,
    );
  };
  const getTicket = async (): Promise<Ticket> => {
    const value = fields(await query("get_auth_url", { plugin_version: DEFAULT_CHANNEL_VERSION }));
    const expires = numberField(value.expire_time) * 1000;
    if (
      !nonempty(value.bot_spam_ticket, 32) ||
      !/^[0-9a-f]{32}$/i.test(value.bot_spam_ticket) ||
      !nonempty(value.auth_url, 8192) ||
      !value.auth_url.startsWith("liteapp://") ||
      !Number.isSafeInteger(expires) ||
      expires <= Date.now()
    )
      throw new WeixinLoginError("invalid_ticket", "Invalid or expired binding ticket");
    const ticket = { value: value.bot_spam_ticket, content: value.auth_url, expires };
    await cancellable(signal, () => options.onRealNameQRCode!(ticket.content, signal));
    return ticket;
  };
  let ticket = await getTicket();
  let refreshed = false;
  while (Date.now() < Math.min(deadline, ticket.expires)) {
    let status: number;
    try {
      status = numberField(
        fields(await query("query_auth_result", { bot_spam_ticket: ticket.value })).auth_status,
      );
    } catch (error) {
      if (
        !(error instanceof WeixinProtocolError) ||
        !["timeout", "network", "http"].includes(error.kind)
      )
        throw error;
      status = 0;
    }
    if (Date.now() >= ticket.expires) break;
    if (status === 1) return ticket;
    if (status === 2)
      throw new WeixinLoginError("realname_rejected", "Real-name authorization was rejected");
    if (status === 3 && !refreshed) {
      refreshed = true;
      ticket = await getTicket();
      continue;
    }
    if (status !== 0)
      throw new WeixinLoginError("invalid_ticket", "Invalid real-name authorization status");
    await sleep(Math.min(1000, remaining(deadline)), signal);
  }
  throw new WeixinLoginError("timeout", "Real-name authorization timed out");
}

export async function startWeixinLogin(
  options: WeixinLoginOptions = {},
): Promise<WeixinLoginResult> {
  const timeoutMs = options.timeoutMs ?? 480_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
    throw new RangeError("Invalid login timeout");
  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  const parentAbort = () => controller.abort();
  if (options.signal?.aborted) throw abortError();
  options.signal?.addEventListener("abort", parentAbort, { once: true });
  const timer = setTimeout(parentAbort, timeoutMs);
  const signal = controller.signal;
  let activeBaseUrl = DEFAULT_BASE_URL;
  const makeClient = () =>
    new WeixinProtocolClient({
      baseUrl: activeBaseUrl,
      fetchFn: options.fetchFn,
      routeTag: options.routeTag,
      trustedApiOrigins: options.trustedApiOrigins,
    });
  try {
    if (
      options.bindOwnerMode !== undefined &&
      options.bindOwnerMode !== "self" &&
      options.bindOwnerMode !== "other"
    )
      throw new Error("Invalid binding mode");
    const ticket =
      options.bindOwnerMode === "other"
        ? await realNameTicket(options, signal, deadline)
        : undefined;
    let client = makeClient();
    const refresh = async () => {
      if (ticket && ticket.expires - Date.now() <= 60_000)
        throw new WeixinLoginError("invalid_ticket", "Binding ticket near expiry; restart login");
      activeBaseUrl = DEFAULT_BASE_URL;
      client = makeClient();
      const qr = await client.fetchQRCode(options.botType ?? DEFAULT_BOT_TYPE, {
        signal,
        timeoutMs: Math.min(15_000, remaining(deadline)),
        verifyPin: options.verifyPin,
        localTokenList: options.localTokenList,
        botSpamTicket: ticket?.value,
      });
      fields(qr);
      if (!nonempty(qr.qrcode, 8192) || !nonempty(qr.qrcode_img_content, 8192))
        throw new WeixinLoginError("invalid_response", "Invalid bind QR response");
      await cancellable(signal, () => options.onQRCode?.(qr.qrcode_img_content));
      return qr.qrcode;
    };
    let qrcode = await refresh();
    let qrCount = 1;
    let verifyCode: string | undefined;
    let redirects = 0;
    let failures = 0;
    for (;;) {
      let status;
      if (ticket && Date.now() >= ticket.expires)
        throw new WeixinLoginError("invalid_ticket", "Binding ticket expired");
      try {
        status = await client.pollQRStatus(qrcode, {
          signal,
          verifyCode,
          timeoutMs: Math.min(35_000, remaining(deadline)),
        });
        fields(status);
        failures = 0;
      } catch (error) {
        if (
          !(error instanceof WeixinProtocolError) ||
          !(error.kind === "network" || (error.kind === "http" && (error.status ?? 0) >= 500)) ||
          ++failures > 3
        )
          throw error;
        await sleep(Math.min(1000, remaining(deadline)), signal);
        continue;
      }
      if (
        ![
          "wait",
          "scaned",
          "confirmed",
          "expired",
          "scaned_but_redirect",
          "need_verifycode",
          "confirmed_but_need_verifycode",
          "verify_code_blocked",
          "binded_redirect",
        ].includes(status.status)
      ) {
        throw new WeixinLoginError("invalid_response", "Unknown Weixin login status");
      }
      await cancellable(signal, () => options.onStatus?.(status.status));
      switch (status.status) {
        case "wait":
          break;
        case "scaned":
          verifyCode = undefined;
          break;
        case "need_verifycode":
        case "confirmed_but_need_verifycode": {
          if (!options.onVerifyCode)
            throw new WeixinLoginError(
              "verify_required",
              "PIN required; provide an onVerifyCode callback",
            );
          const code = await cancellable(signal, () =>
            options.onVerifyCode!({ retry: verifyCode !== undefined, signal }),
          );
          if (typeof code !== "string" || !/^\d{1,16}$/.test(code.trim()))
            throw new WeixinLoginError("verify_required", "Invalid PIN input");
          verifyCode = code.trim();
          continue;
        }
        case "scaned_but_redirect":
          if (!status.redirect_host || ++redirects > 3)
            throw new WeixinLoginError("invalid_response", "Invalid/repeated QR redirect");
          activeBaseUrl = validateApiOrigin(
            "https://" + status.redirect_host,
            options.trustedApiOrigins,
          );
          client = makeClient();
          continue;
        case "verify_code_blocked":
          // Explicitly stop rather than automatically giving more PIN attempts.
          throw new WeixinLoginError(
            "verify_blocked",
            "PIN verification blocked; restart login when permitted",
          );
        case "expired":
          if (++qrCount > MAX_QR_REFRESH_COUNT)
            throw new WeixinLoginError("timeout", "Weixin QR code expired too many times");
          qrcode = await refresh();
          verifyCode = undefined;
          redirects = 0;
          continue;
        case "binded_redirect":
          // No newly issued credentials and no automatic selection of another account.
          throw new WeixinLoginError(
            "already_bound",
            "Already bound; use the existing credentials for this account",
          );
        case "confirmed": {
          if (
            !nonempty(status.ilink_bot_id, 256) ||
            !nonempty(status.bot_token, 8192) ||
            (status.ilink_user_id !== undefined && !nonempty(status.ilink_user_id, 256))
          )
            throw new WeixinLoginError(
              "invalid_response",
              "Weixin QR login confirmed without valid account credentials",
            );
          await cancellable(signal, async () => {});
          const result: WeixinLoginResult = {
            accountId: status.ilink_bot_id,
            token: status.bot_token,
            baseUrl: validateApiOrigin(status.baseurl || activeBaseUrl, options.trustedApiOrigins),
            userId: status.ilink_user_id,
          };
          try {
            await cancellable(signal, () => options.saveCredentials?.(result, signal));
          } catch (error) {
            if (signal.aborted) throw error;
            throw new Error("Host could not save Weixin credentials");
          }
          return result;
        }
        default:
          throw new WeixinLoginError("invalid_response", "Unknown Weixin login status");
      }
      await sleep(Math.min(1000, remaining(deadline)), signal);
    }
  } catch (error) {
    if (options.signal?.aborted) throw abortError();
    if (signal.aborted) throw new WeixinLoginError("timeout", "Weixin login timed out");
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", parentAbort);
  }
}
