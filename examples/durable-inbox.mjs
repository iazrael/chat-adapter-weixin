// Inject a host-owned SQLite connection. Place its DB in your private app data directory.
// This example records text, not credentials, context tokens, PINs, QR URLs or raw payloads.
// Keep the SQLite file and its sidecars private; choose a retention policy before going live.
export function createDurableReceipt(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS weixin_inbox (
    account_id TEXT NOT NULL, event_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
    PRIMARY KEY(account_id, event_id)
  )`);
  const accept = db.prepare(`INSERT INTO weixin_inbox(account_id,event_id,thread_id,body)
    VALUES(?,?,?,?) ON CONFLICT(account_id,event_id) DO NOTHING`);
  return async ({ accountId, eventId, threadId, message }) => {
    // One autocommit statement: both a new row and an existing row are durable receipts.
    // Never launch the Agent here. A separate worker claims pending rows and owns its outbox.
    accept.run(accountId, eventId, threadId, message.text);
  };
}
