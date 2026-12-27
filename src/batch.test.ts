import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { WeixinBatchInbox, type WeixinInboundBatch } from "./batch.js";
import { encodeThreadId } from "./thread-id.js";
import { WeixinMediaError } from "./media.js";
const a = encodeThreadId({ accountId: "bot", userId: "a" }),
  b = encodeThreadId({ accountId: "bot", userId: "b" });
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fixture({ inMemory = false } = {}) {
  const path = inMemory
    ? ":memory:"
    : (() => {
        const dir = mkdtempSync(join(tmpdir(), "wx-batch-test-"));
        dirs.push(dir);
        return join(dir, "batch.db");
      })();
  let db = new DatabaseSync(path),
    now = 0,
    binding: string | null = "v1";
  const delivered: WeixinInboundBatch[] = [];
  const receive = vi.fn(async (batch: WeixinInboundBatch) => {
    delivered.push(batch);
  });
  const make = () =>
    new WeixinBatchInbox({ db, accountId: "bot", bindingFor: () => binding, clock: () => now, receive });
  const connect = (inbox: WeixinBatchInbox) =>
    inbox.start({
      credentialScope: "credential-test",
      assertActive: async () => {},
      signal: new AbortController().signal,
    });
  return {
    make,
    connect,
    receive,
    delivered,
    t: (n: number) => {
      now = n;
    },
    bind: (s: string | null) => {
      binding = s;
    },
    close: () => db.close(),
    reopen: () => {
      if (inMemory) throw new Error("Restart requires a disk-backed fixture");
      db.close();
      db = new DatabaseSync(path);
    },
  };
}
test("T/I/I/T real SQLite restart; stable IDs, replay no download, bytes read scoped", async () => {
  const f = fixture(),
    image = vi.fn(async () => Buffer.from("image"));
  let q = f.make();
  await f.connect(q);
  await q.ingest({ threadId: a, eventId: "1", text: "a", attachments: [] });
  await q.ingest({
    threadId: a,
    eventId: "2",
    text: "",
    attachments: [{ type: "image", fetchData: image }],
  });
  await q.stop();
  f.reopen();
  q = f.make();
  await f.connect(q);
  await q.ingest({
    threadId: a,
    eventId: "2",
    text: "",
    attachments: [{ type: "image", fetchData: image }],
  });
  await q.ingest({
    threadId: a,
    eventId: "3",
    text: "",
    attachments: [{ type: "image", fetchData: image }],
  });
  await q.ingest({ threadId: a, eventId: "4", text: "b", attachments: [] });
  f.t(1999);
  await q.flushDue();
  expect(f.receive).not.toHaveBeenCalled();
  f.t(2000);
  await q.flushDue();
  expect(f.delivered[0].events.map((e) => e.eventId)).toEqual(["1", "2", "3", "4"]);
  expect(image).toHaveBeenCalledTimes(2);
  const ref = f.delivered[0].events[1].attachments[0].ref!;
  expect(await q.readAttachment(a, ref)).toEqual(Buffer.from("image"));
  await expect(q.readAttachment(b, ref)).rejects.toThrow();
  f.bind("v2");
  await expect(q.readAttachment(a, ref)).rejects.toThrow();
  await q.stop();
  f.close();
});
test("max wait, full count and slash-command boundaries preserve order", async () => {
  const f = fixture(),
    q = f.make();
  await f.connect(q);
  for (let i = 0; i < 6; i++) {
    f.t(i * 1500);
    await q.ingest({ threadId: a, eventId: String(i), text: "hi", attachments: [] });
  }
  f.t(8000);
  await q.flushDue();
  expect(f.delivered[0].events).toHaveLength(6);
  for (let i = 6; i < 16; i++)
    await q.ingest({ threadId: a, eventId: String(i), text: "hi", attachments: [] });
  await q.flushDue();
  expect(f.delivered[1].events).toHaveLength(10);
  await q.ingest({ threadId: a, eventId: "before", text: "hi", attachments: [] });
  await q.ingest({ threadId: a, eventId: "cmd", text: "/cancel", attachments: [] });
  await q.ingest({ threadId: a, eventId: "after", text: "hi", attachments: [] });
  await q.flushDue();
  expect(f.delivered.slice(2).map((x) => x.events.map((e) => e.eventId))).toEqual([["before"], ["cmd"]]);
  f.t(10000);
  await q.flushDue();
  expect(f.delivered[4].events[0].eventId).toBe("after");
  await q.stop();
  f.close();
});
test("durable callback failure retries same sealed id; permanent attachment failure explicit and transient failure blocks", async () => {
  const f = fixture(),
    q = f.make();
  await f.connect(q);
  const failure = vi.fn(async () => {
    throw new WeixinMediaError("retryable", "download");
  });
  await expect(
    q.ingest({
      threadId: a,
      eventId: "retry",
      text: "x",
      attachments: [{ type: "image", fetchData: failure }],
    }),
  ).rejects.toThrow();
  const permanent = vi.fn(async () => {
    throw new WeixinMediaError("permanent", "invalid");
  });
  await q.ingest({
    threadId: a,
    eventId: "retry",
    text: "x",
    attachments: [{ type: "image", fetchData: permanent }],
  });
  let id: string | undefined;
  f.receive.mockImplementationOnce(async (x) => {
    id = x.id;
    throw Error("after host commit");
  });
  f.t(2000);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await q.flushDue();
    expect(warn.mock.calls).toEqual([["Weixin batch delivery failed; retry scheduled"]]);
  } finally {
    warn.mockRestore();
  }
  expect(f.receive).toHaveBeenCalledTimes(1);
  f.t(3000);
  await q.flushDue();
  expect(f.delivered[0].id).toBe(id);
  expect(f.delivered[0].events[0].attachments[0].status).toBe("failed");
  await q.stop();
  f.close();
});
test("rebind prevents old data delivery and redelivery, revocation prevents download", async () => {
  const f = fixture(),
    q = f.make();
  await f.connect(q);
  const image = vi.fn(async () => Buffer.from("img"));
  await q.ingest({
    threadId: a,
    eventId: "old",
    text: "",
    attachments: [{ type: "image", fetchData: image }],
  });
  f.bind("v2");
  await q.ingest({
    threadId: a,
    eventId: "old",
    text: "",
    attachments: [{ type: "image", fetchData: image }],
  });
  f.bind(null);
  await q.ingest({
    threadId: a,
    eventId: "revoked",
    text: "",
    attachments: [{ type: "image", fetchData: image }],
  });
  f.t(3000);
  await q.flushDue();
  expect(f.delivered).toHaveLength(0);
  expect(image).toHaveBeenCalledTimes(1);
  await q.stop();
  f.close();
});
test("source lookup scoped, same DM partial quotes resolved without body injection; purge preserves tombstone", async () => {
  const f = fixture(),
    q = f.make();
  await f.connect(q);
  await q.ingest({
    threadId: a,
    eventId: "original",
    sourceId: "90071992547409930",
    text: "secret hello world",
    attachments: [],
  });
  const ref = {
    itemIndex: 0,
    sourceId: "90071992547409930",
    text: "preview",
    partial: { start: "hello", end: "world", startindex: 0, endindex: 0, quotemd5: "" },
  };
  await q.ingest({ threadId: b, eventId: "other", text: "reply", attachments: [], references: [ref] });
  await q.ingest({ threadId: a, eventId: "same", text: "reply", attachments: [], references: [ref] });
  await q.ingest({
    threadId: a,
    eventId: "mismatch",
    text: "reply",
    attachments: [],
    references: [{ ...ref, partial: { ...ref.partial, quotemd5: "f".repeat(32) } }],
  });
  f.t(2000);
  await q.flushDue();
  expect(f.delivered.find((x) => x.threadId === a)?.events[1].references[0].text).toBe("hello world");
  expect(f.delivered.find((x) => x.threadId === a)?.events[2].references[0].text).toBe("preview");
  expect(f.delivered.find((x) => x.threadId === b)?.events[0].references[0].text).toBe("preview");
  expect(q.purgeTerminal(2000)).toBe(2);
  expect(await q.ingest({ threadId: a, eventId: "original", text: "new", attachments: [] })).toBe(
    "duplicate",
  );
  expect(await q.resolveReference(a, "90071992547409930")).toBeNull();
  await q.stop();
  f.close();
});
test("attachment prepare and replay do not repeat, limit and corrupt bytes fail closed", async () => {
  const f = fixture(),
    q = f.make();
  await f.connect(q);
  const prep = vi.fn(async (x: import("chat").Attachment) => x);
  const load = vi.fn(async () => Buffer.alloc(9 * 1024 * 1024));
  const input = {
    threadId: a,
    eventId: "oversized",
    text: "body",
    attachments: [{ type: "image" as const, fetchData: load }],
    prepareAttachment: prep,
  };
  await q.ingest(input);
  await q.ingest(input);
  f.t(2000);
  await q.flushDue();
  expect(prep).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledTimes(1);
  expect(f.delivered[0].events[0].attachments[0]).toMatchObject({
    status: "failed",
    code: "attachment-permanent-failure",
  });
  await q.stop();
  f.close();
});
test("event+blob commit rollback leaves no reference; retry same raw id writes once", async () => {
  const f = fixture();
  let fail = true,
    db = new DatabaseSync(":memory:");
  const q = new WeixinBatchInbox({
    db,
    accountId: "bot",
    bindingFor: () => "v1",
    clock: () => 0,
    receive: f.receive,
    blobStore: {
      put(db, ref, bytes) {
        db.prepare("INSERT INTO wx_batch_blobs(ref,bytes)VALUES(?,?)").run(ref, bytes);
        if (fail) throw Error("injected write failure");
      },
      get() {
        return undefined;
      },
      remove() {},
    },
  });
  await f.connect(q);
  const input = {
    threadId: a,
    eventId: "atomic",
    text: "",
    attachments: [{ type: "image" as const, data: Buffer.from("x") }],
  };
  await expect(q.ingest(input)).rejects.toThrow("injected");
  expect(db.prepare("SELECT count(*) AS n FROM wx_batch_blobs").get()?.n).toBe(0);
  expect(db.prepare("SELECT count(*) AS n FROM wx_batch_events").get()?.n).toBe(0);
  fail = false;
  await expect(q.ingest(input)).resolves.toBe("committed");
  expect(db.prepare("SELECT count(*) AS n FROM wx_batch_blobs").get()?.n).toBe(1);
  await q.stop();
  db.close();
  f.close();
});
test("actual default window: one delivery after quiet and no polling lease checks when idle", async () => {
  const db = new DatabaseSync(":memory:"),
    received = vi.fn(async () => {}),
    guard = vi.fn(async () => {});
  const q = new WeixinBatchInbox({ db, accountId: "bot", bindingFor: () => "v1", receive: received });
  await q.start({ credentialScope: "c", assertActive: guard, signal: new AbortController().signal });
  const base = guard.mock.calls.length;
  await new Promise((r) => setTimeout(r, 300));
  expect(guard).toHaveBeenCalledTimes(base);
  await q.ingest({ threadId: a, eventId: "a", text: "one", attachments: [] });
  await new Promise((r) => setTimeout(r, 100));
  await q.ingest({ threadId: a, eventId: "b", text: "two", attachments: [] });
  await new Promise((r) => setTimeout(r, 1700));
  expect(received).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1), { timeout: 1500 });
  await q.stop();
  db.close();
});
test("host commit followed by crash/reopen retries same id; one host durable row", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wx-host-restart-"));
  dirs.push(dir);
  const host = new DatabaseSync(join(dir, "host.db"));
  host.exec("CREATE TABLE inbox(id TEXT PRIMARY KEY)");
  const f = fixture();
  let q = f.make();
  await f.connect(q);
  f.receive.mockImplementationOnce(async (x) => {
    host.prepare("INSERT OR IGNORE INTO inbox VALUES(?)").run(x.id);
    throw new Error("ACK lost");
  });
  await q.ingest({ threadId: a, eventId: "recover", text: "x", attachments: [] });
  f.t(2000);
  await q.flushDue();
  await q.stop();
  f.reopen();
  q = f.make();
  await f.connect(q);
  f.receive.mockImplementationOnce(async (x) => {
    host.prepare("INSERT OR IGNORE INTO inbox VALUES(?)").run(x.id);
  });
  f.t(3000);
  await q.flushDue();
  expect(host.prepare("SELECT count(*) n FROM inbox").get()?.n).toBe(1);
  expect(q.status()).toEqual({ delivered: 1 });
  for (let i = 0; i < 100; i++)
    await expect(
      q.ingest({ threadId: a, eventId: "recover", text: "x", attachments: [] }),
    ).resolves.toBe("duplicate");
  await q.stop();
  f.close();
  host.close();
});
test("pending-count backpressure, terminal-only GC and authorized event scope", async () => {
  // Validate the same real SQLite queries and transaction boundaries without
  // hundreds of disk flushes on slow CI runners. Restart tests above use disk.
  const f = fixture({ inMemory: true }),
    q = f.make();
  await f.connect(q);
  for (let i = 0; i < 128; i++)
    await q.ingest({ threadId: a, eventId: "count-" + i, text: "hi", attachments: [] });
  expect(await q.eventScope(a, "count-1")).toBe(await q.authorizedScope(a));
  await expect(q.ingest({ threadId: a, eventId: "full", text: "hi", attachments: [] })).rejects.toThrow(
    "backpressure",
  );
  expect(q.purgeTerminal(1000)).toBe(0);
  f.bind("rev");
  expect(await q.eventScope(a, "count-1")).toBeNull();
  f.t(3000);
  await q.flushDue();
  expect(q.status()).toEqual({ quarantined: 13 });
  expect(q.purgeTerminal(3000)).toBe(0);
  expect(q.purgeTerminal(3000, true)).toBe(13);
  await q.stop();
  f.close();
});
test("scoped reply context before event commit/delivery; retries only same binding", async () => {
  const f = fixture(),
    q = f.make();
  await f.connect(q);
  const prepare = vi.fn(async () => {});
  f.receive.mockImplementationOnce(async () => {
    expect(prepare).toHaveBeenCalledTimes(1);
  });
  const input = {
    threadId: a,
    eventId: "command",
    text: "/start",
    attachments: [],
    prepareContext: prepare,
  };
  await q.ingest(input);
  await q.flushDue();
  await q.ingest(input);
  expect(prepare).toHaveBeenCalledTimes(2);
  f.bind("v2");
  await q.ingest(input);
  expect(prepare).toHaveBeenCalledTimes(2);
  f.bind(null);
  await q.ingest({ ...input, eventId: "denied" });
  expect(prepare).toHaveBeenCalledTimes(2);
  f.bind("v2");
  await expect(
    q.ingest({
      ...input,
      eventId: "bad",
      prepareContext: async () => {
        throw Error("context failed");
      },
    }),
  ).rejects.toThrow("context");
  expect(await q.eventScope(a, "bad")).toBeNull();
  await q.stop();
  f.close();
});
test("pending CDN extends quiet deadline of own group, never another DM", async () => {
  const f = fixture(),
    q = f.make();
  await f.connect(q);
  let release!: () => void, started!: () => void;
  const hold = new Promise<void>((r) => (release = r)),
    entered = new Promise<void>((r) => (started = r));
  f.t(1000);
  await q.ingest({ threadId: a, eventId: "1", text: "compare", attachments: [] });
  await q.ingest({ threadId: b, eventId: "other", text: "other", attachments: [] });
  f.t(1100);
  const pending = q.ingest({
    threadId: a,
    eventId: "2",
    text: "",
    attachments: [
      {
        type: "image",
        fetchData: async () => {
          started();
          await hold;
          return Buffer.from("image");
        },
      },
    ],
  });
  await entered;
  f.t(3000);
  await q.flushDue();
  expect(f.delivered.map((x) => x.events.map((e) => e.eventId))).toEqual([["other"]]);
  release();
  await pending;
  f.t(3100);
  await q.ingest({ threadId: a, eventId: "3", text: "compare these", attachments: [] });
  f.t(6000);
  await q.flushDue();
  expect(f.delivered.map((x) => x.events.map((e) => e.eventId))).toEqual([["other"], ["1", "2", "3"]]);
  expect(f.delivered[1].events[1].receivedAt).toBe(1100);
  await q.stop();
  f.close();
});
test("same-page reservations bridge successive slow media and release on failed poll", async () => {
  const f = fixture(),
    q = f.make();
  await f.connect(q);
  f.t(1000);
  await q.ingest({ threadId: a, eventId: "1", text: "compare", attachments: [] });
  f.t(1100);
  const drop = q.observe([
    { threadId: a, eventId: "2" },
    { threadId: a, eventId: "3" },
    { threadId: a, eventId: "4", text: "compare these" },
  ]);
  try {
    let release!: () => void, started!: () => void;
    const hold = new Promise<void>((r) => (release = r)),
      entered = new Promise<void>((r) => (started = r));
    const pending = q.ingest({
      threadId: a,
      eventId: "2",
      text: "",
      attachments: [
        {
          type: "image",
          fetchData: async () => {
            started();
            await hold;
            return Buffer.from("image");
          },
        },
      ],
    });
    await entered;
    f.t(4000);
    await q.flushDue();
    expect(f.delivered).toHaveLength(0);
    release();
    await pending;
    f.t(4500);
    await q.flushDue();
    expect(f.delivered).toHaveLength(0);
    await q.ingest({
      threadId: a,
      eventId: "3",
      text: "",
      attachments: [{ type: "image", data: Buffer.from("img") }],
    });
    await q.ingest({ threadId: a, eventId: "4", text: "compare these", attachments: [] });
  } finally {
    drop();
  }
  await q.flushDue();
  expect(f.delivered.map((x) => x.events.map((e) => e.eventId))).toEqual([["1", "2", "3", "4"]]);
  f.t(5000);
  await q.ingest({ threadId: a, eventId: "5", text: "x", attachments: [] });
  f.t(5100);
  const abandoned = q.observe([{ threadId: a, eventId: "6", text: "pending" }]);
  f.t(7000);
  await q.flushDue();
  expect(f.delivered).toHaveLength(1);
  abandoned();
  await q.flushDue();
  expect(f.delivered).toHaveLength(2);
  await q.stop();
  f.close();
});
test("hard deadline seals despite reserved pending data; command reservations cannot extend prior group", async () => {
  const f = fixture(),
    q = f.make();
  await f.connect(q);
  f.t(1000);
  await q.ingest({ threadId: a, eventId: "1", text: "prior", attachments: [] });
  f.t(1100);
  const release = q.observe([{ threadId: a, eventId: "2" }]);
  f.t(8999);
  await q.flushDue();
  expect(f.delivered).toHaveLength(0);
  f.t(9000);
  await q.flushDue();
  expect(f.delivered.map((x) => x.events.map((e) => e.eventId))).toEqual([["1"]]);
  release();
  f.t(10000);
  await q.ingest({ threadId: a, eventId: "3", text: "prior", attachments: [] });
  f.t(10100);
  const done = q.observe([
    { threadId: a, eventId: "4", text: "/cancel" },
    { threadId: a, eventId: "5", text: "later" },
  ]);
  f.t(12000);
  await q.flushDue();
  expect(f.delivered.map((x) => x.events.map((e) => e.eventId))).toEqual([["1"], ["3"]]);
  done();
  await q.stop();
  f.close();
});
test("binding captured at admission including delayed page entries; old intents stay denied on replay after reopen", async () => {
  const f = fixture();
  let q = f.make();
  await f.connect(q);
  f.t(1000);
  const page = q.observe([
    { threadId: a, eventId: "media" },
    { threadId: a, eventId: "queued", text: "old text" },
    { threadId: a, eventId: "failed", text: "old blocked" },
  ]);
  await page.ready;
  let release!: () => void, started!: () => void;
  const held = new Promise<void>((r) => (release = r)),
    entered = new Promise<void>((r) => (started = r));
  const download = vi.fn(async () => {
    started();
    await held;
    return Buffer.from("private");
  });
  const pending = q.ingest({
    threadId: a,
    eventId: "media",
    text: "",
    attachments: [{ type: "image", fetchData: download }],
  });
  await entered;
  f.bind("v2");
  release();
  await expect(pending).resolves.toBe("ignored");
  await expect(
    q.ingest({ threadId: a, eventId: "queued", text: "old text", attachments: [] }),
  ).resolves.toBe("ignored");
  // The final page member was admitted but never processed before process shutdown.
  page();
  await q.stop();
  f.reopen();
  q = f.make();
  await f.connect(q);
  await expect(
    q.ingest({ threadId: a, eventId: "failed", text: "old blocked", attachments: [] }),
  ).resolves.toBe("ignored");
  await expect(
    q.ingest({
      threadId: a,
      eventId: "media",
      text: "old data",
      attachments: [{ type: "image", fetchData: download }],
    }),
  ).resolves.toBe("duplicate");
  expect(download).toHaveBeenCalledTimes(1);
  await expect(
    q.ingest({ threadId: a, eventId: "new", text: "fresh v2", attachments: [] }),
  ).resolves.toBe("committed");
  f.t(3000);
  await q.flushDue();
  expect(f.delivered.map((x) => x.events.map((e) => e.eventId))).toEqual([["new"]]);
  await q.stop();
  f.close();
});
test("transient CDN failure retains old admission across restart, same revision retries normally", async () => {
  const f = fixture();
  let q = f.make();
  await f.connect(q);
  const load = vi.fn(async () => {
    throw new WeixinMediaError("retryable", "download-failed");
  });
  await expect(
    q.ingest({
      threadId: a,
      eventId: "blocked",
      text: "",
      attachments: [{ type: "image", fetchData: load }],
    }),
  ).rejects.toThrow();
  await expect(
    q.ingest({
      threadId: a,
      eventId: "retry",
      text: "",
      attachments: [{ type: "image", fetchData: load }],
    }),
  ).rejects.toThrow();
  await q.stop();
  f.reopen();
  q = f.make();
  await f.connect(q);
  await expect(
    q.ingest({ threadId: a, eventId: "retry", text: "same authorized retry", attachments: [] }),
  ).resolves.toBe("committed");
  f.bind("v2");
  await expect(
    q.ingest({
      threadId: a,
      eventId: "blocked",
      text: "old revision",
      attachments: [{ type: "image", fetchData: load }],
    }),
  ).resolves.toBe("ignored");
  expect(load).toHaveBeenCalledTimes(2);
  await q.stop();
  f.close();
});

test("records a durable issue when no attachment or text is usable", async () => {
  const f = fixture();
  let q = f.make();
  await f.connect(q);
  await q.ingest({
    threadId: a,
    eventId: "failed-only",
    text: "",
    attachments: [{
      type: "image",
      fetchData: async () => { throw new WeixinMediaError("permanent", "invalid"); },
    }],
  });
  await q.stop();
  f.reopen();
  q = f.make();
  f.t(3000);
  await f.connect(q);
  await q.flushDue();
  expect(f.delivered[0]?.events[0]).toMatchObject({
    issue: "empty-event",
    attachments: [{ status: "failed" }],
  });
  await q.stop();
  f.close();
});
