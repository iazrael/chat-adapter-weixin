// Runs only in the temporary consumer project created by check-package.mjs.
// Real installed artifact/Chat SDK; all network responses are local fixtures.
import assert from "node:assert/strict";
import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createWeixinAdapter, encodeThreadId, WeixinSendError } from "@iazrael/chat-adapter-weixin";

let revoked = false, sends = 0;
const receipts = [];
const adapter = createWeixinAdapter({
  accountId: "fixture", ownerId: "owner", token: "synthetic", polling: { enabled: false },
  durableInbound: async ({eventId, message}) => receipts.push([eventId, message.author.userId]),
  fetchFn: async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/ilink/bot/getupdates") return Response.json(revoked ? {ret: -14} : {
      get_updates_buf:"cursor", msgs:["stranger", "owner"].map((from_user_id,i) => ({
        from_user_id, to_user_id:"fixture", message_id:i+1, message_type:1,
        item_list:[{type:1,text_item:{text:"fixture"}}], context_token:"synthetic",
      }))});
    assert.equal(path, "/ilink/bot/sendmessage");
    assert.equal(JSON.parse(init.body).msg.to_user_id, "owner");
    sends++;
    throw new TypeError("synthetic lost reply");
  },
});
const chat = new Chat({userName:"fixture", adapters:{weixin:adapter}, state:createMemoryState(), logger:"silent"});
await chat.initialize();
try {
  await adapter.pollOnce();
  assert.deepEqual(receipts.map(row => row[1]), ["owner"]);
  const thread = encodeThreadId({accountId:"fixture",userId:"owner"});
  for (let n = 0; n < 2; n++) await assert.rejects(adapter.postText(thread, "reply", {sendId:"outbox-1"}),
    e => e instanceof WeixinSendError && e.outcome === "uncertain");
  assert.equal(sends, 1);
  revoked = true;
  await assert.rejects(adapter.pollOnce());
  assert.equal(adapter.getConnectionState().status, "reauthorization-required");
  await assert.rejects(adapter.postText(thread, "reply", {sendId:"outbox-2"}));
  assert.equal(sends, 1);
} finally { await adapter.disconnect(); await chat.shutdown(); }
