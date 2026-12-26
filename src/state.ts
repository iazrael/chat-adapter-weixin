import type { StateAdapter, Lock } from "chat";
import type { EnrichedWeixinMessage, WeixinMessage } from "./types.js";

const CONTEXT_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function segment(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

export class WeixinRuntimeState {
  constructor(
    private readonly state: StateAdapter,
    private readonly accountId: string,
    private readonly credentialId = "",
    private readonly bindingId = credentialId,
  ) {}

  withBindingScope(scope?: string) {
    return scope ? new WeixinRuntimeState(this.state,this.accountId,this.credentialId,JSON.stringify([this.bindingId,scope])) : this;
  }

  private key(...parts: string[]): string {
    return ["weixin-v3", segment(this.accountId), ...parts.map(segment)].join(":");
  }

  async getUpdatesBuf(): Promise<string> {
    return (await this.state.get<string>(this.key("cursor"))) ?? "";
  }

  async setUpdatesBuf(value: string): Promise<void> {
    await this.state.set(this.key("cursor"), value);
  }

  async setContextToken(userId: string, token: string, bindingScope?:string): Promise<void> {
    if (!userId || !token) return;
    await this.state.set(
      this.key("context", this.credentialId, userId,...(bindingScope?[bindingScope]:[])),
      token,
      CONTEXT_TOKEN_TTL_MS,
    );
  }

  async getContextToken(userId: string, bindingScope?:string): Promise<string | undefined> {
    return (
      (await this.state.get<string>(this.key("context", this.credentialId, userId,...(bindingScope?[bindingScope]:[])))) ?? undefined
    );
  }

  async sentStatus(
    clientId: string,
  ): Promise<{
    status: "pending" | "accepted" | "rejected";
    digest: string;
    messageId?: string;
  } | null> {
    return this.state.get(this.key("sent", clientId));
  }

  async claimSend(clientId: string, digest: string): Promise<boolean> {
    return this.state.setIfNotExists(
      this.key("sent", clientId),
      { status: "pending", digest },
    );
  }

  async markSentClientId(
    clientId: string,
    status: "accepted" | "rejected",
    digest: string,
    messageId?: string,
  ): Promise<void> {
    await this.state.set(
      this.key("sent", clientId),
      { status, digest, messageId },
    );
  }

  // The pre-0.3 key is the first atomic guard. Keep the old digest format
  // so existing receipts remain replay-safe. New uses reserve it permanently.
  private async reserveSendBody(userId: string, sendId: string, digest: string): Promise<boolean> {
    const key = this.key("send-body", userId, sendId);
    if (await this.state.setIfNotExists(key, digest)) return true;
    return (await this.state.get<string>(key)) === digest;
  }

  async validateSendId(userId: string, sendId: string, digest: string): Promise<boolean> {
    // A durable type/content/binding guard survives expiry of old send-body keys.
    const guard = this.key("send-guard-v1", userId, sendId);
    const expected = JSON.stringify(["legacy", this.bindingId, digest]);
    const existing = await this.state.get<string>(guard);
    if (existing !== null && existing !== expected) return false;
    // Old stores used 30-day claims. If an old body exists but there is
    // no v1 guard, we cannot distinguish an expired accepted child from an
    // unattempted child. Refuse migration rather than resending it.
    if (existing===null) {
      if (!(await this.state.setIfNotExists(this.key("send-body",userId,sendId),digest))) return false;
    } else if (!(await this.reserveSendBody(userId, sendId, digest))) return false;
    if (await this.state.setIfNotExists(guard, expected)) return true;
    return (await this.state.get<string>(guard)) === expected;
  }

  async openPlan(user: string, id: string, fingerprint: string, kinds: string[]): Promise<void> {
    const guard = this.key("send-guard-v1",user,id);
    const digest = "ordered-v1:" + fingerprint;
    const expected=JSON.stringify(["ordered-v1",this.bindingId,fingerprint]);
    const wrong = () => new Error("Ordered send ID reused with different content or authorization");
    const existing=await this.state.get<string>(guard);
    if(existing!==null&&existing!==expected)throw wrong();
    if(!(await this.reserveSendBody(user,id,digest)))throw wrong();
    if(!(await this.state.setIfNotExists(guard,expected))&&(await this.state.get<string>(guard))!==expected)throw wrong();
    const key=this.key("ordered-plan",user,id);
    if(await this.state.setIfNotExists(key,{schemaVersion:1,bindingId:this.bindingId,fingerprint,kinds}))return;
    const prev=await this.state.get<{bindingId:string;fingerprint:string}>(key);
    if(prev?.bindingId!==this.bindingId||prev.fingerprint!==fingerprint)throw wrong();
  }
  async planKinds(user:string,id:string) {
    const plan=await this.state.get<{bindingId:string;kinds:import("./ordered.js").SendPartReceipt["kind"][]}>(this.key("ordered-plan",user,id));
    if(plan&&plan.bindingId!==this.bindingId)throw new Error("Ordered receipt belongs to a different authorization");
    return plan?.kinds;
  }
  async partReceipt(id: string) {
    return this.state.get<{status:"uncertain"|"rejected"|"accepted";messageId?:string}>(this.key("ordered-part",id));
  }
  async claimPart(id: string) {
    return this.state.setIfNotExists(this.key("ordered-part",id), {status:"uncertain"});
  }
  async finishPart(id: string, status:"accepted"|"rejected", messageId?:string) {
    await this.state.set(this.key("ordered-part",id), {status,messageId});
  }

  async acquirePollLock(): Promise<Lock | null> {
    return this.state.acquireLock(this.key("poll-lock"), 180_000);
  }
  async extendPollLock(lock: Lock): Promise<boolean> {
    return this.state.extendLock(lock, 180_000);
  }
  async releasePollLock(lock: Lock): Promise<void> {
    await this.state.releaseLock(lock);
  }

  async isSentClientId(clientId?: string): Promise<boolean> {
    return !!clientId && Boolean(await this.sentStatus(clientId));
  }

  async received(eventId: string): Promise<boolean> {
    return Boolean(await this.state.get(this.key("received", eventId)));
  }

  async claimDispatch(eventId: string): Promise<boolean> {
    // Once claimed, the handler may already have performed external side effects.
    return this.state.setIfNotExists(this.key("received", eventId), "dispatch-started", CONTEXT_TOKEN_TTL_MS);
  }

  async markUncertain(eventId: string): Promise<void> {
    await this.state.set(this.key("received", eventId), "needs-reconciliation", CONTEXT_TOKEN_TTL_MS);
  }

  async markReceived(eventId: string): Promise<void> {
    await this.state.set(this.key("received", eventId), true, CONTEXT_TOKEN_TTL_MS);
  }

  async pauseUntil(): Promise<number> {
    return (await this.state.get<number>(this.key("pause", this.credentialId))) ?? 0;
  }

  async pause(until: number): Promise<void> {
    await this.state.set(this.key("pause", this.credentialId), until);
  }

  enrichMessage(raw: WeixinMessage, isMe: boolean): EnrichedWeixinMessage {
    return { ...raw, context_token: undefined, __isMe: isMe };
  }
}
