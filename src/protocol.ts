import crypto from "node:crypto";
import {
  DEFAULT_BASE_URL,
  DEFAULT_BOT_TYPE,
  type BaseInfo,
  type GetConfigResp,
  type GetUpdatesResp,
  type GetUploadUrlReq,
  type GetUploadUrlResp,
  type QRCodeResponse,
  type QRStatusResponse,
  type SendMessageReq,
  type SendTypingReq,
  type SendTypingResp,
  type WeixinApiOptions,
  type WeixinFetch,
  type WeixinProtocolOptions,
  type WeixinSendMessageResp,
} from "./types.js";
import { validateApiOrigin } from "./endpoint.js";

export const ILINK_PROTOCOL_VERSION = "3.0.0-beta-1";
export const DEFAULT_CHANNEL_VERSION = ILINK_PROTOCOL_VERSION;
const MAX_JSON_BYTES = 8 * 1024 * 1024;

export class WeixinProtocolError extends Error {
  constructor(
    public readonly kind: "http" | "business" | "network" | "invalid_response" | "timeout",
    label: string,
    public readonly status?: number,
    public readonly ret?: number,
    public readonly errcode?: number,
  ) {
    super(
      label +
        " failed: " +
        kind +
        (status === undefined ? "" : " HTTP " + status) +
        (ret === undefined ? "" : " ret=" + ret) +
        (errcode === undefined ? "" : " errcode=" + errcode),
    );
    this.name = "WeixinProtocolError";
  }
}

export function abortError(): Error {
  return new DOMException("Weixin operation cancelled", "AbortError");
}

/** Keep the timeout active through response body consumption. Never forward raw errors or payloads. */
export async function requestJson<T>(
  fetchFn: WeixinFetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("Invalid timeout");
  if (signal?.aborted) throw abortError();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let cancelListener: (() => void) | undefined;
  try {
    const cancelled = new Promise<never>((_, reject) => {
      cancelListener = () =>
        reject(signal?.aborted ? abortError() : new WeixinProtocolError("timeout", label));
      controller.signal.addEventListener("abort", cancelListener, { once: true });
    });
    timer = setTimeout(abort, timeoutMs);
    const perform = async () => {
      const res = await fetchFn(url, { ...init, redirect: "error", signal: controller.signal });
      if (controller.signal.aborted) {
        await res.body?.cancel();
        throw abortError();
      }
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        throw new WeixinProtocolError("http", label, res.status);
      }
      if (!res.body) throw new WeixinProtocolError("invalid_response", label);
      reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((bytes += value.byteLength) > MAX_JSON_BYTES)
          throw new WeixinProtocolError("invalid_response", label);
        chunks.push(value);
      }
      try {
        const result = parseWeixinApiJson<T>(Buffer.concat(chunks).toString("utf8"));
        if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error();
        return result;
      } catch {
        throw new WeixinProtocolError("invalid_response", label);
      }
    };
    return await Promise.race([perform(), cancelled]);
  } catch (error) {
    if (signal?.aborted) throw abortError();
    if (controller.signal.aborted) throw new WeixinProtocolError("timeout", label);
    if (error instanceof WeixinProtocolError) throw error;
    throw new WeixinProtocolError("network", label);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    if (cancelListener) controller.signal.removeEventListener("abort", cancelListener);
    if (reader) void reader.cancel().catch(() => {});
  }
}

/** Adapted from upstream src/api/api.ts: preserve uint64 object properties before JSON.parse. */
export function parseWeixinApiJson<T>(raw: string): T {
  let output = "";
  let i = 0;
  while (i < raw.length) {
    if (raw[i] !== '"') {
      output += raw[i++];
      continue;
    }
    const start = i++;
    while (i < raw.length) {
      const c = raw[i++];
      if (c === "\\") i++;
      else if (c === '"') break;
    }
    const token = raw.slice(start, i);
    output += token;
    let end = i;
    while (/\s/.test(raw[end] ?? "")) end++;
    if (raw[end] !== ":" || !["message_id", "msg_id", "svr_id"].includes(JSON.parse(token)))
      continue;
    const match = /^:\s*(-?\d+)(?=\s*[,}])/.exec(raw.slice(end));
    if (match) {
      output += raw.slice(i, end) + match[0].slice(0, -match[1].length) + '"' + match[1] + '"';
      i = end + match[0].length;
    }
  }
  return JSON.parse(output) as T;
}

type WeixinStatus = { ret?: number; errcode?: number };
function ensureWeixinOk(resp: WeixinStatus, label: string): void {
  if (
    (resp.ret !== undefined && resp.ret !== 0) ||
    (resp.errcode !== undefined && resp.errcode !== 0)
  ) {
    throw new WeixinProtocolError(
      "business",
      label,
      undefined,
      typeof resp.ret === "number" ? resp.ret : undefined,
      typeof resp.errcode === "number" ? resp.errcode : undefined,
    );
  }
}
export function routeUrl(url: URL, routeTag?: string | number): URL {
  const tag = routeTag == null ? "" : String(routeTag).trim();
  if (tag) url.searchParams.set("_cradle_hostname", tag.startsWith("g") ? tag : "g" + tag);
  return url;
}
export class WeixinProtocolClient {
  private readonly baseUrl: string;
  private readonly fetchFn: WeixinFetch;
  private readonly channelVersion: string;
  private readonly botAgent: string;
  constructor(private readonly options: WeixinProtocolOptions) {
    this.baseUrl = validateApiOrigin(options.baseUrl, options.trustedApiOrigins);
    this.fetchFn = options.fetchFn ?? fetch;
    this.channelVersion = options.channelVersion ?? DEFAULT_CHANNEL_VERSION;
    const agent = options.botAgent ?? "chat-adapter-weixin/0.2.0-beta.1";
    if (!/^[A-Za-z0-9_.-]{1,32}\/[A-Za-z0-9_.+-]{1,32}$/.test(agent))
      throw new Error("Invalid bot agent");
    this.botAgent = agent;
    if (
      !/^v?\d{1,3}\.\d{1,3}\.\d{1,3}(?:[A-Za-z0-9_.+ /-]*)$/i.test(this.channelVersion) ||
      this.channelVersion.length > 256 ||
      this.channelVersion
        .replace(/^v/i, "")
        .split(".")
        .slice(0, 3)
        .some((v) => parseInt(v, 10) > 255)
    )
      throw new Error("Invalid protocol version");
  }

  async getUpdates(params: {
    getUpdatesBuf?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<GetUpdatesResp> {
    try {
      return await this.post<GetUpdatesResp>(
        "ilink/bot/getupdates",
        { get_updates_buf: params.getUpdatesBuf ?? "", base_info: this.baseInfo() },
        params,
        35_000,
      );
    } catch (error) {
      if (
        error instanceof WeixinProtocolError &&
        error.kind === "timeout" &&
        !params.signal?.aborted
      )
        return { ret: 0, msgs: [], get_updates_buf: params.getUpdatesBuf };
      throw error;
    }
  }
  async sendMessage(
    body: SendMessageReq,
    options: WeixinApiOptions = {},
  ): Promise<WeixinSendMessageResp> {
    const resp = await this.post<WeixinSendMessageResp>(
      "ilink/bot/sendmessage",
      { ...body, base_info: this.baseInfo() },
      options,
      15_000,
      "sendMessage",
    );
    ensureWeixinOk(resp, "sendMessage");
    return resp;
  }
  async getUploadUrl(
    body: GetUploadUrlReq,
    options: WeixinApiOptions = {},
  ): Promise<GetUploadUrlResp> {
    const resp = await this.post<GetUploadUrlResp & WeixinStatus>(
      "ilink/bot/getuploadurl",
      { ...body, base_info: this.baseInfo() },
      options,
      15_000,
    );
    ensureWeixinOk(resp, "getUploadUrl");
    return resp;
  }
  async getConfig(
    params: { ilinkUserId: string; contextToken?: string },
    options: WeixinApiOptions = {},
  ): Promise<GetConfigResp> {
    const resp = await this.post<GetConfigResp>(
      "ilink/bot/getconfig",
      {
        ilink_user_id: params.ilinkUserId,
        context_token: params.contextToken,
        base_info: this.baseInfo(),
      },
      options,
      10_000,
    );
    ensureWeixinOk(resp, "getConfig");
    return resp;
  }
  async sendTyping(body: SendTypingReq, options: WeixinApiOptions = {}): Promise<SendTypingResp> {
    const resp = await this.post<SendTypingResp>(
      "ilink/bot/sendtyping",
      { ...body, base_info: this.baseInfo() },
      options,
      10_000,
    );
    ensureWeixinOk(resp, "sendTyping");
    return resp;
  }
  async notifyStart(options: WeixinApiOptions = {}): Promise<void> {
    ensureWeixinOk(
      await this.post<WeixinStatus>(
        "ilink/bot/msg/notifystart",
        { base_info: this.baseInfo() },
        options,
        10_000,
      ),
      "notifyStart",
    );
  }
  async notifyStop(options: WeixinApiOptions = {}): Promise<void> {
    ensureWeixinOk(
      await this.post<WeixinStatus>(
        "ilink/bot/msg/notifystop",
        { base_info: this.baseInfo() },
        options,
        10_000,
      ),
      "notifyStop",
    );
  }
  async fetchQRCode(
    botType = DEFAULT_BOT_TYPE,
    options: WeixinApiOptions & {
      localTokenList?: readonly string[];
      botSpamTicket?: string;
      verifyPin?: boolean;
    } = {},
  ): Promise<QRCodeResponse> {
    if (options.botSpamTicket !== undefined && !/^[a-f0-9]{32}$/i.test(options.botSpamTicket))
      throw new Error("Invalid binding ticket");
    const tokens = options.localTokenList ?? [];
    if (tokens.length > 10 || tokens.some((t) => typeof t !== "string" || !t.trim()))
      throw new Error("Invalid local token list");
    return this.post<QRCodeResponse>(
      "ilink/bot/get_bot_qrcode?bot_type=" + encodeURIComponent(botType),
      {
        local_token_list: tokens,
        ...(options.botSpamTicket ? { bot_spam_ticket: options.botSpamTicket } : {}),
        ...(options.verifyPin
          ? { bot_spam_business_data: Buffer.from('{"verify_pin":1}').toString("base64") }
          : {}),
      },
      options,
      15_000,
      "fetchQRCode",
      false,
    );
  }
  async pollQRStatus(
    qrcode: string,
    options: WeixinApiOptions & { verifyCode?: string } = {},
  ): Promise<QRStatusResponse> {
    const endpoint =
      "ilink/bot/get_qrcode_status?qrcode=" +
      encodeURIComponent(qrcode) +
      (options.verifyCode === undefined
        ? ""
        : "&verify_code=" + encodeURIComponent(options.verifyCode));
    try {
      return await requestJson(
        this.fetchFn,
        this.url(endpoint),
        { method: "GET", headers: this.headers() },
        options.timeoutMs ?? 35_000,
        "pollQRStatus",
        options.signal,
      );
    } catch (error) {
      if (error instanceof WeixinProtocolError && error.kind === "timeout")
        return { status: "wait" };
      throw error;
    }
  }
  private baseInfo(): BaseInfo {
    return { channel_version: this.channelVersion, bot_agent: this.botAgent };
  }
  private url(endpoint: string): string {
    return routeUrl(new URL(endpoint, this.baseUrl + "/"), this.options.routeTag).toString();
  }
  private headers(): Record<string, string> {
    const v = this.channelVersion
      .replace(/^v/i, "")
      .split(".")
      .map((n) => parseInt(n, 10));
    return {
      "iLink-App-Id": "bot",
      "iLink-App-ClientVersion": String((v[0] << 16) | (v[1] << 8) | v[2]),
      ...(this.options.routeTag == null || !String(this.options.routeTag).trim()
        ? {}
        : { SKRouteTag: String(this.options.routeTag).trim() }),
    };
  }
  private post<T>(
    endpoint: string,
    body: unknown,
    options: WeixinApiOptions,
    defaultTimeout: number,
    label = endpoint,
    withToken = true,
  ): Promise<T> {
    const headers = {
      ...this.headers(),
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      "X-WECHAT-UIN": Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0))).toString("base64"),
      ...(withToken && this.options.token?.trim()
        ? { Authorization: "Bearer " + this.options.token.trim() }
        : {}),
    };
    return requestJson(
      this.fetchFn,
      this.url(endpoint),
      { method: "POST", headers, body: JSON.stringify(body) },
      options.timeoutMs ?? defaultTimeout,
      label,
      options.signal,
    );
  }
}
export function createQrProtocolClient(fetchFn?: WeixinFetch): WeixinProtocolClient {
  return new WeixinProtocolClient({ baseUrl: DEFAULT_BASE_URL, fetchFn });
}
