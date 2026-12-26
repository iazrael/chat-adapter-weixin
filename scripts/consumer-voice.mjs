// Run from a tarball-only host install. Absence of optional WASM must not
// break import or relabel original SILK; installation changes actual bytes.
import { readFile } from "node:fs/promises";
import { createCipheriv } from "node:crypto";
import assert from "node:assert/strict";
import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createWeixinAdapter } from "@azrael/chat-adapter-weixin";
const original = await readFile(new URL("./synthetic.silk", import.meta.url));
const key = Buffer.alloc(16, 2),
  cipher = createCipheriv("aes-128-ecb", key, null);
const encrypted = Buffer.concat([cipher.update(original), cipher.final()]);
let result;
let fetchCount = 0;
const adapter = createWeixinAdapter({
  token: "synthetic",
  accountId: "fixture",
  ownerId: "peer",
  polling: { enabled: false },
  mediaEnabled: true,
  voiceFormat: "wav",
  durableInbound: async ({ message }) => {
    result = message.attachments[0];
    assert.ok(result);
  },
  fetchFn: async (url) => {
    if (new URL(url).pathname === "/ilink/bot/getupdates")
      return Response.json({
        get_updates_buf: "1",
        msgs: [
          {
            message_id: "voice",
            from_user_id: "peer",
            message_type: 1,
            item_list: [
              {
                type: 3,
                voice_item: {
                  encode_type: 6,
                  media: { encrypt_query_param: "fixture", aes_key: key.toString("base64") },
                },
              },
            ],
          },
        ],
      });
    fetchCount++;
    assert.equal(new URL(url).hostname, "novac2c.cdn.weixin.qq.com");
    return new Response(encrypted);
  },
});
const chat = new Chat({
  userName: "fixture",
  state: createMemoryState(),
  adapters: { weixin: adapter },
  logger: "silent",
});
try {
  await chat.initialize();
  await adapter.pollOnce();
  const expectWav = process.argv[2] === "with-codec";
  const b = await result.fetchData();
  assert.equal(fetchCount, 1);
  assert.equal(result.mimeType, expectWav ? "audio/wav" : "audio/silk");
  if (expectWav) {
    assert.equal(b.toString("ascii", 0, 4), "RIFF");
    assert.equal(b.readUInt32LE(24), 24000);
  } else assert.deepEqual(b, original);
} finally {
  await adapter.disconnect();
}
