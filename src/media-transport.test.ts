import { createHash } from "node:crypto";
import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { describe, it, expect, vi } from "vitest";
import { WeixinAdapter } from "./adapter.js";
import { attachmentFromMessageItem, encryptAesEcb, MAX_MEDIA } from "./media.js";
import {
  DEFAULT_CDN_BASE_URL as CDN,
  MessageItemType as T,
  type MessageItem,
  type WeixinFetch,
  type WeixinMessage,
  type SendMessageReq,
} from "./types.js";
import type { WeixinProtocolClient } from "./protocol.js";
const key = Buffer.alloc(16, 1),
  token = "secret-media-capability",
  plain = Buffer.from("some fixture bytes");
const ciphertext = encryptAesEcb(plain, key);
const item: MessageItem = {
  type: T.FILE,
  file_item: {
    file_name: "../../receipt.pdf",
    len: String(plain.length),
    md5: createHash("md5").update(plain).digest("hex"),
    media: { encrypt_query_param: token, aes_key: key.toString("base64") },
  },
};
function envelope(id: number, items: MessageItem[]): WeixinMessage {
  return {
    message_id: id,
    from_user_id: "peer",
    to_user_id: "account",
    message_type: 1,
    context_token: "only-api",
    item_list: items,
  };
}
function mockResponse() {
  return new Response(new Uint8Array(ciphertext));
}
async function fixture(args: {
  items?: MessageItem[];
  fetchFn: WeixinFetch;
  send?: (body: SendMessageReq) => Promise<any>;
  uploadUrl?: string;
}) {
  const valid = envelope(1, args.items ?? [item]);
  const p = {
    getUpdates: vi.fn(async () => ({
      ret: 0,
      get_updates_buf: "next",
      msgs: [{ ...valid, message_id: 4, from_user_id: "intruder" }, valid],
    })),
    getUploadUrl: vi.fn(async () => ({
      upload_full_url: args.uploadUrl ?? CDN + "/upload",
    })),
    sendMessage: vi.fn(args.send ?? (async () => ({ message_id: "platform-id" }))),
  };
  const adapter = new WeixinAdapter({
    accountId: "account",
    token: "private",
    ownerId: "peer",
    mediaEnabled: true,
    polling: { enabled: false },
    protocolClient: p as unknown as WeixinProtocolClient,
    fetchFn: args.fetchFn,
  });
  const chat = new Chat({
    adapters: { weixin: adapter },
    userName: "bot",
    state: createMemoryState(),
    logger: "silent",
  });
  await chat.initialize();
  return { chat, adapter, p };
}
describe("Weixin v3 opt-in media", () => {
  it.each([
    ["image", "image/png", T.IMAGE],
    ["file", "application/pdf", T.FILE],
    ["video", "video/mp4", T.VIDEO],
  ] as const)(
    "roundtrips actual %s upload bytes through a second inbound DM",
    async (kind, mimeType, itemType) => {
      let bytes: Uint8Array | undefined, transmitted: MessageItem | undefined;
      const fetchFn: WeixinFetch = async (_url, opts) => {
        if (opts?.method === "POST") {
          bytes = opts.body as Uint8Array;
          return new Response(null, { headers: { "x-encrypted-param": token } });
        }
        return new Response(new Uint8Array(bytes!));
      };
      const { chat, adapter, p } = await fixture({
        fetchFn,
        items: [{ type: T.TEXT, text_item: { text: "context" } }],
        send: async (body) => {
          transmitted = body.msg!.item_list![0];
          return { message_id: "platform-id" };
        },
      });
      let delivered = false;
      chat.onDirectMessage(async (_thread, msg) => {
        if (!msg.attachments.length) return;
        expect(msg.attachments[0].type).toBe(kind);
        expect(await msg.attachments[0].fetchData!()).toEqual(plain);
        delivered = true;
      });
      try {
        await adapter.pollOnce();
        const thread = await adapter.openDM("peer"),
          file = { filename: "fixture", mimeType, data: plain };
        await adapter.postMedia(thread, file, { sendId: "same" });
        await adapter.postMedia(thread, file, { sendId: "same" });
        expect(p.sendMessage).toHaveBeenCalledTimes(1);
        expect(transmitted?.type).toBe(itemType);
        expect(Buffer.from(bytes!)).not.toEqual(plain);
        p.getUpdates.mockResolvedValue({
          ret: 0,
          get_updates_buf: "next2",
          msgs: [envelope(2, [transmitted!])],
        });
        await adapter.pollOnce();
        expect(delivered).toBe(true);
      } finally {
        await chat.shutdown();
      }
    },
  );
  it("actual Chat SDK inbound DM: scope before fetch, redacted descriptor, bounded download, canceled after logout", async () => {
    const fetchFn = vi.fn(async (_url: RequestInfo | URL, _opts?: RequestInit) => mockResponse());
    const { adapter, chat } = await fixture({ fetchFn });
    let seen = 0,
      late: (() => Promise<Buffer | ArrayBuffer>) | undefined;
    chat.onDirectMessage(async (_t, m) => {
      seen++;
      expect(JSON.stringify(m.toJSON())).not.toContain(token);
      expect(JSON.stringify(m.toJSON())).not.toContain(key.toString("base64"));
      expect(m.attachments[0].name).toBe("receipt.pdf");
      late = m.attachments[0].fetchData!;
      expect(await late()).toEqual(plain);
    });
    try {
      await adapter.pollOnce();
      await adapter.pollOnce();
      expect(seen).toBe(1);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(fetchFn.mock.calls[0][1]).toMatchObject({
        redirect: "error",
        credentials: "omit",
      });
      expect(fetchFn.mock.calls[0][1]?.headers).toBeUndefined();
    } finally {
      await chat.shutdown();
    }
    await expect(late!()).rejects.toThrow();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it("Chat SDK thread.post uploads exactly once without API headers; replies contain no media token", async () => {
    const fetchFn = vi.fn(
      async (_url: RequestInfo | URL, _opts?: RequestInit) =>
        new Response(null, { headers: { "x-encrypted-param": token } }),
    );
    const { adapter, chat, p } = await fixture({
      fetchFn,
      items: [{ type: T.TEXT, text_item: { text: "go" } }],
    });
    chat.onDirectMessage(async (thread) => {
      const result = await thread.post({
        raw: "",
        files: [{ filename: "f.png", data: plain, mimeType: "image/png" }],
      });
      expect(JSON.stringify(result.raw)).not.toContain(token);
    });
    try {
      await adapter.pollOnce();
      expect(p.getUploadUrl).toHaveBeenCalledTimes(1);
      expect(p.sendMessage).toHaveBeenCalledTimes(1);
      const request = (p.sendMessage.mock.calls[0] as [SendMessageReq])[0].msg!;
      expect(request.item_list?.[0].type).toBe(T.IMAGE);
      expect(request.item_list?.[0].image_item?.mid_size).toBe(ciphertext.length);
      expect(request.context_token).toBe("only-api");
      expect(fetchFn.mock.calls[0][1]?.headers).toEqual({
        "Content-Type": "application/octet-stream",
      });
    } finally {
      await chat.shutdown();
    }
  });
  it("same stable ID does not submit media twice, including timeout/ambiguous outcome", async () => {
    const fetchFn = vi.fn(
      async () => new Response(null, { headers: { "x-encrypted-param": token } }),
    );
    const { chat, adapter, p } = await fixture({
      fetchFn,
      send: async () => {
        throw new Error("timeout");
      },
    });
    try {
      await adapter.pollOnce();
      const thread = await adapter.openDM("peer"),
        file = { filename: "f", data: plain };
      for (let i = 0; i < 2; i++)
        await expect(
          adapter.postMedia(thread, file, { sendId: "durable-id" }),
        ).rejects.toMatchObject({ outcome: "uncertain" });
      await expect(
        adapter.postMedia(
          thread,
          { ...file, data: Buffer.from("changed") },
          { sendId: "durable-id" },
        ),
      ).rejects.toThrow(/different content/);
      expect(p.sendMessage).toHaveBeenCalledTimes(1);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    } finally {
      await chat.shutdown();
    }
  });
  it("untrusted upload destination or attachment URL only: no CDN request or message submission", async () => {
    const fetchFn = vi.fn(async () => mockResponse());
    const { chat, adapter, p } = await fixture({
      fetchFn,
      uploadUrl: "https://example.org/upload",
    });
    try {
      await adapter.pollOnce();
      const thread = await adapter.openDM("peer");
      await expect(
        adapter.postMedia(thread, { type: "file", url: "http://localhost" }),
      ).rejects.toThrow(/local/);
      await expect(adapter.postMedia(thread, { filename: "f", data: plain })).rejects.toThrow(
        /not submitted/,
      );
      expect(fetchFn).not.toHaveBeenCalled();
      expect(p.sendMessage).not.toHaveBeenCalled();
    } finally {
      await chat.shutdown();
    }
  });
  it.each([
    "http://novac2c.cdn.weixin.qq.com/x",
    "https://novac2c.cdn.weixin.qq.com.evil.invalid/",
    "https://t@novac2c.cdn.weixin.qq.com/x",
    "https://127.0.0.1/a",
    "https://novac2c.cdn.weixin.qq.com:8443/a",
  ])("refuses untrusted full_url %s", async (url) => {
    const fetchFn = vi.fn(async () => mockResponse());
    const a = attachmentFromMessageItem({
      cdnBaseUrl: CDN,
      fetchFn,
      item: {
        type: T.IMAGE,
        image_item: {
          media: { full_url: url, aes_key: key.toString("base64") },
        },
      },
    });
    await expect(a!.fetchData!()).rejects.toThrow();
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it("refuses a stream exceeding quota even with misleading Content-Length and cancels its reader", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream({
      pull(c) {
        c.enqueue(new Uint8Array(1 << 20));
      },
      cancel,
    });
    const a = attachmentFromMessageItem({
      cdnBaseUrl: CDN,
      item,
      fetchFn: async () => new Response(stream, { headers: { "content-length": "1" } }),
    });
    await expect(a!.fetchData!()).rejects.toThrow();
    expect(cancel).toHaveBeenCalled();
  });
  it("rejects file size, MD5, or encryption mismatches without returning bytes", async () => {
    for (const override of [
      { len: String(MAX_MEDIA) },
      { md5: "0".repeat(32) },
      { media: { ...item.file_item!.media, aes_key: "" } },
    ]) {
      const a = attachmentFromMessageItem({
        cdnBaseUrl: CDN,
        item: { type: T.FILE, file_item: { ...item.file_item, ...override } },
        fetchFn: async () => mockResponse(),
      });
      await expect(a!.fetchData!()).rejects.toThrow();
    }
  });
});
