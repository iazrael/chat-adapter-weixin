import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { DatabaseSync } from "node:sqlite";
import { WeixinAdapter, WeixinBatchInbox } from "@azrael/chat-adapter-weixin";
import assert from "node:assert/strict";
let binding = "v1",
  msgId = "1",
  release,
  started;
const waitStart = new Promise((r) => (started = r)),
  hold = new Promise((r) => (release = r));
let sent = [],
  uploads = 0,
  typing = 0;
const protocolClient = {
  async getUploadUrl() {
    uploads++;
    return { upload_full_url: "unused" };
  },
  async getConfig() {
    typing++;
    return { typing_ticket: "fixture" };
  },
  async getUpdates() {
    return {
      get_updates_buf: "ok" + msgId,
      msgs: [
        {
          message_id: msgId,
          from_user_id: "peer",
          to_user_id: "bot",
          context_token: binding + "-context",
          message_type: 1,
          item_list: [{ type: 1, text_item: { text: "initial" } }],
        },
      ],
    };
  },
  async sendMessage({ msg }) {
    sent.push([msg.item_list[0].text_item.text, msg.context_token]);
    if (sent.length === 1) {
      started();
      await hold;
    }
    return { message_id: "id" + sent.length };
  },
};
const db = new DatabaseSync(":memory:");
const inbox = new WeixinBatchInbox({
  accountId: "bot",
  db,
  bindingFor: () => binding,
  receive: async () => {},
});
const adapter = new WeixinAdapter({
  accountId: "bot",
  token: "fixture",
  ownerId: "peer",
  polling: { enabled: false },
  messageBatching: inbox,
  orderedSending: {},
  mediaEnabled: true,
  protocolClient,
});
const chat = new Chat({
  adapters: { weixin: adapter },
  state: createMemoryState(),
  userName: "fixture",
  logger: "silent",
});
await chat.initialize();
try {
  const tid = await adapter.openDM("peer");
  await adapter.pollOnce();
  const a = adapter.postText(tid, "block", { sendId: "block" });
  await waitStart;
  const b = adapter.postOrdered(tid, [{ text: "OLD QUEUED CONTENT" }], { sendId: "old-queued" });
  const c = adapter.postText(tid, "other stale", { sendId: "other-old" });
  const d = adapter.postMedia(
    tid,
    { filename: "stale.txt", data: Buffer.from("private") },
    { sendId: "old-file" },
  );
  const e = adapter.startTyping(tid);
  // All four requests were admitted synchronously in v1; no timer necessary.
  binding = "v2";
  msgId = "2";
  await adapter.pollOnce();
  release();
  const results = await Promise.allSettled([a, b, c, d, e]);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], ["block", "v1-context"]);
  assert.ok(results.slice(1).every((r) => r.status === "rejected"));
  assert.equal(uploads, 0);
  assert.equal(typing, 0);
  await adapter.postText(tid, "new content", { sendId: "new-v2" });
  assert.deepEqual(sent[1], ["new content", "v2-context"]);
  console.log("Binding handoff: all four stale queue entries refused, new binding succeeds.");
} finally {
  await adapter.disconnect();
  db.close();
}
