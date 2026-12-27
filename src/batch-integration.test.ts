// Through real Chat SDK initialize -> adapter.pollOnce -> fake iLink and CDN.
// A failed download must not ACK the page; reopening SQLite must not refetch an
// event committed before the cursor write (nor a now-revoked attachment).
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { expect, it, vi } from "vitest";
import { WeixinAdapter } from "./adapter.js";
import { WeixinBatchInbox, type WeixinInboundBatch } from "./batch.js";
import { encryptAesEcb } from "./media.js";
import type { WeixinProtocolClient } from "./protocol.js";
it("persists received media before cursor, dispatches in order after reopen, isolates the owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "weixin-batch-e2e-")),
    dbPath = join(dir, "batch.sqlite");
  const bytes = Buffer.from("synthetic"),
    key = Buffer.alloc(16, 1),
    cipher = encryptAesEcb(bytes, key);
  const image = (id: string) => ({
    type: 2,
    msg_id: id,
    image_item: { media: { aes_key: key.toString("base64"), encrypt_query_param: "secret-cap" } },
  });
  const text = (s: string) => ({ type: 1, text_item: { text: s } });
  const envelope = (id: string, items: unknown[], from = "peer") => ({
    message_id: id,
    from_user_id: from,
    to_user_id: "account",
    message_type: 1,
    item_list: items,
  });
  let transient = true,
    fetches = 0;
  const fetchFn: typeof fetch = async () => {
    fetches++;
    if (transient) {
      transient = false;
      return new Response(null, { status: 503 });
    }
    return new Response(new Uint8Array(cipher));
  };
  const getUpdates = vi.fn(async () => ({
    ret: 0,
    get_updates_buf: "next",
    msgs: [
      envelope("0", [image("bad")], "other"),
      envelope("1", [text("one")]),
      envelope("2", [image("two")]),
      envelope("3", [image("three")]),
      envelope("4", [text("four")]),
    ],
  }));
  const all: WeixinInboundBatch[] = [];
  // Artificial crash just before cursor write, after all events have committed.
  const state = createMemoryState(),
    original = state.set.bind(state);
  let crash = true;
  state.set = async (k, v, t) => {
    if (crash && v === "next") {
      crash = false;
      throw Error("injected cursor failure");
    }
    return original(k, v, t);
  };
  let now = 1000;
  try {
    for (const generation of [0, 1]) {
      const db = new DatabaseSync(dbPath);
      const inbox = new WeixinBatchInbox({
        db,
        accountId: "account",
        bindingFor: () => "owner-v1",
        receive: async (b) => {
          all.push(b);
        },
        clock: () => now,
      });
      const a = new WeixinAdapter({
        accountId: "account",
        ownerId: "peer",
        token: "fixture",
        polling: { enabled: false },
        mediaEnabled: true,
        messageBatching: inbox,
        fetchFn,
        protocolClient: { getUpdates } as unknown as WeixinProtocolClient,
      });
      const chat = new Chat({ adapters: { weixin: a }, userName: "fixture", state, logger: "silent" });
      await chat.initialize();
      try {
        if (!generation) {
          await expect(a.pollOnce()).rejects.toThrow();
          expect(fetches).toBe(1);
          expect(all).toHaveLength(0);
          await expect(a.pollOnce()).rejects.toThrow("injected cursor");
          expect(fetches).toBe(3);
          expect(all).toHaveLength(0);
        } else {
          await a.pollOnce();
          expect(fetches).toBe(3);
          now += 2100;
          await inbox.flushDue();
          expect(all).toHaveLength(1);
          expect(JSON.stringify(all[0])).toContain("four");
          expect(JSON.stringify(all[0])).not.toMatch(/secret-cap|aes_key|fixture|other/);
        }
      } finally {
        await a.disconnect();
        db.close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("cannot send replies from a revoked/rebound inbox using the previous reply context", async () => {
  const db = new DatabaseSync(":memory:");
  let binding: string | null = "v1",
    msgId = "1";
  const sendMessage = vi.fn(async () => ({ message_id: "one" }));
  const getUpdates = async () => ({
    get_updates_buf: "ok",
    msgs: [
      {
        message_id: msgId,
        from_user_id: "peer",
        to_user_id: "bot",
        context_token: "private-fixture",
        message_type: 1,
        item_list: [{ type: 1, text_item: { text: "hi" } }],
      },
    ],
  });
  const batch = new WeixinBatchInbox({
    db,
    accountId: "bot",
    bindingFor: () => binding,
    receive: async () => {},
  });
  const a = new WeixinAdapter({
    accountId: "bot",
    token: "fixture",
    ownerId: "peer",
    polling: { enabled: false },
    messageBatching: batch,
    orderedSending: {},
    protocolClient: { getUpdates, sendMessage } as unknown as WeixinProtocolClient,
  });
  const chat = new Chat({
    adapters: { weixin: a },
    state: createMemoryState(),
    userName: "bot",
    logger: "silent",
  });
  await chat.initialize();
  try {
    const thread = a.encodeThreadId({ accountId: "bot", userId: "peer" });
    await a.pollOnce();
    await a.postOrdered(thread, "yes", { sendId: "1" });
    expect((await a.getOrderedReceipt(thread, "1"))?.parts[0].status).toBe("accepted");
    expect(sendMessage).toHaveBeenCalledTimes(1);
    binding = null;
    await expect(a.postText(thread, "denied", { sendId: "2" })).rejects.toThrow();
    await expect(a.getOrderedReceipt(thread, "1")).rejects.toThrow();
    binding = "v2";
    await expect(a.getOrderedReceipt(thread, "1")).rejects.toThrow();
    await a.pollOnce(); // stale event from v1 must not grant reply capability to v2
    await expect(a.postText(thread, "still denied", { sendId: "3" })).rejects.toThrow();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    msgId = "2";
    await a.pollOnce();
    await expect(a.postOrdered(thread, "yes", { sendId: "1" })).rejects.toThrow();
    await a.postText(thread, "now allowed", { sendId: "4" });
    expect(sendMessage).toHaveBeenCalledTimes(2);
  } finally {
    await a.disconnect();
    db.close();
  }
});

it("quarantines pending items when a restarted adapter narrows the owner, and keeps failed media ordinals", async () => {
  const db = new DatabaseSync(":memory:"),
    state = createMemoryState();
  let now = 0;
  const calls: WeixinInboundBatch[] = [];
  const key = Buffer.alloc(16, 1),
    cipher = encryptAesEcb(Buffer.from("ok"), key);
  const b1 = { type: 2, image_item: {} },
    b2 = {
      type: 2,
      image_item: { media: { encrypt_query_param: "safe", aes_key: key.toString("base64") } },
    };
  const getUpdates = async () => ({
    get_updates_buf: "x",
    msgs: [
      {
        message_id: "a",
        message_type: 1,
        from_user_id: "peer",
        item_list: [b1, { type: 1, text_item: { text: "hello" } }, b2],
      },
    ],
  });
  const create = (ownerId?: string) => {
    const inbox = new WeixinBatchInbox({
      db,
      accountId: "bot",
      bindingFor: () => "fixed",
      receive: async (b) => {
        calls.push(b);
      },
      clock: () => now,
    });
    const a = new WeixinAdapter({
      accountId: "bot",
      token: "same",
      ownerId,
      polling: { enabled: false },
      mediaEnabled: true,
      messageBatching: inbox,
      fetchFn: async () => new Response(new Uint8Array(cipher)),
      protocolClient: { getUpdates } as unknown as WeixinProtocolClient,
    });
    return {
      a,
      inbox,
      chat: new Chat({ adapters: { weixin: a }, state, userName: "fixture", logger: "silent" }),
    };
  };
  let active = create();
  const tid = active.a.encodeThreadId({ accountId: "bot", userId: "peer" });
  try {
    await active.chat.initialize();
    await active.a.pollOnce();
    const ev = await active.inbox.resolveReference(tid, "a");
    expect(ev?.attachments.map((x) => [x.index, x.status])).toEqual([
      [0, "failed"],
      [1, "stored"],
    ]);
    expect(ev?.parts.map((x) => (x.type === "text" ? x.text : x.index))).toEqual([0, "hello", 1]);
    const ref = ev!.attachments[1].ref!;
    expect(await active.inbox.readAttachment(tid, ref)).toEqual(Buffer.from("ok"));
    await active.a.disconnect();
    active = create("new-owner");
    now += 2100;
    await active.chat.initialize();
    await active.inbox.flushDue();
    expect(calls).toHaveLength(0);
    expect(active.inbox.status().quarantined).toBe(1);
    expect(await active.inbox.resolveReference(tid, "a")).toBeNull();
    await expect(active.inbox.readAttachment(tid, ref)).rejects.toThrow();
  } finally {
    await active.a.disconnect();
    db.close();
  }
});

it("observes a whole already-received poll page while a slow image is being persisted", async () => {
  const db = new DatabaseSync(":memory:"),
    state = createMemoryState(),
    key = Buffer.alloc(16, 2),
    cipher = encryptAesEcb(Buffer.from("image"), key);
  let now = 1000,
    page = 1;
  let start!: () => void, release!: () => void;
  const entered = new Promise<void>((r) => (start = r)),
    hold = new Promise<void>((r) => (release = r));
  const batches: WeixinInboundBatch[] = [];
  const t = (s: string) => ({ type: 1, text_item: { text: s } }),
    i = {
      type: 2,
      image_item: { media: { encrypt_query_param: "local", aes_key: key.toString("base64") } },
    };
  const raw = (id: string, item: unknown) => ({
    message_id: id,
    from_user_id: "peer",
    to_user_id: "bot",
    message_type: 1,
    item_list: [item],
  });
  const getUpdates = async () => ({
    get_updates_buf: "p" + page,
    msgs: page === 1 ? [raw("1", t("one"))] : [raw("2", i), raw("3", t("three"))],
  });
  const inbox = new WeixinBatchInbox({
    db,
    accountId: "bot",
    bindingFor: () => "v1",
    clock: () => now,
    receive: async (b) => {
      batches.push(b);
    },
  });
  const a = new WeixinAdapter({
    accountId: "bot",
    ownerId: "peer",
    token: "fixture",
    polling: { enabled: false },
    mediaEnabled: true,
    messageBatching: inbox,
    protocolClient: { getUpdates } as unknown as WeixinProtocolClient,
    fetchFn: async () => {
      start();
      await hold;
      return new Response(new Uint8Array(cipher));
    },
  });
  const chat = new Chat({ adapters: { weixin: a }, userName: "fixture", state, logger: "silent" });
  await chat.initialize();
  try {
    await a.pollOnce();
    now = 1100;
    page = 2;
    const next = a.pollOnce();
    await entered;
    now = 3600;
    await inbox.flushDue();
    expect(batches).toHaveLength(0);
    release();
    await next;
    now = 6000;
    await inbox.flushDue();
    expect(batches.map((b) => b.events.map((e) => e.sourceId))).toEqual([["1", "2", "3"]]);
  } finally {
    release();
    await a.disconnect();
    db.close();
  }
});

it("continues ordered sending after the same peer refreshes the reply context", async () => {
  const db = new DatabaseSync(":memory:");
  let msgId = "1";
  const sendMessage = vi.fn(async (_request: Parameters<WeixinProtocolClient["sendMessage"]>[0]) => ({ message_id: "one" }));
  const getUpdates = async () => ({
    get_updates_buf: "ok",
    msgs: [
      {
        message_id: msgId,
        from_user_id: "peer",
        to_user_id: "bot",
        context_token: `fixture-${msgId}`,
        message_type: 1,
        item_list: [{ type: 1, text_item: { text: "hi" } }],
      },
    ],
  });
  const batch = new WeixinBatchInbox({
    db,
    accountId: "bot",
    bindingFor: () => "v1",
    receive: async () => {},
  });
  const a = new WeixinAdapter({
    accountId: "bot",
    token: "fixture",
    ownerId: "peer",
    polling: { enabled: false },
    messageBatching: batch,
    orderedSending: {},
    protocolClient: { getUpdates, sendMessage } as unknown as WeixinProtocolClient,
  });
  const chat = new Chat({
    adapters: { weixin: a },
    state: createMemoryState(),
    userName: "bot",
    logger: "silent",
  });
  await chat.initialize();
  try {
    const thread = a.encodeThreadId({ accountId: "bot", userId: "peer" });
    await a.pollOnce();
    sendMessage.mockImplementationOnce(async () => {
      msgId = "2";
      await a.pollOnce();
      return { message_id: "first" };
    });
    const receipt = await a.postOrdered(thread, [{ text: "first" }, { text: "second" }], { sendId: "plan" });
    expect(receipt.parts.map((part) => part.status)).toEqual(["accepted", "accepted"]);
    expect(sendMessage.mock.calls.map(([request]) => request.msg?.context_token)).toEqual(["fixture-1", "fixture-2"]);
    await expect(a.postOrdered(thread, "invalid", {} as { sendId: string })).rejects.toThrow("invalid send ID");
    expect(sendMessage).toHaveBeenCalledTimes(2);
  } finally {
    await chat.shutdown();
    db.close();
  }
});
