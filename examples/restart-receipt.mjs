// Simulate a crash after the host has durably stored a message but before the
// adapter saved its cursor. Reopen a real SQLite file; no real credentials/network.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createWeixinAdapter } from "@iazrael/chat-adapter-weixin";
import { createDurableReceipt } from "./durable-inbox.mjs";
const dir = await mkdtemp(join(tmpdir(), "weixin-fixture-"));
const file = join(dir, "inbox.sqlite");
let first = true;
async function run(restarted) {
  const db = new DatabaseSync(file);
  const receive = createDurableReceipt(db);
  const adapter = createWeixinAdapter({
    accountId: "fixture",
    ownerId: "fixture-peer",
    token: "fixture-only",
    polling: { enabled: false },
    fetchFn: async (url) => {
      assert.equal(new URL(url).pathname, "/ilink/bot/getupdates");
      return Response.json({
        get_updates_buf: "next",
        msgs: [
          {
            message_id: "9007199254740993",
            from_user_id: "fixture-peer",
            to_user_id: "fixture",
            message_type: 1,
            item_list: [{ type: 1, text_item: { text: "first" } }],
          },
          {
            message_id: "9007199254740994",
            from_user_id: "fixture-peer",
            to_user_id: "fixture",
            message_type: 1,
            item_list: [{ type: 1, text_item: { text: "second" } }],
          },
        ],
      });
    },
    durableInbound: async (event) => {
      await receive(event);
      if (first) {
        first = false;
        throw Error("injected crash after durable insert");
      }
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
    if (!restarted) await assert.rejects(adapter.pollOnce(), /injected crash/);
    else {
      await adapter.pollOnce();
      assert.deepEqual(
        db
          .prepare("SELECT body FROM weixin_inbox ORDER BY rowid")
          .all()
          .map((x) => x.body),
        ["first", "second"],
      );
    }
  } finally {
    await adapter.disconnect();
    db.close();
  }
}
try {
  await run(false);
  await run(true);
  console.log("Reopened SQLite inbox: two distinct messages, no duplicate after replay.");
} finally {
  await rm(dir, { recursive: true, force: true });
}
