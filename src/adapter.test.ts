import crypto from "node:crypto";
import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { describe, expect, it, vi } from "vitest";
import { WeixinAdapter } from "./adapter.js";
import { WeixinRuntimeState } from "./state.js";
import type { WeixinAdapterConfig } from "./types.js";
import type { WeixinProtocolClient } from "./protocol.js";
import {
  MessageItemType,
  MessageType,
  type GetUpdatesResp,
  type SendMessageReq,
  type WeixinMessage,
} from "./types.js";

function makeProtocol(overrides: Partial<WeixinProtocolClient> = {}): WeixinProtocolClient {
  return {
    getUpdates: vi.fn(async () => ({ ret: 0, msgs: [] })),
    sendMessage: vi.fn(async () => ({})),
    notifyStart: vi.fn(async () => undefined),
    notifyStop: vi.fn(async () => undefined),
    getUploadUrl: vi.fn(async () => ({
      upload_full_url: "https://cdn.example/upload",
    })),
    getConfig: vi.fn(async () => ({ ret: 0, typing_ticket: "ticket" })),
    sendTyping: vi.fn(async () => ({ ret: 0 })),
    fetchQRCode: vi.fn(),
    pollQRStatus: vi.fn(),
    ...overrides,
  } as unknown as WeixinProtocolClient;
}

async function createInitializedAdapter(
  protocol: WeixinProtocolClient,
  config: WeixinAdapterConfig = {},
  state = createMemoryState(),
) {
  const adapter = new WeixinAdapter({
    accountId: "acc@im.bot",
    token: "tok",
    polling: { enabled: false },
    protocolClient: protocol,
    ...config,
  } as never);
  const chat = new Chat({
    userName: "bot",
    adapters: { weixin: adapter },
    state,
    logger: "silent",
  });
  await chat.initialize();
  return { adapter, chat, state };
}

describe("WeixinAdapter parsing", () => {
  it("parses text and quoted text", () => {
    const adapter = new WeixinAdapter({
      accountId: "acc@im.bot",
      token: "tok",
      polling: { enabled: false },
    });
    const message = adapter.parseMessage({
      from_user_id: "u@im.wechat",
      message_id: 123,
      create_time_ms: 1_700_000_000_000,
      item_list: [
        {
          type: MessageItemType.TEXT,
          text_item: { text: "hello" },
          ref_msg: {
            title: "previous",
            message_item: { type: MessageItemType.TEXT, text_item: { text: "quoted" } },
          },
        },
      ],
    });

    expect(message.text).toBe("[引用: previous | quoted]\nhello");
    expect(message.author.userId).toBe("u@im.wechat");
    expect(message.author.isMe).toBe(false);
  });

  it("uses voice transcription as message text", () => {
    const adapter = new WeixinAdapter({
      accountId: "acc@im.bot",
      token: "tok",
      polling: { enabled: false },
    });
    const message = adapter.parseMessage({
      from_user_id: "u@im.wechat",
      item_list: [{ type: MessageItemType.VOICE, voice_item: { text: "transcribed" } }],
    });

    expect(message.text).toBe("transcribed");
  });

  it("threads bot-originated raw messages against the conversation peer", () => {
    const adapter = new WeixinAdapter({
      accountId: "acc@im.bot",
      token: "tok",
      polling: { enabled: false },
    });
    const message = adapter.parseMessage({
      from_user_id: "acc@im.bot",
      to_user_id: "u@im.wechat",
      message_type: MessageType.BOT,
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: "bot echo" } }],
    });

    expect(message.threadId).toBe(
      adapter.encodeThreadId({ accountId: "acc@im.bot", userId: "u@im.wechat" }),
    );
    expect(message.author.userId).toBe("acc@im.bot");
    expect(message.author.isBot).toBe(true);
  });
});

describe("WeixinAdapter integration", () => {
  it("processes long-poll messages through Chat and replies with cached context token", async () => {
    const sent: SendMessageReq[] = [];
    const inbound: WeixinMessage = {
      from_user_id: "u@im.wechat",
      message_id: 1,
      message_type: MessageType.USER,
      context_token: "ctx",
      create_time_ms: Date.now(),
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: "hi" } }],
    };
    const protocol = makeProtocol({
      getUpdates: vi.fn(
        async (): Promise<GetUpdatesResp> => ({
          ret: 0,
          msgs: [inbound],
          get_updates_buf: "cursor-2",
        }),
      ),
      sendMessage: vi.fn(async (body: SendMessageReq) => {
        sent.push(body);
        return {};
      }),
    });
    const { adapter, chat, state } = await createInitializedAdapter(protocol);
    let captured = "";
    chat.onDirectMessage(async (thread, message) => {
      captured = message.text;
      await thread.post("ack");
    });

    await adapter.pollOnce();

    expect(captured).toBe("hi");
    expect(await new WeixinRuntimeState(state, "acc@im.bot").getUpdatesBuf()).toBe("cursor-2");
    expect(
      await new WeixinRuntimeState(
        state,
        "acc@im.bot",
        crypto.createHash("sha256").update("tok").digest("hex"),
      ).getContextToken("u@im.wechat"),
    ).toBe("ctx");
    expect(sent).toHaveLength(1);
    expect(sent[0].msg?.context_token).toBe("ctx");
    expect(sent[0].msg?.item_list?.[0].text_item?.text).toBe("ack");

    await chat.shutdown();
  });

  it("does not persist the poll cursor before inbound messages are processed", async () => {
    const protocol = makeProtocol({
      getUpdates: vi.fn(
        async (): Promise<GetUpdatesResp> => ({
          ret: 0,
          msgs: [
            {
              from_user_id: "u@im.wechat",
              message_id: 1,
              item_list: [{ type: MessageItemType.TEXT, text_item: { text: "hi" } }],
            },
          ],
          get_updates_buf: "cursor-after-failed-message",
        }),
      ),
    });
    const { adapter, chat, state } = await createInitializedAdapter(protocol);
    const testAdapter = adapter as unknown as {
      processInbound(raw: WeixinMessage): Promise<void>;
    };
    testAdapter.processInbound = async () => {
      throw new Error("handler failed");
    };

    await expect(adapter.pollOnce()).rejects.toThrow("handler failed");
    expect(await new WeixinRuntimeState(state, "acc@im.bot").getUpdatesBuf()).toBe("");

    await chat.shutdown();
  });

  it("passes abort signals to long-poll requests", async () => {
    const controller = new AbortController();
    const getUpdates = vi.fn(async (): Promise<GetUpdatesResp> => ({ ret: 0, msgs: [] }));
    const protocol = makeProtocol({ getUpdates });
    const { adapter, chat } = await createInitializedAdapter(protocol);

    await adapter.pollOnce(controller.signal);

    expect(getUpdates).toHaveBeenCalledWith(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    await chat.shutdown();
  });

  it("rejects media before any network call, even with caption", async () => {
    const protocol = makeProtocol();
    const { adapter, chat } = await createInitializedAdapter(protocol);
    try {
      const thread = await adapter.openDM("u@im.wechat");
      await expect(
        adapter.postMessage(thread, {
          markdown: "caption",
          files: [{ data: Buffer.from("abc"), filename: "image.png" }],
        }),
      ).rejects.toThrow("media is disabled");
      expect(protocol.sendMessage).not.toHaveBeenCalled();
      expect(protocol.getUploadUrl).not.toHaveBeenCalled();
      const a = adapter.rehydrateAttachment({
        type: "file",
        url: "http://localhost",
        fetchMetadata: { encryptedQueryParam: "secret" },
      });
      expect(a.url).toBeUndefined();
      expect(a.fetchData).toBeUndefined();
    } finally {
      await chat.shutdown();
    }
  });
});

function incoming(id: number, text: string, extra: Partial<WeixinMessage> = {}): WeixinMessage {
  return {
    message_id: id,
    from_user_id: "u@im.wechat",
    to_user_id: "acc@im.bot",
    message_type: MessageType.USER,
    context_token: "ctx",
    item_list: [{ type: MessageItemType.TEXT, text_item: { text } }],
    ...extra,
  };
}

describe("reliable text transport", () => {
  it("two distinct messages in same DM through real Chat SDK, dedupes replay", async () => {
    const protocol = makeProtocol({
      getUpdates: vi.fn(async () => ({
        ret: 0,
        msgs: [incoming(1, "one"), incoming(2, "two"), incoming(1, "one")],
        get_updates_buf: "next",
      })),
    });
    const { adapter, chat } = await createInitializedAdapter(protocol);
    const seen: string[] = [];
    chat.onDirectMessage(async (_thread, message) => {
      seen.push(message.text);
      expect(message.raw).not.toHaveProperty("context_token", "ctx");
    });
    try {
      await adapter.pollOnce();
      await adapter.pollOnce();
      expect(seen).toEqual(["one", "two"]);
    } finally {
      await chat.shutdown();
    }
  });

  it("receipt failure prevents cursor commit; reconnect replays only unreceived event", async () => {
    const state = createMemoryState();
    const captured: string[] = [];
    let fail = true;
    const receipt: NonNullable<WeixinAdapterConfig["durableInbound"]> = async ({ message }) => {
      if (message.text === "two" && fail) throw new Error("inbox failed");
      captured.push(message.text);
    };
    const protocol = makeProtocol({
      getUpdates: vi.fn(async () => ({
        ret: 0,
        msgs: [incoming(1, "one"), incoming(2, "two")],
        get_updates_buf: "next",
      })),
    });
    const first = await createInitializedAdapter(protocol, { durableInbound: receipt }, state);
    try {
      await expect(first.adapter.pollOnce()).rejects.toThrow("inbox failed");
      expect(await new WeixinRuntimeState(state, "acc@im.bot").getUpdatesBuf()).toBe("");
    } finally {
      await first.adapter.disconnect();
    }
    fail = false;
    const second = await createInitializedAdapter(protocol, { durableInbound: receipt }, state);
    try {
      await second.adapter.pollOnce();
      expect(captured).toEqual(["one", "two"]);
      expect(await new WeixinRuntimeState(state, "acc@im.bot").getUpdatesBuf()).toBe("next");
    } finally {
      await second.chat.shutdown();
    }
  });

  it("filters bot echoes, other recipients, group messages and non-owner before caching context", async () => {
    const protocol = makeProtocol({
      getUpdates: vi.fn(async () => ({
        ret: 0,
        msgs: [
          incoming(1, "echo", { message_type: MessageType.BOT }),
          incoming(2, "other", { to_user_id: "other" }),
          incoming(3, "group", { group_id: "group" }),
          incoming(4, "other user", { from_user_id: "other" }),
          incoming(5, "good"),
        ],
      })),
    });
    const receipt = vi.fn(async () => undefined);
    const { adapter, chat, state } = await createInitializedAdapter(protocol, {
      ownerId: "u@im.wechat",
      durableInbound: receipt,
    });
    try {
      await adapter.pollOnce();
      expect(receipt).toHaveBeenCalledTimes(1);
      const rstate = new WeixinRuntimeState(
        state,
        "acc@im.bot",
        crypto.createHash("sha256").update("tok").digest("hex"),
      );
      expect(await rstate.getContextToken("other")).toBeUndefined();
      await expect(adapter.openDM("other")).rejects.toThrow("not authorized");
      const wrong = adapter.encodeThreadId({ accountId: "other", userId: "u@im.wechat" });
      await expect(adapter.startTyping(wrong)).rejects.toThrow("different account");
    } finally {
      await chat.shutdown();
    }
  });

  it("refuses no-context send and sends long text in order with stable IDs", async () => {
    const sent: SendMessageReq[] = [];
    const protocol = makeProtocol({
      getUpdates: vi.fn(async () => ({ ret: 0, msgs: [incoming(1, "hi")] })),
      sendMessage: vi.fn(async (body) => {
        sent.push(body);
        return {};
      }),
    });
    const { adapter, chat } = await createInitializedAdapter(protocol);
    try {
      const thread = await adapter.openDM("u@im.wechat");
      await expect(adapter.postText(thread, "early")).rejects.toThrow(
        "No valid conversation context",
      );
      await adapter.pollOnce();
      const long = "a".repeat(3999) + "😀" + "z";
      await adapter.postText(thread, long, { sendId: "stable" });
      await adapter.postText(thread, long, { sendId: "stable" });
      expect(sent.map((b) => b.msg?.item_list?.[0].text_item?.text)).toEqual([
        "a".repeat(3999),
        "😀z",
      ]);
      expect(new Set(sent.map((b) => b.msg?.client_id)).size).toBe(2);
      await expect(adapter.postText(thread, "different", { sendId: "stable" })).rejects.toThrow(
        "different content",
      );
    } finally {
      await chat.shutdown();
    }
  });

  it("unknown send outcome is not blindly retried with same ID", async () => {
    const protocol = makeProtocol({
      getUpdates: vi.fn(async () => ({ ret: 0, msgs: [incoming(1, "hi")] })),
      sendMessage: vi.fn(async () => {
        throw new Error("timeout");
      }),
    });
    const { adapter, chat } = await createInitializedAdapter(protocol);
    try {
      await adapter.pollOnce();
      const thread = await adapter.openDM("u@im.wechat");
      for (let i = 0; i < 2; i++)
        await expect(adapter.postText(thread, "reply", { sendId: "stable" })).rejects.toMatchObject(
          { outcome: "uncertain", acceptedSegments: 0 },
        );
      expect(protocol.sendMessage).toHaveBeenCalledTimes(1);
    } finally {
      await chat.shutdown();
    }
  });

  it("stale token pauses all future polls and sends", async () => {
    const protocol = makeProtocol({
      getUpdates: vi.fn(async () => ({ ret: -14, errmsg: "sensitive" })),
    });
    const { adapter, chat } = await createInitializedAdapter(protocol);
    try {
      await expect(adapter.pollOnce()).rejects.toThrow("session stale");
      expect(adapter.getConnectionState().status).toBe("reauthorization-required");
      await expect(adapter.pollOnce()).rejects.toThrow("session stale");
      const thread = await adapter.openDM("u@im.wechat");
      await expect(adapter.postText(thread, "reply")).rejects.toThrow("session stale");
      expect(protocol.getUpdates).toHaveBeenCalledTimes(1);
      expect(protocol.sendMessage).not.toHaveBeenCalled();
    } finally {
      await chat.shutdown();
    }
  });

  it("single live poll; disconnect aborts and never advances cursor", async () => {
    let started!: () => void;
    const waiting = new Promise<void>((r) => {
      started = r;
    });
    const protocol = makeProtocol({
      getUpdates: vi.fn(async (opts) => {
        started();
        await new Promise<void>((_, reject) =>
          opts.signal!.addEventListener("abort", () => reject(opts.signal!.reason), { once: true }),
        );
        return { ret: 0 };
      }),
    });
    const { adapter, chat, state } = await createInitializedAdapter(protocol);
    const poll = adapter.pollOnce();
    const checked = expect(poll).rejects.toThrow();
    await waiting;
    await expect(adapter.pollOnce()).rejects.toThrow("already running");
    await adapter.disconnect();
    await checked;
    expect(await new WeixinRuntimeState(state, "acc@im.bot").getUpdatesBuf()).toBe("");
    await chat.shutdown();
  });
  it("lifetime shared lease cannot be bypassed by a second connection", async () => {
    const state = createMemoryState();
    await state.connect();
    const runtime = new WeixinRuntimeState(state, "acc@im.bot");
    const lease = await runtime.acquirePollLock();
    expect(lease).not.toBeNull();
    await expect(createInitializedAdapter(makeProtocol(), {}, state)).rejects.toThrow(
      "Another connection holds",
    );
    await runtime.releasePollLock(lease!);
    const { chat } = await createInitializedAdapter(makeProtocol(), {}, state);
    await chat.shutdown();
  });

  it("disconnect coalesces, release failure does not strand process ownership", async () => {
    const state = createMemoryState();
    const { adapter, chat } = await createInitializedAdapter(makeProtocol(), {}, state);
    const release = vi.spyOn(state, "releaseLock").mockRejectedValueOnce(new Error("backend down"));
    await Promise.all([adapter.disconnect(), adapter.disconnect()]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(adapter.getConnectionState().status).toBe("disconnected");
    // New backend models the failed previous backend remaining unavailable. Process ownership is released.
    const other = await createInitializedAdapter(makeProtocol());
    await other.chat.shutdown();
    await chat.shutdown();
  });

  it("background polling sends lifecycle notifications and stops cleanly", async () => {
    const protocol = makeProtocol();
    const { adapter, chat } = await createInitializedAdapter(protocol, {
      polling: { enabled: true },
    });
    await vi.waitFor(() => expect(protocol.getUpdates).toHaveBeenCalledTimes(1));
    await Promise.all([adapter.disconnect(), adapter.disconnect()]);
    expect(protocol.notifyStart).toHaveBeenCalledTimes(1);
    expect(protocol.notifyStop).toHaveBeenCalledTimes(1);
    await chat.shutdown();
  });

  it("new credential can reconnect without inheriting stale old token pause/context", async () => {
    const state = createMemoryState();
    const protocol = makeProtocol({ getUpdates: vi.fn(async () => ({ ret: -14 })) });
    const first = await createInitializedAdapter(protocol, {}, state);
    await expect(first.adapter.pollOnce()).rejects.toThrow("session stale");
    await first.adapter.disconnect();
    const fresh = makeProtocol({
      getUpdates: vi.fn(async () => ({ ret: 0, msgs: [incoming(1, "fresh")] })),
    });
    const second = await createInitializedAdapter(fresh, { token: "new-token" }, state);
    try {
      await second.adapter.pollOnce();
      expect(second.adapter.getConnectionState().status).toBe("connected");
    } finally {
      await second.chat.shutdown();
    }
  });

  it("expired stale pause followed by network failure retries with bounded delay", async () => {
    vi.useFakeTimers();
    let first = true;
    const protocol = makeProtocol({
      getUpdates: vi.fn(async () => {
        if (first) {
          first = false;
          return { ret: -14 };
        }
        throw new Error("network unavailable");
      }),
    });
    const initialized = await createInitializedAdapter(protocol, {
      polling: { enabled: true, retryDelayMs: 1000 },
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(initialized.adapter.getConnectionState().status).toBe("reauthorization-required");
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(initialized.adapter.getConnectionState().status).toBe("retrying");
      expect(protocol.getUpdates).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(999);
      expect(protocol.getUpdates).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(protocol.getUpdates).toHaveBeenCalledTimes(3);
    } finally {
      await initialized.chat.shutdown();
      vi.useRealTimers();
    }
  });
});

describe("DM isolation and recovery", () => {
  it("real SDK channel history returns only the one peer, with no duplicate messages", async () => {
    const users = ["a@im.wechat", "b@im.wechat"];
    const protocol = makeProtocol({ getUpdates: async () => ({
      msgs: users.map((user, i) => incoming(i+1, user, { from_user_id: user })),
    }) });
    const { adapter, chat } = await createInitializedAdapter(protocol);
    chat.onDirectMessage(async () => {});
    try {
      await adapter.pollOnce();
      for (const user of users) {
        const threadId = await adapter.openDM(user);
        const channel = adapter.channelIdFromThreadId(threadId);
        expect((await adapter.fetchThread(threadId)).channelId).toBe(channel);
        expect((await chat.history.channel.listMessages(channel)).messages.map(m => m.text)).toEqual([user]);
      }
    } finally { await chat.shutdown(); }
  });

  it("delivers item-level identities once, skips malformed entries without blocking later DMs", async () => {
    const itemOnly = incoming(1, "ignored", {
      message_id: " ",
      item_list: [{type: MessageItemType.TEXT, text_item: {text: "first"}},
        {type: MessageItemType.TEXT, msg_id: "item-01", text_item: {text: "second"}}],
    });
    const protocol = makeProtocol({getUpdates: async () => ({
      msgs: [incoming(0, "no identity", {message_id: undefined}), itemOnly, incoming(2, "normal")],
      get_updates_buf: "after",
    })});
    const ids: string[] = [];
    const { adapter, chat, state } = await createInitializedAdapter(protocol, {
      durableInbound: async ({eventId, message}) => {
        expect(message.id).toBe(eventId);
        ids.push(eventId);
      },
    });
    try {
      await adapter.pollOnce();
      await adapter.pollOnce();
      expect(new Set(ids).size).toBe(2);
      expect(ids).toHaveLength(2);
      expect(await new WeixinRuntimeState(state, "acc@im.bot").getUpdatesBuf()).toBe("after");
    } finally { await chat.shutdown(); }
  });

  it("retries a transient failure reading cooldown before the first poll", async () => {
    const state = createMemoryState();
    vi.spyOn(state, "get").mockRejectedValueOnce(new Error("temporary state failure"));
    const protocol = makeProtocol();
    const states: string[] = [];
    const { chat } = await createInitializedAdapter(protocol, {
      polling: {enabled: true, retryDelayMs: 100},
      onConnectionState: ({status}) => states.push(status),
    }, state);
    try {
      await vi.waitFor(() => expect(states).toContain("connected"));
      expect(states).toContain("retrying");
      expect(protocol.notifyStart).toHaveBeenCalledTimes(1);
    } finally { await chat.shutdown(); }
  });
});

it("does not replay ordinary SDK handler on uncertain reply, even after reconnect", async () => {
  const state = createMemoryState();
  const protocol = makeProtocol({
    getUpdates: async () => ({ msgs: [incoming(1, "hello")], get_updates_buf: "next" }),
    sendMessage: vi.fn(async () => { throw new Error("timeout after submit"); }),
  });
  let calls = 0;
  for (let run = 0; run < 2; run++) {
    const { adapter, chat } = await createInitializedAdapter(protocol, {}, state);
    chat.onDirectMessage(async (thread) => {
      calls++;
      await thread.post("ack");
    });
    try {
      await adapter.pollOnce();
      await adapter.pollOnce();
      expect(await new WeixinRuntimeState(state, "acc@im.bot").getUpdatesBuf()).toBe("next");
    } finally { await chat.shutdown(); }
  }
  expect(calls).toBe(1);
  expect(protocol.sendMessage).toHaveBeenCalledTimes(1);
});
