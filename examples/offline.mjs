// Run the packaged adapter and actual Chat SDK through a private text round trip.
// Only the HTTP transport is replaced. No real endpoint or credentials are used.
import assert from "node:assert/strict";
import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createWeixinAdapter, encodeThreadId, decodeThreadId } from "@iazrael/chat-adapter-weixin";

const accountId = "fixture@im.bot",
  userId = "peer@im.wechat";
const seen = [],
  sent = [];
const fetchFn = async (url, init) => {
  const path = new URL(url).pathname;
  assert.equal(init.redirect, "error");
  assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-only");
  const body = JSON.parse(init.body);
  if (path === "/ilink/bot/getupdates")
    return Response.json({
      get_updates_buf: "fixture-cursor",
      msgs: [
        {
          message_id: "18446744073709551604",
          from_user_id: userId,
          to_user_id: accountId,
          message_type: 1,
          message_state: 2,
          context_token: "fixture-context",
          item_list: [{ type: 1, text_item: { text: "你好" } }],
        },
      ],
    });
  assert.equal(path, "/ilink/bot/sendmessage");
  sent.push(body.msg);
  return Response.json({ ret: 0, message_id: "18446744073709551605" });
};
const adapter = createWeixinAdapter({
  accountId,
  ownerId: userId,
  token: "fixture-only",
  fetchFn,
  polling: { enabled: false },
});
const bot = new Chat({
  userName: "fixture",
  adapters: { weixin: adapter },
  state: createMemoryState(),
  logger: "silent",
});
bot.onDirectMessage(async (thread, message) => {
  assert.equal(message.text, "你好");
  assert.equal(message.raw.context_token, undefined);
  seen.push(message.id);
  await thread.post("收到");
});
await bot.initialize();
try {
  assert.deepEqual(decodeThreadId(encodeThreadId({ accountId, userId })), { accountId, userId });
  await adapter.pollOnce();
  await adapter.pollOnce(); // replay must not dispatch twice
  assert.equal(seen.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to_user_id, userId);
  assert.equal(sent[0].context_token, "fixture-context");
  assert.equal(sent[0].item_list[0].text_item.text, "收到");
  console.log(
    "Packaged adapter: private text -> Chat handler -> reply, replay suppressed (offline).",
  );
} finally {
  await adapter.disconnect();
}
