import { describe, expect, it, vi } from "vitest";
import { WeixinProtocolClient } from "./protocol.js";

describe("WeixinProtocolClient", () => {
  it("posts JSON with Weixin auth headers and base_info", async () => {
    const fetchFn = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("{}", { status: 200 }),
    );
    const client = new WeixinProtocolClient({
      baseUrl: "https://ilinkai.weixin.qq.com",
      token: "tok",
      routeTag: "route-a",
      fetchFn,
      channelVersion: "9.9.9",
    });

    await client.sendMessage({ msg: { to_user_id: "u", item_list: [] } });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(
      "https://ilinkai.weixin.qq.com/ilink/bot/sendmessage?_cradle_hostname=groute-a",
    );
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      Authorization: "Bearer tok",
      SKRouteTag: "route-a",
    });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      msg: { to_user_id: "u" },
      base_info: { channel_version: "9.9.9" },
    });
  });

  it("normalizes getUpdates aborts to an empty response", async () => {
    const fetchFn = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>(() => {}),
    );
    const client = new WeixinProtocolClient({
      baseUrl: "https://ilinkai.weixin.qq.com",
      token: "tok",
      fetchFn,
    });

    await expect(client.getUpdates({ getUpdatesBuf: "cursor", timeoutMs: 1 })).resolves.toEqual({
      ret: 0,
      msgs: [],
      get_updates_buf: "cursor",
    });
  });

  it("rejects Weixin application errors on sendMessage", async () => {
    const fetchFn = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ ret: -1, errmsg: "denied" }), { status: 200 }),
    );
    const client = new WeixinProtocolClient({
      baseUrl: "https://ilinkai.weixin.qq.com",
      token: "tok",
      fetchFn,
    });

    await expect(client.sendMessage({ msg: { to_user_id: "u" } })).rejects.toThrow(
      /sendMessage failed/,
    );
  });
});

describe("v3 protocol fixtures and security boundaries", () => {
  const origin = "https://ilinkai.weixin.qq.com";
  it("uses v3 version encoding and a distinct host identity; preserves uint64 wire IDs", async () => {
    const fetchFn = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('{"ret":0,"message_id":18446744073709551615}'),
    );
    const client = new WeixinProtocolClient({ baseUrl: origin, fetchFn });
    expect(await client.sendMessage({})).toMatchObject({ message_id: "18446744073709551615" });
    const init = fetchFn.mock.calls[0][1];
    expect(init?.headers).toMatchObject({
      "iLink-App-ClientVersion": "196608",
      "iLink-App-Id": "bot",
    });
    expect(JSON.parse(String(init?.body)).base_info).toEqual({
      channel_version: "3.0.0-beta-1",
      bot_agent: "chat-adapter-weixin/0.2.0-beta.1",
    });
    expect(init?.redirect).toBe("error");
  });
  it("preserves message text that resembles an ID", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(
          '{"ret":0,"msgs":[{"message_id":18446744073709551615,"item_list":[{"text_item":{"text":"\\\"message_id\\\":12345"},"msg_id":18446744073709551614}]}]}',
        ),
    );
    const client = new WeixinProtocolClient({ baseUrl: origin, fetchFn });
    expect((await client.getUpdates({})).msgs?.[0]).toMatchObject({
      message_id: "18446744073709551615",
      item_list: [{ msg_id: "18446744073709551614", text_item: { text: '"message_id":12345' } }],
    });
  });
  it.each([
    "http://ilinkai.weixin.qq.com",
    "https://ilinkai.weixin.qq.com:8443",
    "https://ilinkai.weixin.qq.com@evil.example",
    "https://127.0.0.1",
    "https://169.254.169.254",
    "https://ilinkai.weixin.qq.com.evil.example",
    "https://ilinkai.weixin.qq.com/other",
    "https://evil.weixin.qq.com",
  ])("rejects untrusted %s before calling transport", (baseUrl) => {
    const fetchFn = vi.fn(async () => new Response("{}"));
    expect(() => new WeixinProtocolClient({ baseUrl, fetchFn, token: "secret" })).toThrow();
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it("sanitizes HTTP and business errors (no credentials or server body)", async () => {
    const http = new WeixinProtocolClient({
      baseUrl: origin,
      fetchFn: async () => new Response("secret-token", { status: 403 }),
    });
    await expect(http.sendMessage({})).rejects.toMatchObject({
      kind: "http",
      status: 403,
      message: "sendMessage failed: http HTTP 403",
    });
    const business = new WeixinProtocolClient({
      baseUrl: origin,
      fetchFn: async () => new Response('{"errcode":-14,"errmsg":"secret-token"}'),
    });
    await expect(business.sendMessage({})).rejects.toMatchObject({
      kind: "business",
      errcode: -14,
      message: "sendMessage failed: business errcode=-14",
    });
  });
  it("does not confuse cancellation with an empty successful poll", async () => {
    const controller = new AbortController();
    const client = new WeixinProtocolClient({
      baseUrl: origin,
      fetchFn: async () => new Promise<Response>(() => {}),
    });
    const result = client.getUpdates({ signal: controller.signal });
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });
  it("times out response bodies and cancels body reader", async () => {
    const cancel = vi.fn();
    const client = new WeixinProtocolClient({
      baseUrl: origin,
      fetchFn: async () => new Response(new ReadableStream({ cancel })),
    });
    await expect(client.sendMessage({}, { timeoutMs: 5 })).rejects.toMatchObject({
      kind: "timeout",
    });
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("rejects oversized JSON before parsing", async () => {
    const client = new WeixinProtocolClient({
      baseUrl: origin,
      fetchFn: async () => new Response("a".repeat(8 * 1024 * 1024 + 1)),
    });
    await expect(client.sendMessage({})).rejects.toMatchObject({ kind: "invalid_response" });
  });
  it("uses v3 lifecycle wire endpoints", async () => {
    const fetchFn = vi.fn(async (_input: RequestInfo | URL) => new Response("{}"));
    const client = new WeixinProtocolClient({ baseUrl: origin, fetchFn });
    await client.notifyStart();
    await client.notifyStop();
    expect(fetchFn.mock.calls.map((call) => call[0])).toEqual([
      origin + "/ilink/bot/msg/notifystart",
      origin + "/ilink/bot/msg/notifystop",
    ]);
  });
});
