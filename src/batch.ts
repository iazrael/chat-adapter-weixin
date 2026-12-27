import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Attachment } from "chat";
import { decodeThreadId } from "./thread-id.js";
import { MAX_MEDIA, safeFilename, WeixinMediaError } from "./media.js";
import { resolvePartialQuote } from "./partial-quote.js";
import type { WeixinReference } from "./references.js";

const MiB = 1024 * 1024;
const maxText = 64 * 1024;
const maxItems = 8;
const maxEventBytes = 32 * MiB;
const maxAccountBytes = 256 * MiB;
const maxPendingEvents = 128;

type MaybePromise<T> = T | Promise<T>;
export type WeixinBatchPart =
  | { type: "text"; index: number; text: string }
  | { type: "attachment"; index: number };
export interface WeixinStoredAttachment {
  index: number;
  type: Attachment["type"];
  name: string;
  mimeType: string;
  status: "stored" | "failed" | "expired";
  ref?: string;
  digest?: string;
  size?: number;
  code?: string;
}
export interface WeixinBatchEvent {
  eventId: string;
  sourceId?: string;
  text: string;
  parts: WeixinBatchPart[];
  references: WeixinReference[];
  attachments: WeixinStoredAttachment[];
  receivedAt: number;
  issue?: string;
}
export interface WeixinInboundBatch {
  id: string;
  accountId: string;
  threadId: string;
  /** Hash of credential + binding version; no credential value. */
  scope: string;
  /** Host revision to compare atomically while recording its durable receipt. */
  bindingVersion: string;
  events: WeixinBatchEvent[];
  text: string;
  command: boolean;
  signal: AbortSignal;
  /** Revalidate at host transaction boundary; host must check its binding version atomically. */
  assertAuthorized(): Promise<void>;
}
/** This optional blob repository MUST use the supplied DB & current synchronous transaction
 * for write/delete (e.g. encrypted BLOBs). Never network, arbitrary paths or async side-effects.
 * The default stores BLOBs in the private host database. */
export interface WeixinBatchBlobStore {
  put(db: DatabaseSync, ref: string, bytes: Uint8Array): void;
  get(db: DatabaseSync, ref: string): Uint8Array | undefined;
  remove(db: DatabaseSync, ref: string): void;
}
export interface WeixinBatchOptions {
  accountId: string;
  /** A private on-disk database is required for restart reliability. Host owns permissions and lifetime. */
  db: DatabaseSync;
  /** Return an opaque revision of current authorized binding; rotate on authorization/rebind. Null denies. */
  bindingFor(threadId: string): MaybePromise<string | null>;
  /** Idempotent, durable inbox transaction keyed by batch.id. Must not execute external effects. */
  receive(batch: WeixinInboundBatch): Promise<void>;
  blobStore?: WeixinBatchBlobStore;
  isCommand?: (text: string) => boolean;
  debounceMs?: number;
  maxWaitMs?: number;
  maxMessages?: number;
  clock?: () => number;
}
interface BatchStart {
  allowsThread?: (thread: string) => boolean;
  credentialScope: string;
  assertActive: () => Promise<void>;
  signal: AbortSignal;
}
export interface WeixinBatchInput {
  threadId: string;
  eventId: string;
  sourceId?: string;
  text: string;
  attachments: readonly Attachment[];
  /** Protocol text and media order; attachment index points into attachments. */
  parts?: readonly WeixinBatchPart[];
  references?: readonly WeixinReference[];
  attachmentFailures?: readonly { index: number; code: string }[];
  /** Optional trusted host preparation (e.g. WAV decoding); called after replay + authorization. */
  prepareAttachment?: (attachment: Attachment) => Promise<Attachment>;
  /** Adapter-only scoped context write. Idempotent state only, no external effects.
   * Run before committing a new event or acknowledging an authorized duplicate. */
  prepareContext?: (scope: string) => Promise<void>;
}
type Group = {
  seq: number;
  id: string;
  thread: string;
  scope: string;
  first_at: number;
  due_at: number;
  state: string;
  command: number;
  count: number;
  bytes: number;
  chars: number;
  items: number;
  retry_at: number;
};
export interface WeixinObservedEvent {
  threadId: string;
  eventId: string;
  text?: string;
}
/** Release the scheduling holds in finally; await ready before processing a poll page. */
export type WeixinObservation = (() => void) & { ready: Promise<void> };
interface Observation {
  key: string;
  threadId: string;
  eventId: string;
  at: number;
  command: boolean;
  holds: number;
  scope: string | null | undefined;
  promise: Promise<string | null>;
  settled: boolean;
}
const maxObserved = 2048;
class BindingChanged extends Error {}
type EventRow = { seq: number; payload: string | null; source: string | null; group_id: string };
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const str = (value: unknown, length: number) =>
  typeof value === "string" ? value.slice(0, length) : undefined;
const bounded = (value: number | undefined, fallback: number, min: number, max: number) => {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error("Invalid Weixin batch limits");
  return n;
};
const localBlobs: WeixinBatchBlobStore = {
  put(db, ref, bytes) {
    db.prepare("INSERT INTO wx_batch_blobs(ref,bytes) VALUES (?,?)").run(ref, bytes);
  },
  get(db, ref) {
    return (
      db.prepare("SELECT bytes FROM wx_batch_blobs WHERE ref=?").get(ref) as
        | { bytes: Uint8Array }
        | undefined
    )?.bytes;
  },
  remove(db, ref) {
    db.prepare("DELETE FROM wx_batch_blobs WHERE ref=?").run(ref);
  },
};
const identifier = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 512;
const cleanMime = (v: unknown) =>
  typeof v === "string" && /^[a-z0-9.+-]+\/[a-z0-9.+*-]+$/i.test(v) && v.length <= 128
    ? v
    : "application/octet-stream";
const cleanKind = (v: unknown): Attachment["type"] =>
  v === "image" || v === "audio" || v === "video" ? v : "file";
function sanitizeReference(r: WeixinReference): WeixinReference {
  const p = r.partial,
    m = r.media;
  return {
    itemIndex:
      Number.isSafeInteger(r.itemIndex) && r.itemIndex >= 0 && r.itemIndex < 100 ? r.itemIndex : 0,
    sourceId: str(r.sourceId, 512),
    title: str(r.title, 1024),
    text: str(r.text, 8000),
    partial:
      p && Number.isSafeInteger(p.startindex) && Number.isSafeInteger(p.endindex)
        ? {
            start: str(p.start, 256) ?? "",
            end: str(p.end, 256) ?? "",
            startindex: Math.max(0, Math.min(p.startindex, 100000)),
            endindex: Math.max(0, Math.min(p.endindex, 100000)),
            quotemd5: str(p.quotemd5, 32) ?? "",
          }
        : undefined,
    media: m
      ? {
          type: cleanKind(m.type),
          name: m.name ? safeFilename(m.name) : undefined,
          attachmentIndex:
            Number.isSafeInteger(m.attachmentIndex) &&
            m.attachmentIndex! >= 0 &&
            m.attachmentIndex! < maxItems
              ? m.attachmentIndex
              : undefined,
        }
      : undefined,
  };
}

/** Opt-in batch inbox. Persist before advancing the protocol cursor. Use a private
 * host-owned SQLite DB and one active adapter lease. SQLite receipt and payloads
 * are private content, never diagnostic output. */
export class WeixinBatchInbox {
  readonly accountId: string;
  private readonly db: DatabaseSync;
  private readonly blobs: WeixinBatchBlobStore;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly maxMessages: number;
  private readonly clock: () => number;
  private active?: BatchStart & { stop: AbortController; signal: AbortSignal };
  private timer?: ReturnType<typeof setTimeout>;
  private delivering?: Promise<void>;
  private ingestQueue: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private readonly observations = new Map<string, Observation>();
  private readonly observing = new Set<Promise<unknown>>();

  constructor(private readonly options: WeixinBatchOptions) {
    if (!identifier(options.accountId)) throw new Error("Invalid batch account");
    this.accountId = options.accountId;
    this.db = options.db;
    this.blobs = options.blobStore ?? localBlobs;
    this.debounceMs = bounded(options.debounceMs, 2000, 10, 60000);
    this.maxWaitMs = bounded(options.maxWaitMs, 8000, this.debounceMs, 120000);
    this.maxMessages = bounded(options.maxMessages, 10, 1, 100);
    this.clock = options.clock ?? Date.now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wx_batch_groups(
        seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL, account TEXT NOT NULL,
        thread TEXT NOT NULL,scope TEXT NOT NULL,first_at INTEGER NOT NULL,due_at INTEGER NOT NULL,
        state TEXT NOT NULL, command INTEGER NOT NULL,count INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,chars INTEGER NOT NULL DEFAULT 0,items INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0,finished_at INTEGER);
      CREATE INDEX IF NOT EXISTS wx_batch_groups_due ON wx_batch_groups(account,state,due_at,seq);
      CREATE TABLE IF NOT EXISTS wx_batch_events(
        seq INTEGER PRIMARY KEY AUTOINCREMENT,account TEXT NOT NULL,thread TEXT NOT NULL,
        event TEXT NOT NULL,source TEXT,scope TEXT NOT NULL,group_id TEXT NOT NULL,payload TEXT,
        UNIQUE(account,thread,event));
      CREATE TABLE IF NOT EXISTS wx_batch_admissions(
        account TEXT NOT NULL,thread TEXT NOT NULL,event TEXT NOT NULL,scope TEXT NOT NULL,
        PRIMARY KEY(account,thread,event));
      CREATE INDEX IF NOT EXISTS wx_batch_event_group ON wx_batch_events(group_id,seq);
      CREATE INDEX IF NOT EXISTS wx_batch_event_source ON wx_batch_events(account,thread,scope,source);
      CREATE TABLE IF NOT EXISTS wx_batch_attachment_refs(
        ref TEXT PRIMARY KEY NOT NULL, account TEXT NOT NULL, thread TEXT NOT NULL, scope TEXT NOT NULL,
        group_id TEXT NOT NULL,digest TEXT NOT NULL, size INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS wx_batch_attachment_group ON wx_batch_attachment_refs(group_id);
      CREATE TABLE IF NOT EXISTS wx_batch_blobs(ref TEXT PRIMARY KEY NOT NULL,bytes BLOB NOT NULL);`);
  }

  async start(lease: BatchStart): Promise<void> {
    if (this.active || this.delivering || this.queued || this.observing.size)
      throw new Error("Weixin batch inbox already active");
    if (!identifier(lease.credentialScope)) throw new Error("Invalid batch credential scope");
    lease.signal.throwIfAborted();
    await lease.assertActive();
    lease.signal.throwIfAborted();
    if (this.active) throw new Error("Weixin batch inbox already active");
    const stop = new AbortController();
    this.active = { ...lease, stop, signal: AbortSignal.any([lease.signal, stop.signal]) };
    this.schedule();
  }

  async stop(): Promise<void> {
    const lease = this.active;
    lease?.stop.abort();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await Promise.allSettled([this.ingestQueue, this.delivering, ...this.observing]);
    this.observations.clear();
    if (this.active === lease) this.active = undefined;
  }

  private schedule(minDelay = 0): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const lease = this.active;
    if (!lease || lease.signal.aborted || this.delivering) return;
    // Pure local indexed lookup. No network lease renewal or empty UPDATE while idle.
    const groups = this.db
      .prepare(
        `SELECT g.* FROM wx_batch_groups g WHERE g.account=? AND g.state IN ('open','sealed')
        AND NOT EXISTS(SELECT 1 FROM wx_batch_groups p WHERE p.account=g.account AND p.thread=g.thread
          AND p.seq<g.seq AND p.state IN ('open','sealed'))`,
      )
      .all(this.accountId) as unknown as Group[];
    if (!groups.length) return;
    const next = Math.min(
      ...groups.map((g) => (g.state === "open" ? this.groupDeadline(g) : g.retry_at)),
    );
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        void this.flushDue().catch(() => {
          if (!lease.signal.aborted) console.error("Weixin batch flush failed");
        });
      },
      Math.max(minDelay, Math.min(120000, next - this.clock())),
    );
    this.timer.unref();
  }

  /**
   * Reserve valid poll-page identities synchronously at arrival, before any media
   * fetch. No text/media is retained, only timing, command boundary and the
   * initially authorized scope. Release in finally; this never ACKs a message.
   */
  observe(events: readonly WeixinObservedEvent[]): WeixinObservation {
    const lease = this.active;
    if (!lease || lease.signal.aborted) throw new Error("Weixin batch inbox inactive");
    if (events.length > maxObserved) throw new Error("Weixin batch observation limit");
    const at = this.clock();
    if (!Number.isSafeInteger(at) || at < 0) throw new Error("Invalid batch clock");
    const inputs = events
      .map((e) => {
        if (!identifier(e.eventId) || decodeThreadId(e.threadId).accountId !== this.accountId)
          throw new Error("Invalid Weixin observed identity");
        return {
          threadId: e.threadId,
          eventId: e.eventId,
          key: JSON.stringify([e.threadId, e.eventId]),
          command: this.isCommand(e.text ?? ""),
        };
      })
      .filter((e) => !this.seen(e.threadId, e.eventId));
    if (
      this.observations.size +
        new Set(inputs.filter((e) => !this.observations.has(e.key)).map((e) => e.key)).size >
      maxObserved
    )
      throw new Error("Weixin batch observation limit");
    const scopes = new Map<string, Promise<string | null>>();
    const held: Observation[] = [];
    for (const e of inputs) {
      let entry = this.observations.get(e.key);
      if (!entry) {
        let snapshot = scopes.get(e.threadId);
        if (!snapshot) {
          snapshot = this.scope(e.threadId);
          scopes.set(e.threadId, snapshot);
        }
        const obs: Observation = {
          key: e.key,
          threadId: e.threadId,
          eventId: e.eventId,
          at,
          command: e.command,
          holds: 0,
          scope: undefined,
          settled: false,
          promise: Promise.resolve(null),
        };
        const promise = snapshot
          .then((scope) => {
            // An admission ledger pins observed-but-not-ACKed events across poll failure,
            // retry or restart. It contains no bytes, text, or transport capabilities.
            lease.signal.throwIfAborted();
            const pinned = this.tx(() => {
              if (this.seen(e.threadId, e.eventId)) return scope;
              const old = this.db
                .prepare(
                  "SELECT scope FROM wx_batch_admissions WHERE account=? AND thread=? AND event=?",
                )
                .get(this.accountId, e.threadId, e.eventId) as { scope: string } | undefined;
              if (old) return old.scope === "denied" ? null : old.scope;
              const n = this.db
                .prepare("SELECT COUNT(*) AS n FROM wx_batch_admissions WHERE account=?")
                .get(this.accountId) as { n: number };
              if (n.n >= maxObserved) throw new Error("Weixin batch admission backpressure");
              this.db
                .prepare("INSERT INTO wx_batch_admissions(account,thread,event,scope)VALUES(?,?,?,?)")
                .run(this.accountId, e.threadId, e.eventId, scope ?? "denied");
              return scope;
            });
            obs.scope = pinned;
            return pinned;
          })
          .finally(() => {
            obs.settled = true;
            this.observing.delete(promise);
            if (!obs.holds && this.observations.get(obs.key) === obs) this.observations.delete(obs.key);
            this.schedule();
          });
        obs.promise = promise;
        this.observing.add(promise);
        void promise.catch(() => {});
        this.observations.set(e.key, obs);
        entry = obs;
      }
      entry.holds++;
      held.push(entry);
    }
    this.schedule();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      for (const obs of held) {
        obs.holds--;
        if (!obs.holds && obs.settled && this.observations.get(obs.key) === obs)
          this.observations.delete(obs.key);
      }
      this.schedule();
    };
    const ready = Promise.all(held.map((obs) => obs.promise)).then(() => {});
    void ready.catch(() => {});
    return Object.assign(release, { ready });
  }

  private isCommand(text: string): boolean {
    return this.options.isCommand?.(text) ?? /^\s*\/\S/.test(text);
  }

  /** A relevant in-flight arrival blocks only its own group, and never past
   * firstAt+maxWait. A command is a barrier, not a reason to delay prior text. */
  private groupDeadline(g: Group): number {
    const hard = g.first_at + this.maxWaitMs;
    const pending = [...this.observations.values()].filter(
      (e) =>
        e.holds > 0 &&
        e.threadId === g.thread &&
        e.at >= g.first_at &&
        (e.scope === undefined || e.scope === g.scope),
    );
    pending.sort((a, b) => a.at - b.at); // stable arrival order within each poll page
    for (const arrival of pending) {
      if (arrival.at > g.due_at || arrival.at >= hard || arrival.command) break;
      return hard;
    }
    return g.due_at;
  }

  private forgetAdmission(threadId: string, eventId: string) {
    this.db
      .prepare("DELETE FROM wx_batch_admissions WHERE account=? AND thread=? AND event=?")
      .run(this.accountId, threadId, eventId);
  }

  private deny(threadId: string, eventId: string): "duplicate" | "ignored" {
    return this.tx(() => {
      if (this.seen(threadId, eventId)) {
        this.forgetAdmission(threadId, eventId);
        return "duplicate";
      }
      this.db
        .prepare(
          "INSERT INTO wx_batch_events(account,thread,event,source,scope,group_id,payload) VALUES(?,?,?,?,?,?,NULL)",
        )
        .run(this.accountId, threadId, eventId, null, "denied", "");
      this.forgetAdmission(threadId, eventId);
      return "ignored";
    });
  }

  /** Current permission scope, not an authentication token. */
  async authorizedScope(threadId: string): Promise<string | null> {
    return this.scope(threadId);
  }

  /** Return scope for a committed event only when still authorized under that exact revision.
   * Tombstones from previous credentials/bindings or denied events never grant reply context. */
  async eventScope(threadId: string, eventId: string): Promise<string | null> {
    const scope = await this.scope(threadId);
    if (!scope || !identifier(eventId)) return null;
    const row = this.db
      .prepare("SELECT scope FROM wx_batch_events WHERE account=? AND thread=? AND event=?")
      .get(this.accountId, threadId, eventId) as { scope: string } | undefined;
    return row?.scope === scope ? scope : null;
  }

  private async guard() {
    const lease = this.active;
    if (!lease || lease.signal.aborted) throw new Error("Weixin batch inbox inactive");
    await lease.assertActive();
    lease.signal.throwIfAborted();
    if (this.active !== lease) throw new Error("Weixin batch lease changed");
    return lease;
  }

  private async scope(thread: string): Promise<string | null> {
    return (await this.bindingSnapshot(thread))?.scope ?? null;
  }

  private async bindingSnapshot(
    thread: string,
  ): Promise<{ scope: string; bindingVersion: string } | null> {
    if (decodeThreadId(thread).accountId !== this.accountId)
      throw new Error("Weixin batch account mismatch");
    // Snapshot the host binding at API invocation, not the next task on the send queue.
    const lease = this.active;
    if (!lease || lease.signal.aborted) throw new Error("Weixin batch inbox inactive");
    if (lease.allowsThread && !lease.allowsThread(thread)) return null;
    const binding = await this.options.bindingFor(thread);
    await this.guard();
    if (this.active !== lease) throw new Error("Weixin batch lease changed");
    if (binding === null) return null;
    if (!identifier(binding)) throw new Error("Invalid Weixin binding version");
    return {
      scope: hash(
        JSON.stringify(["wx-batch-v1", this.accountId, thread, lease.credentialScope, binding]),
      ),
      bindingVersion: binding,
    };
  }

  private tx<T>(f: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const v = f();
      this.db.exec("COMMIT");
      return v;
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([e, rollbackError], "Weixin batch transaction and rollback failed");
      }
      throw e;
    }
  }

  private seen(thread: string, event: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM wx_batch_events WHERE account=? AND thread=? AND event=?")
      .get(this.accountId, thread, event);
  }

  ingest(input: WeixinBatchInput): Promise<"committed" | "duplicate" | "ignored"> {
    if (this.queued >= 16) return Promise.reject(new Error("Weixin batch backpressure"));
    let release: () => void;
    let observation: Observation | undefined;
    let admitted: Promise<string | null>;
    try {
      release = this.observe([{ threadId: input.threadId, eventId: input.eventId, text: input.text }]);
      observation = this.observations.get(JSON.stringify([input.threadId, input.eventId]));
      admitted = observation?.promise ?? this.scope(input.threadId);
      void admitted.catch(() => {});
    } catch (error) {
      return Promise.reject(error);
    }
    const at = observation?.at ?? this.clock();
    this.queued++;
    const result = this.ingestQueue
      .then(async () => {
        try {
          return await this.ingestOne(input, await admitted, at);
        } catch (error) {
          if (!(error instanceof BindingChanged)) throw error;
          await this.guard();
          return this.deny(input.threadId, input.eventId);
        }
      })
      .then((value) => {
        if (observation && this.observations.get(observation.key) === observation)
          this.observations.delete(observation.key);
        return value;
      })
      .finally(release);
    this.ingestQueue = result
      .catch(() => {})
      .finally(() => {
        this.queued--;
      });
    return result;
  }

  private async ingestOne(
    input: WeixinBatchInput,
    admittedScope: string | null,
    now: number,
  ): Promise<"committed" | "duplicate" | "ignored"> {
    const { threadId, eventId } = input;
    if (!identifier(eventId)) throw new Error("Invalid Weixin event identity");
    const currentScope = await this.scope(threadId);
    const scope = admittedScope === currentScope ? admittedScope : null;
    // Global within account/DM even across binding revisions. Never redeliver an old
    // raw event to a newly authorized agent (tombstones survive payload purging).
    if (this.seen(threadId, eventId)) {
      if (scope && input.prepareContext && (await this.eventScope(threadId, eventId)) === scope) {
        await input.prepareContext(scope);
        if ((await this.scope(threadId)) !== scope)
          throw new BindingChanged("Weixin binding changed during receive");
      }
      return "duplicate";
    }
    if (!scope) return this.deny(threadId, eventId);
    this.checkCapacity();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid batch clock");
    const event: WeixinBatchEvent = {
      eventId,
      sourceId: identifier(input.sourceId) ? input.sourceId : undefined,
      text: input.text,
      receivedAt: now,
      parts: [],
      attachments: [],
      references: [],
    };
    let bytes = 0;
    const contents: Array<{ ref: string; data: Buffer; digest: string }> = [];
    if (
      typeof input.text !== "string" ||
      input.text.length > maxText ||
      (input.parts?.length ?? 0) > 100 ||
      (input.references?.length ?? 0) > 100
    ) {
      event.text = "";
      event.issue = "event-limit";
    } else {
      const failureCount = input.attachmentFailures?.length ?? 0;
      if (input.attachments.length + failureCount > maxItems) event.issue = "attachment-count-limit";
      for (const [index, original] of input.attachments.slice(0, maxItems).entries()) {
        if ((await this.scope(threadId)) !== scope)
          throw new BindingChanged("Weixin binding changed during receive");
        let a = original;
        const meta: WeixinStoredAttachment = {
          index,
          type: cleanKind(a.type),
          name: safeFilename(a.name),
          mimeType: cleanMime(a.mimeType),
          status: "failed",
        };
        try {
          if (input.prepareAttachment) a = await input.prepareAttachment(a);
          if ((await this.scope(threadId)) !== scope)
            throw new BindingChanged("Weixin binding changed during receive");
          meta.name = safeFilename(a.name);
          meta.type = cleanKind(a.type);
          meta.mimeType = cleanMime(a.mimeType);
          const raw = a.data ?? (await a.fetchData?.());
          const len =
            raw instanceof Blob
              ? raw.size
              : raw instanceof Uint8Array || raw instanceof ArrayBuffer
                ? raw.byteLength
                : 0;
          if (!len || len > MAX_MEDIA || bytes + len > maxEventBytes - 4 * maxText * 4)
            throw new WeixinMediaError("permanent", "attachment-limit");
          const data =
            raw instanceof Blob
              ? Buffer.from(await raw.arrayBuffer())
              : raw instanceof ArrayBuffer
                ? Buffer.from(new Uint8Array(raw))
                : Buffer.from(raw as Uint8Array);
          if (data.length !== len) throw new WeixinMediaError("permanent", "attachment-limit");
          if ((await this.scope(threadId)) !== scope)
            throw new BindingChanged("Weixin binding changed during receive");
          const ref = hash(JSON.stringify([scope, eventId, index])),
            digest = hash(data);
          bytes += len;
          contents.push({ ref, data, digest });
          Object.assign(meta, { status: "stored", ref, digest, size: len });
        } catch (error) {
          if (!(error instanceof WeixinMediaError) || error.outcome !== "permanent") throw error;
          meta.code = "attachment-permanent-failure";
        }
        event.attachments.push(meta);
      }
      // Descriptors rejected before ingest are explicitly recorded, not silently dropped.
      for (const failure of (input.attachmentFailures ?? []).slice(
        0,
        maxItems - event.attachments.length,
      )) {
        event.attachments.push({
          index: Number.isSafeInteger(failure.index) ? failure.index : 0,
          type: "file",
          name: "attachment.bin",
          mimeType: "application/octet-stream",
          status: "failed",
          code: "attachment-descriptor-invalid",
        });
      }
      event.references = (input.references ?? []).map(sanitizeReference);
      for (const quote of event.references) {
        if (!quote.sourceId || quote.sourceId === event.sourceId) continue;
        const source = await this.resolveReference(threadId, quote.sourceId);
        if (!source || !source.text || source.issue) continue;
        if ((await this.scope(threadId)) !== scope)
          throw new BindingChanged("Weixin binding changed during receive");
        if (quote.partial) {
          const result = resolvePartialQuote(source.text, quote.partial);
          if (result.resolved !== null) quote.text = result.resolved.slice(0, 8000);
        } else quote.text = source.text.slice(0, 8000);
      }
      event.parts = input.parts
        ?.filter(
          (p) =>
            Number.isSafeInteger(p.index) &&
            p.index >= 0 &&
            p.index < (p.type === "attachment" ? Math.min(maxItems, input.attachments.length) : 100),
        )
        .map((p) =>
          p.type === "text"
            ? { type: "text", index: p.index, text: str(p.text, maxText) ?? "" }
            : { type: "attachment", index: p.index },
        ) ?? [
        ...(event.text ? [{ type: "text" as const, index: 0, text: event.text }] : []),
        ...input.attachments
          .slice(0, maxItems)
          .map((_, index) => ({ type: "attachment" as const, index })),
      ];
      // Untrusted content metadata/parts cannot multiply the aggregate payload.
      const metadata = JSON.stringify(event);
      if (metadata.length > 4 * maxText) {
        event.text = "";
        event.issue = "event-limit";
        event.references = [];
        event.parts = [];
        event.attachments = [];
        contents.length = 0;
        bytes = 0;
      }
      if (!event.text.trim() && !event.attachments.some((attachment) => attachment.status === "stored"))
        event.issue ??= "empty-event";
    }
    if ((await this.scope(threadId)) !== scope)
      throw new BindingChanged("Weixin binding changed during receive");
    // Save scoped reply context BEFORE event transaction so a restart or immediate
    // command delivery cannot observe a durable event whose reply context is absent.
    if (input.prepareContext) await input.prepareContext(scope);
    if ((await this.scope(threadId)) !== scope)
      throw new BindingChanged("Weixin binding changed during receive");
    const payload = JSON.stringify(event);
    const durableBytes = bytes + Buffer.byteLength(payload);
    const command = this.isCommand(typeof input.text === "string" ? input.text : "");
    return this.tx(() => {
      if (this.seen(threadId, eventId)) return "duplicate";
      this.checkCapacity(durableBytes);
      const groups = this.db
        .prepare(
          "SELECT * FROM wx_batch_groups WHERE account=? AND thread=? AND state='open' ORDER BY seq DESC",
        )
        .all(this.accountId, threadId) as unknown as Group[];
      let group: Group | undefined = groups[0];
      const chars = event.text.length,
        items = event.attachments.length;
      if (
        group &&
        (command ||
          group.scope !== scope ||
          group.due_at < now ||
          group.first_at + this.maxWaitMs <= now ||
          group.bytes + durableBytes > maxEventBytes ||
          group.chars + chars > maxText ||
          group.items + items > maxItems)
      ) {
        this.db.prepare("UPDATE wx_batch_groups SET state='sealed' WHERE id=?").run(group.id);
        group = undefined;
      }
      const id = group?.id ?? randomUUID();
      const first = group?.first_at ?? now,
        count = (group?.count ?? 0) + 1,
        due = Math.min(first + this.maxWaitMs, now + this.debounceMs);
      const nextState = command || count >= this.maxMessages ? "sealed" : "open";
      if (!group)
        this.db
          .prepare(
            "INSERT INTO wx_batch_groups(id,account,thread,scope,first_at,due_at,state,command,count,bytes,chars,items) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            id,
            this.accountId,
            threadId,
            scope,
            first,
            due,
            nextState,
            Number(command),
            count,
            durableBytes,
            chars,
            items,
          );
      else
        this.db
          .prepare(
            "UPDATE wx_batch_groups SET due_at=?,state=?,count=?,bytes=bytes+?,chars=chars+?,items=items+? WHERE id=?",
          )
          .run(due, nextState, count, durableBytes, chars, items, id);
      for (const blob of contents) {
        this.blobs.put(this.db, blob.ref, blob.data);
        this.db
          .prepare(
            "INSERT INTO wx_batch_attachment_refs(ref,account,thread,scope,group_id,digest,size) VALUES (?,?,?,?,?,?,?)",
          )
          .run(blob.ref, this.accountId, threadId, scope, id, blob.digest, blob.data.length);
      }
      this.db
        .prepare(
          "INSERT INTO wx_batch_events(account,thread,event,source,scope,group_id,payload) VALUES(?,?,?,?,?,?,?)",
        )
        .run(this.accountId, threadId, eventId, event.sourceId ?? null, scope, id, payload);
      this.forgetAdmission(threadId, eventId);
      return "committed";
    });
  }

  private checkCapacity(extra = 0): void {
    const totals = this.db
      .prepare(
        "SELECT COALESCE(SUM(bytes),0) AS bytes, COALESCE(SUM(CASE WHEN state IN ('open','sealed') THEN count ELSE 0 END),0) AS pending FROM wx_batch_groups WHERE account=?",
      )
      .get(this.accountId) as { bytes: number; pending: number };
    if (totals.pending >= maxPendingEvents || totals.bytes + extra > maxAccountBytes)
      throw new Error("Weixin batch storage backpressure");
  }

  flushDue(): Promise<void> {
    if (this.delivering) return this.delivering;
    let delay = 0;
    const run = this.deliver()
      .catch((error) => {
        delay = 1000;
        throw error;
      })
      .finally(() => {
        if (this.delivering === run) {
          this.delivering = undefined;
          this.schedule(delay);
        }
      });
    this.delivering = run;
    return run;
  }

  private async deliver(): Promise<void> {
    const now = this.clock();
    const ready = () =>
      (
        this.db
          .prepare(
            "SELECT * FROM wx_batch_groups WHERE account=? AND ((state='open' AND due_at<=?) OR (state='sealed' AND retry_at<=?))",
          )
          .all(this.accountId, now, now) as unknown as Group[]
      ).filter((g) => g.state === "sealed" || this.groupDeadline(g) <= now);
    if (!ready().length) return;
    const lease = await this.guard();
    // Seal before exposing. A later arrival cannot append to a callback that may already
    // have committed. Process oldest outstanding group per DM, but don't block other DMs.
    const candidates = this.tx(() => {
      for (const g of ready())
        if (g.state === "open")
          this.db
            .prepare("UPDATE wx_batch_groups SET state='sealed' WHERE id=? AND state='open'")
            .run(g.id);
      return this.db
        .prepare(
          "SELECT * FROM wx_batch_groups WHERE account=? AND state='sealed' AND retry_at<=? ORDER BY seq LIMIT 128",
        )
        .all(this.accountId, now) as unknown as Group[];
    });
    for (const g of candidates) {
      await this.guard();
      if (
        this.db
          .prepare(
            "SELECT 1 FROM wx_batch_groups WHERE account=? AND thread=? AND seq<? AND state IN ('open','sealed') LIMIT 1",
          )
          .get(this.accountId, g.thread, g.seq)
      )
        continue;
      if ((await this.scope(g.thread)) !== g.scope) {
        this.db
          .prepare(
            "UPDATE wx_batch_groups SET state='quarantined',finished_at=? WHERE id=? AND state='sealed'",
          )
          .run(this.clock(), g.id);
        continue;
      }
      const rows = this.db
        .prepare("SELECT seq,payload,source,group_id FROM wx_batch_events WHERE group_id=? ORDER BY seq")
        .all(g.id) as unknown as EventRow[];
      const events = rows.map((row) => JSON.parse(row.payload!) as WeixinBatchEvent);
      await this.guard();
      const authorization = await this.bindingSnapshot(g.thread);
      if (!authorization || authorization.scope !== g.scope) continue;
      try {
        await this.options.receive({
          id: g.id,
          accountId: this.accountId,
          threadId: g.thread,
          scope: g.scope,
          bindingVersion: authorization.bindingVersion,
          events,
          text: events
            .map((e) => e.text)
            .filter(Boolean)
            .join("\n"),
          command: !!g.command,
          signal: lease.signal,
          assertAuthorized: async () => {
            if ((await this.scope(g.thread)) !== g.scope)
              throw new Error("Weixin binding changed before host commit");
          },
        });
        // Reuse the exact same id after uncertain host receipt; never re-run a non-idempotent handler.
        await this.guard();
        this.db
          .prepare(
            "UPDATE wx_batch_groups SET state='delivered',finished_at=? WHERE id=? AND state='sealed'",
          )
          .run(this.clock(), g.id);
      } catch {
        if (!lease.signal.aborted) console.warn("Weixin batch delivery failed; retry scheduled");
        this.db
          .prepare("UPDATE wx_batch_groups SET retry_at=? WHERE id=? AND state='sealed'")
          .run(this.clock() + 1000, g.id);
      }
    }
  }

  async readAttachment(threadId: string, ref: string): Promise<Buffer> {
    const scope = await this.scope(threadId);
    if (!scope || !/^[0-9a-f]{64}$/.test(ref)) throw new Error("Weixin attachment unavailable");
    const row = this.db
      .prepare(
        "SELECT digest,size FROM wx_batch_attachment_refs WHERE ref=? AND account=? AND thread=? AND scope=?",
      )
      .get(ref, this.accountId, threadId, scope) as { digest: string; size: number } | undefined;
    if (!row || row.size <= 0 || row.size > MAX_MEDIA) throw new Error("Weixin attachment unavailable");
    const stored = this.blobs.get(this.db, ref);
    if (!stored || stored.byteLength !== row.size) throw new Error("Weixin attachment corrupt");
    const snapshot = Buffer.from(stored);
    if (hash(snapshot) !== row.digest) throw new Error("Weixin attachment corrupt");
    if ((await this.scope(threadId)) !== scope) throw new Error("Weixin attachment unavailable");
    return snapshot;
  }

  async resolveReference(threadId: string, sourceId: string): Promise<WeixinBatchEvent | null> {
    const scope = await this.scope(threadId);
    if (!scope || !identifier(sourceId)) return null;
    const rows = this.db
      .prepare(
        "SELECT payload FROM wx_batch_events WHERE account=? AND thread=? AND scope=? AND source=? AND payload IS NOT NULL LIMIT 2",
      )
      .all(this.accountId, threadId, scope, sourceId) as { payload: string }[];
    if (rows.length !== 1 || (await this.scope(threadId)) !== scope) return null;
    return JSON.parse(rows[0].payload) as WeixinBatchEvent;
  }

  /** Explicit terminal-only GC; retain identity tombstones so historical replay cannot
   * become a new event. Quarantine is retained until the caller opts in. */
  purgeTerminal(before: number, includeQuarantined = false): number {
    if (!Number.isSafeInteger(before) || before < 0) throw new Error("Invalid batch cleanup time");
    return this.tx(() => {
      const groups = this.db
        .prepare(
          "SELECT id FROM wx_batch_groups WHERE account=? AND finished_at<=? AND (state='delivered' OR (state='quarantined' AND ?))",
        )
        .all(this.accountId, before, Number(includeQuarantined)) as { id: string }[];
      for (const g of groups) {
        const refs = this.db
          .prepare("SELECT ref FROM wx_batch_attachment_refs WHERE group_id=?")
          .all(g.id) as { ref: string }[];
        for (const row of refs) this.blobs.remove(this.db, row.ref);
        this.db.prepare("DELETE FROM wx_batch_attachment_refs WHERE group_id=?").run(g.id);
        this.db.prepare("UPDATE wx_batch_events SET payload=NULL WHERE group_id=?").run(g.id);
        this.db.prepare("DELETE FROM wx_batch_groups WHERE id=?").run(g.id);
      }
      return groups.length;
    });
  }

  /** Safe aggregate counts; no message body, attachment or credential contents. */
  status(): Record<string, number> {
    const rows = this.db
      .prepare("SELECT state,COUNT(*) AS n FROM wx_batch_groups WHERE account=? GROUP BY state")
      .all(this.accountId) as { state: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.state, r.n]));
  }
}
