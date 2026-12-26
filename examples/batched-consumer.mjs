// No Internet, credentials, or personal data. The only network adapter below
// returns a local fixture. The host commits its own inbox before returning.
// With a real deployment use a private DB/state backend and real binding ACL.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createWeixinAdapter, WeixinBatchInbox } from "@azrael/chat-adapter-weixin";

const dir = await mkdtemp(join(tmpdir(), "weixin-batch-fixture-")),
  path = join(dir, "inbox.db");
const accountId = "fixture",
  ownerId = "authorized",
  state = createMemoryState();
const raw = (i, text) => ({
  message_id: String(i),
  from_user_id: ownerId,
  to_user_id: accountId,
  message_type: 1,
  item_list: [{ type: 1, text_item: { text } }],
});
const fetchFn = async (url) => {
  assert.equal(new URL(url).pathname, "/ilink/bot/getupdates");
  return Response.json({ get_updates_buf: "s1", msgs: [raw(1, "first"), raw(2, "second")] });
};
let now = 100;
try {
  for (const restart of [false, true]) {
    const db = new DatabaseSync(path);
    if (process.platform !== "win32") await chmod(path, 0o600);
    db.exec("CREATE TABLE IF NOT EXISTS host_delivery(id TEXT PRIMARY KEY, messages TEXT NOT NULL)");
    const inbox = new WeixinBatchInbox({
      db,
      accountId,
      clock: () => now,
      // Immutable binding generation; revoke/rotate if the actual owner changes.
      bindingFor: (thread) =>
        thread === adapter.encodeThreadId({ accountId, userId: ownerId }) ? "binding-1" : null,
      receive: async (batch) => {
        // Not an external action! This is a local idempotent durable transfer.
        await batch.assertAuthorized();
        db.prepare("INSERT INTO host_delivery VALUES(?,?) ON CONFLICT(id) DO NOTHING").run(
          batch.id,
          JSON.stringify(batch.events.map((e) => e.text)),
        );
      },
    });
    const adapter = createWeixinAdapter({
      accountId,
      ownerId,
      token: "synthetic-not-a-credential",
      polling: { enabled: false },
      fetchFn,
      messageBatching: inbox,
    });
    const chat = new Chat({
      userName: "fixture",
      state,
      adapters: { weixin: adapter },
      logger: "silent",
    });
    await chat.initialize();
    try {
      await adapter.pollOnce();
      if (restart) now += 2001;
      await inbox.flushDue();
      const rows = db.prepare("SELECT messages FROM host_delivery").all();
      assert.deepEqual(
        rows.map((r) => JSON.parse(r.messages)),
        restart ? [["first", "second"]] : [],
      );
    } finally {
      await adapter.disconnect();
      db.close();
    }
  }
  console.log("Durable aggregate consumer: one envelope for two original events after SQLite reopen.");
} finally {
  await rm(dir, { recursive: true, force: true });
}
