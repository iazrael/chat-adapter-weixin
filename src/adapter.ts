import { freezePlan, freezeOrderedParts, hash, WeixinOrderedError, type OrderedReceipt, type OrderedInputPart } from "./ordered.js";
import {prepareVoiceAttachment} from "./silk.js";
import {references} from "./references.js";
import {isMediaItem} from "./message-utils.js";
import crypto from "node:crypto";
import { extractFiles, extractPostableAttachments, ValidationError } from "@chat-adapter/shared";
import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  ChatInstance,
  EmojiValue,
  FetchOptions,
  FetchResult,
  FormattedContent,
  Logger,
  Lock,
  RawMessage,
  ThreadInfo,
  WebhookOptions,
} from "chat";
import { ConsoleLogger, Message, NotImplementedError } from "chat";
import {
  attachmentFromMessageItem,
  attachmentToBuffer,
  fileUploadToBuffer,
  inferUploadKind,
  safeFilename,
  uploadedToMessageItem,
  uploadBufferToWeixin,
  WeixinMediaError,
} from "./media.js";
import { resolveConfig } from "./config.js";
import { WeixinFormatConverter } from "./format-converter.js";
import {
  bodyFromItemList,
  buildMessageId,
  stableMessageId,
  createClientId,
  getMessageUserId,
  isBotMessage,
} from "./message-utils.js";
import { WeixinProtocolClient, WeixinProtocolError } from "./protocol.js";
import { WeixinRuntimeState } from "./state.js";
import { splitWeixinText, WeixinSendError, type WeixinConnectionState } from "./reliability.js";

import {
  ADAPTER_NAME,
  MessageItemType,
  MessageState,
  MessageType,
  TypingStatus,
  type EnrichedWeixinMessage,
  type MessageItem,
  type ResolvedWeixinAdapterConfig,
  type WeixinAdapterConfig,
  type WeixinFetch,
  type WeixinMessage,
  type WeixinThreadId,
} from "./types.js";
import { channelIdFromThreadId, decodeThreadId, encodeThreadId } from "./thread-id.js";

const activeAccounts = new Set<string>();
const SESSION_PAUSE_MS = 60 * 60 * 1000;

type InternalConfig = WeixinAdapterConfig & {
  protocolClient?: WeixinProtocolClient;
  fetchFn?: WeixinFetch;
};

export class WeixinAdapter implements Adapter<WeixinThreadId, WeixinMessage> {
  readonly name = ADAPTER_NAME;
  readonly userName: string;
  readonly persistThreadHistory = true;

  private readonly config: ResolvedWeixinAdapterConfig;
  private readonly fetchFn: WeixinFetch;
  private loadingAttachment = false;
  private mediaSendPending = false;
  private orderedPending = 0;
  private readonly converter = new WeixinFormatConverter();
  private readonly protocol: WeixinProtocolClient;

  private chat: ChatInstance | null = null;
  private state: WeixinRuntimeState | null = null;
  private logger: Logger;
  private abortController: AbortController | null = null;
  private pollPromise: Promise<void> | null = null;
  private nextPollTimeoutMs: number;
  private inFlightPoll: Promise<void> | null = null;
  private lease: Lock | null = null;
  private leaseTimer: ReturnType<typeof setInterval> | undefined;
  private leaseRenewal: Promise<void> | undefined;
  private leaseLost = false;
  private localPauseUntil = 0;
  private disconnectPromise: Promise<void> | null = null;
  private notifiedStart = false;
  private sendQueue: Promise<unknown> = Promise.resolve();
  private connectionState: WeixinConnectionState = { status: "disconnected" };

  constructor(config: InternalConfig = {}) {
    this.config = resolveConfig(config);
    this.fetchFn = config.fetchFn ?? fetch;
    this.userName = this.config.userName;
    this.logger = this.config.logger ?? new ConsoleLogger("info", ADAPTER_NAME);
    this.protocol =
      config.protocolClient ??
      new WeixinProtocolClient({
        baseUrl: this.config.baseUrl,
        token: this.config.token,
        routeTag: this.config.routeTag,
        fetchFn: config.fetchFn,
        trustedApiOrigins: config.trustedApiOrigins,
      });
    this.nextPollTimeoutMs = this.config.polling.longPollTimeoutMs;
  }

  async initialize(chat: ChatInstance): Promise<void> {
    if (this.chat === chat && !this.abortController?.signal.aborted) return;
    if (this.chat || activeAccounts.has(this.config.accountId)) {
      throw new ValidationError("weixin", "This account already has an initialized adapter");
    }
    activeAccounts.add(this.config.accountId);
    try {
      this.logger = chat.getLogger(ADAPTER_NAME);
      this.state = new WeixinRuntimeState(
        chat.getState(),
        this.config.accountId,
        crypto.createHash("sha256").update(this.config.token).digest("hex"),
        hash(JSON.stringify([this.config.token,this.config.ownerId??null,this.config.baseUrl,this.config.cdnBaseUrl,this.config.orderedSending?.bindingVersion??null])),
      );
      this.lease = await this.state.acquirePollLock();
      if (!this.lease)
        throw new ValidationError("weixin", "Another connection holds this account lease");
      this.leaseLost = false;
      this.localPauseUntil = 0;
      this.chat = chat;
      this.abortController = new AbortController();
      if (this.config.messageBatching) {
        await this.config.messageBatching.start({
          credentialScope: hash(JSON.stringify([this.config.token,this.config.ownerId??null,this.config.baseUrl,this.config.cdnBaseUrl,this.config.orderedSending?.bindingVersion??null])),
          allowsThread:threadId=>{try{this.assertThread(threadId);return true;}catch{return false;}},
          signal: this.abortController.signal, assertActive: () => this.assertSessionActive(),
        });
      }
      this.leaseTimer = setInterval(() => {
        if (!this.leaseRenewal)
          this.leaseRenewal = this.renewLease()
            .catch(() => undefined)
            .finally(() => {
              this.leaseRenewal = undefined;
            });
      }, 30_000);
      this.reportState({ status: "connecting" });
      if (this.config.polling.enabled) {
        this.pollPromise = this.pollLoop(this.abortController.signal).catch(() => {
          if (!this.abortController?.signal.aborted)
            this.logger.error("Weixin polling stopped unexpectedly");
        });
      }
    } catch (error) {
      this.abortController?.abort();
      try { if (this.state && this.lease) await this.state.releasePollLock(this.lease); }
      finally { this.chat = null; this.lease = null; this.abortController=null; activeAccounts.delete(this.config.accountId); this.state = null; }
      throw error;
    }
  }

  private async renewLease(): Promise<void> {
    if (this.leaseLost || !this.lease || !this.state)
      throw new Error("Weixin connection lease lost");
    try {
      if (await this.state.extendPollLock(this.lease)) return;
    } catch {
      /* fail closed on backend failures */
    }
    this.leaseLost = true;
    this.abortController?.abort();
    this.reportState({ status: "disconnected" });
    throw new Error("Weixin connection lease lost");
  }

  async disconnect(): Promise<void> {
    if (this.disconnectPromise) return this.disconnectPromise;
    if (!this.chat) return;
    const task = this.disconnectConnection();
    this.disconnectPromise = task;
    try {
      await task;
    } finally {
      this.disconnectPromise = null;
    }
  }

  private async disconnectConnection(): Promise<void> {
    const state = this.state!;
    this.abortController?.abort();
    try {
      await this.pollPromise?.catch(() => undefined);
      await this.inFlightPoll?.catch(() => undefined);
      await this.config.messageBatching?.stop();
      await this.sendQueue.catch(() => undefined);
      clearInterval(this.leaseTimer);
      await this.leaseRenewal;
      try {
        if (
          this.notifiedStart &&
          !this.leaseLost &&
          Math.max(this.localPauseUntil, await state.pauseUntil()) <= Date.now()
        ) {
          await this.renewLease();
          await this.protocol.notifyStop({ timeoutMs: 5000 });
        }
      } catch {
        this.logger.warn("Weixin stop notification skipped or failed");
      }
    } finally {
      clearInterval(this.leaseTimer);
      try {
        if (this.lease) await state.releasePollLock(this.lease);
      } catch {
        this.logger.warn(
          "Weixin account lease release failed; wait for expiry before reconnecting",
        );
      } finally {
        this.notifiedStart = false;
        this.lease = null;
        this.chat = null;
        this.state = null;
        this.abortController = null;
        this.pollPromise = null;
        activeAccounts.delete(this.config.accountId);
        this.reportState({ status: "disconnected" });
      }
    }
  }

  getConnectionState(): WeixinConnectionState {
    return { ...this.connectionState };
  }

  private reportState(state: WeixinConnectionState): void {
    if (
      this.connectionState.status === state.status &&
      this.connectionState.retryAt === state.retryAt
    )
      return;
    this.connectionState = state;
    try {
      this.config.onConnectionState?.({ ...state });
    } catch {
      this.logger.error("Weixin connection-state observer failed");
    }
  }

  encodeThreadId(data: WeixinThreadId): string {
    return encodeThreadId(data);
  }

  decodeThreadId(threadId: string): WeixinThreadId {
    return decodeThreadId(threadId);
  }

  channelIdFromThreadId(threadId: string): string {
    return channelIdFromThreadId(threadId);
  }

  async handleWebhook(_request: Request, _options?: WebhookOptions): Promise<Response> {
    return Response.json(
      {
        error: "weixin adapter uses long-poll transport; webhook not supported",
      },
      { status: 501 },
    );
  }

  parseMessage(raw: WeixinMessage): Message<WeixinMessage> {
    const enriched = raw as EnrichedWeixinMessage;
    const userId = getMessageUserId(raw);
    const threadId = encodeThreadId({
      accountId: this.config.accountId,
      userId,
    });
    const text = bodyFromItemList(this.config.structuredReferences ? raw.item_list?.map(i=>({...i,ref_msg:undefined})) : raw.item_list);
    const isMe = Boolean(enriched.__isMe);
    const isBot = isMe || isBotMessage(raw);
    const authorUserId = isBot ? raw.from_user_id || this.config.accountId : userId;

    return new Message<WeixinMessage>({
      id: this.eventId(raw, userId),
      threadId,
      text,
      formatted: this.converter.toAst(text),
      raw: {
        ...(this.config.structuredReferences && { references: references(raw.item_list??[]) }),
        message_id: raw.message_id,
        client_id: raw.client_id,
        seq: raw.seq,
        from_user_id: raw.from_user_id,
        to_user_id: raw.to_user_id,
        message_type: raw.message_type,
        message_state: raw.message_state,
        create_time_ms: raw.create_time_ms,
        item_list: [{ type: MessageItemType.TEXT, text_item: { text } }],
      },
      author: {
        userId: authorUserId,
        userName: authorUserId,
        fullName: authorUserId,
        isBot,
        isMe,
      },
      metadata: {
        dateSent: new Date(raw.create_time_ms ?? Date.now()),
        edited: false,
      },
      attachments: [],
    });
  }

  renderFormatted(content: FormattedContent): string {
    return this.converter.fromAst(content);
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<WeixinMessage>> {
    if (this.config.orderedSending) {
      const r = await this.postOrdered(threadId, message, {sendId:createClientId()});
      const last = r.parts[r.parts.length-1];
      return {id:last.messageId ?? last.clientId,threadId,raw:{client_id:last.clientId,message_id:last.messageId,message_type:MessageType.BOT}};
    }
    const files = extractFiles(message);
    const attachments = extractPostableAttachments(message);
    if (files.length || attachments.length) {
      if (!this.config.mediaEnabled)
        throw new NotImplementedError("Weixin media is disabled", "postMessage");
      if (files.length + attachments.length !== 1 || this.converter.renderPostable(message).trim())
        throw new ValidationError("weixin", "Send one attachment at a time, without a caption");
      return this.postMedia(threadId, files[0] ?? attachments[0]);
    }
    return this.postText(threadId, this.converter.renderPostable(message));
  }

  private orderedId(threadId:string,sendId:string,index:number) {
    return "wxo-"+hash(JSON.stringify([this.config.accountId,threadId,sendId,index]));
  }

  async getOrderedReceipt(threadId:string,sendId:string):Promise<OrderedReceipt | null> {
    this.assertInitialized();
    const peer=this.assertThread(threadId);
    if (typeof sendId !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(sendId)) throw new ValidationError("weixin","Invalid send ID");
    const scope=await this.outboundScope(peer);
    await this.assertSessionActive();
    return this.readOrderedReceipt(this.state!.withBindingScope(scope),threadId,peer,sendId,scope);
  }

  private async readOrderedReceipt(state:WeixinRuntimeState,threadId:string,peer:string,sendId:string,binding?:string):Promise<OrderedReceipt|null>{
    const kinds=await state.planKinds(peer,sendId);
    if (!kinds) return null;
    const parts=await Promise.all(kinds.map(async(kind,index)=>{
      const clientId=this.orderedId(threadId,sendId,index);
      const receipt=await state.partReceipt(clientId);
      return {index,clientId,kind,status:receipt?.status ?? "not-attempted" as const,messageId:receipt?.messageId};
    }));
    await this.assertBinding(peer,binding);
    return {sendId,threadId,parts};
  }

  /** The host supplies its durable outbox ID. A whole plan is executed in one send-queue slot. */
  async postOrdered(threadId:string,message:AdapterPostableMessage|readonly OrderedInputPart[],{sendId}:{sendId:string}):Promise<OrderedReceipt> {
    this.assertInitialized();
    const peer=this.assertThread(threadId);
    if (!this.config.orderedSending || typeof sendId !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(sendId)) throw new ValidationError("weixin","Ordered sending disabled or invalid send ID");
    // Bound copied media and waiting work: at most one prepared plan per adapter.
    if (this.orderedPending>=8) throw new ValidationError("weixin","Ordered send queue is full");
    this.orderedPending++;
    const captured=this.captureBinding(peer);
    const run=this.sendQueue.then(async()=>{
      this.assertInitialized();
      await this.assertSessionActive();
      const binding=await captured;
      await this.assertBinding(peer,binding);
      const state=this.state!.withBindingScope(binding);
      if (!await this.replyContext(peer)) throw new ValidationError("weixin","No valid conversation context");
      const parts=await (Array.isArray(message)
        ?freezeOrderedParts(message,this.config.orderedSending!,!!this.config.mediaEnabled,this.abortController!.signal)
        :(()=>{
          const sdkMessage=message as AdapterPostableMessage;
          const text=this.converter.renderPostable(sdkMessage);
          const source=typeof sdkMessage==="object"&&"markdown" in sdkMessage?sdkMessage.markdown:text;
          return freezePlan(text,source,[...extractFiles(sdkMessage),...extractPostableAttachments(sdkMessage)],this.config.orderedSending!,!!this.config.mediaEnabled,this.abortController!.signal);
        })());
      await this.assertSessionActive();
      await state.openPlan(peer,sendId,hash(JSON.stringify(["ordered-v1",this.config.orderedSending?.longTextFileThreshold??null,!!this.config.orderedSending?.imagePreprocessor,parts.map(p=>[p.kind,p.digest])])),parts.map(p=>p.kind));
      for(const [index,p] of parts.entries()) {
        const clientId=this.orderedId(threadId,sendId,index);
        const prior=await state.partReceipt(clientId);
        if(prior?.status==="accepted") continue;
        if(prior) throw new WeixinOrderedError((await this.readOrderedReceipt(state,threadId,peer,sendId,binding))!);
        try {
          await this.assertSessionActive();
          if(binding && await this.outboundScope(peer)!==binding)throw new Error("Weixin binding changed");
          let item:MessageItem;
          if (p.kind==="text") item={type:MessageItemType.TEXT,text_item:{text:p.text}};
          else {
            const upload=await uploadBufferToWeixin({beforeNetwork:()=>this.assertBinding(peer,binding),protocol:this.protocol,fetchFn:this.fetchFn,cdnBaseUrl:this.config.cdnBaseUrl,toUserId:peer,buffer:p.bytes,mediaType:p.mediaType,signal:this.abortController!.signal});
            item=uploadedToMessageItem({uploaded:upload,kind:p.kind,fileName:p.name});
          }
          const context = await this.replyContext(peer);
          if (!context) throw new ValidationError("weixin", "No valid conversation context");
          const raw = await this.sendItems(peer, [item], context, clientId, sendId, index, p.digest, binding, async () => {
            if (!await state.claimPart(clientId)) throw new Error("Ordered part already claimed");
          });
          await state.finishPart(clientId,"accepted",raw.message_id==null?undefined:String(raw.message_id));
        } catch(error) {
          if(error instanceof WeixinSendError && error.outcome==="rejected") await state.finishPart(clientId,"rejected");
          if (error instanceof WeixinProtocolError && (error.errcode===-14 || error.ret===-14)) await this.pauseSession();
          throw new WeixinOrderedError((await this.readOrderedReceipt(state,threadId,peer,sendId,binding))!);
        }
      }
      return (await this.readOrderedReceipt(state,threadId,peer,sendId,binding))!;
    }).finally(()=>{this.orderedPending--;});
    this.sendQueue=run.catch(()=>undefined);
    return run;
  }

  /** One binary message, no implicit caption sends. Reuse sendId only for the same file/conversation. */
  async postMedia(
    threadId: string,
    file: import("chat").FileUpload | Attachment,
    options: { sendId?: string } = {},
  ): Promise<RawMessage<WeixinMessage>> {
    this.assertInitialized();
    if (!this.config.mediaEnabled) throw new ValidationError("weixin", "Weixin media is disabled");
    const userId = this.assertThread(threadId);
    const sendId = options.sendId ?? createClientId();
    if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(sendId))
      throw new ValidationError("weixin", "Invalid send ID");
    if (this.mediaSendPending) throw new ValidationError("weixin", "Another media send is pending");
    this.mediaSendPending = true;
    const captured=this.captureBinding(userId);
    const run = this.sendQueue
      .then(async () => {
        this.assertInitialized();
        await this.assertSessionActive();
        const binding=await captured;
        await this.assertBinding(userId,binding);
        const ctx = await this.replyContext(userId);
        if (!ctx) throw new ValidationError("weixin", "No valid conversation context");
        const buffer =
          "filename" in file ? await fileUploadToBuffer(file) : await attachmentToBuffer(file);
        const name = safeFilename("filename" in file ? file.filename : file.name);
        const { kind, mediaType } = inferUploadKind(
          file.mimeType,
          "type" in file ? file.type : undefined,
        );
        const digest = crypto
          .createHash("sha256")
          .update(JSON.stringify(["media", kind, name]))
          .update(buffer)
          .digest("hex");
        const clientId =
          "wx-" +
          crypto
            .createHash("sha256")
            .update(JSON.stringify([this.config.accountId, userId, sendId, 0]))
            .digest("hex");
        if (!(await this.state!.withBindingScope(binding).validateSendId(userId, sendId, digest)))
          throw new ValidationError("weixin", "Send ID reused with different content");
        const prior = await this.state!.sentStatus(clientId);
        const result = (id?: string): RawMessage<WeixinMessage> => ({
          id: id ?? clientId,
          threadId,
          raw: {
            message_id: id,
            client_id: clientId,
            to_user_id: userId,
            message_type: MessageType.BOT,
          },
        });
        if (prior) {
          if (prior.digest !== digest)
            throw new ValidationError("weixin", "Send ID reused with different content");
          if (prior.status === "accepted") return result(prior.messageId);
          throw new WeixinSendError(
            prior.status === "rejected" ? "rejected" : "uncertain",
            sendId,
            0,
          );
        }
        let uploaded;
        try {
          uploaded = await uploadBufferToWeixin({
            beforeNetwork:()=>this.assertBinding(userId,binding),
            protocol: this.protocol,
            fetchFn: this.fetchFn,
            cdnBaseUrl: this.config.cdnBaseUrl,
            toUserId: userId,
            buffer,
            mediaType,
            signal: this.abortController!.signal,
          });
        } catch (e) {
          if (e instanceof WeixinProtocolError && (e.errcode === -14 || e.ret === -14))
            await this.pauseSession();
          throw new ValidationError(
            "weixin",
            "Weixin media upload did not complete; message not submitted",
          );
        }
        const raw = await this.sendItems(
          userId,
          [uploadedToMessageItem({ uploaded, kind, fileName: name })],
          ctx,
          clientId,
          sendId,
          0,
          digest,binding,
        );
        return result(raw.message_id != null ? String(raw.message_id) : undefined);
      })
      .finally(() => {
        this.mediaSendPending = false;
      });
    this.sendQueue = run.catch(() => undefined);
    return run;
  }

  /** Stable optional sendId is scoped to account and conversation. Unknown results must be reconciled. */
  async postText(
    threadId: string,
    text: string,
    options: { sendId?: string } = {},
  ): Promise<RawMessage<WeixinMessage>> {
    this.assertInitialized();
    const userId = this.assertThread(threadId);
    if (!text.trim()) throw new ValidationError("weixin", "Cannot send an empty Weixin message");
    if (text.length > 400_000)
      throw new ValidationError("weixin", "Weixin message exceeds local safety limit");
    const sendId = options.sendId ?? createClientId();
    if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(sendId))
      throw new ValidationError("weixin", "Invalid send ID");
    const captured=this.captureBinding(userId);
    const run = this.sendQueue.then(async () => {
      this.assertInitialized();
      await this.assertSessionActive();
      const binding=await captured;
      await this.assertBinding(userId,binding);
      const contextToken = await this.replyContext(userId);
      if (!contextToken)
        throw new ValidationError(
          "weixin",
          "No valid conversation context; wait for an inbound message",
        );
      if (
        !(await this.state!.withBindingScope(binding).validateSendId(
          userId,
          sendId,
          crypto.createHash("sha256").update(text).digest("hex"),
        ))
      )
        throw new ValidationError("weixin", "Send ID reused with different content");
      const segments = splitWeixinText(text);
      let lastRaw!: WeixinMessage;
      for (let i = 0; i < segments.length; i++) {
        const clientId = `wx-${crypto
          .createHash("sha256")
          .update(JSON.stringify([this.config.accountId, userId, sendId, i]))
          .digest("hex")}`;
        lastRaw = await this.sendItems(
          userId,
          [{ type: MessageItemType.TEXT, text_item: { text: segments[i] } }],
          contextToken,
          clientId,
          sendId,
          i,undefined,binding,
        );
      }
      return {
        id: buildMessageId(lastRaw),
        threadId,
        raw: { ...lastRaw, context_token: undefined },
      };
    });
    this.sendQueue = run.catch(() => undefined);
    return run;
  }

  async editMessage(
    _threadId: string,
    _messageId: string,
    _message: AdapterPostableMessage,
  ): Promise<RawMessage<WeixinMessage>> {
    throw new NotImplementedError("Weixin does not support editing messages in v1", "editMessage");
  }

  async deleteMessage(_threadId: string, _messageId: string): Promise<void> {
    throw new NotImplementedError(
      "Weixin does not support deleting messages in v1",
      "deleteMessage",
    );
  }

  async addReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string,
  ): Promise<void> {
    throw new NotImplementedError("Weixin reactions are not supported in v1", "addReaction");
  }

  async removeReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string,
  ): Promise<void> {
    throw new NotImplementedError("Weixin reactions are not supported in v1", "removeReaction");
  }

  async fetchMessages(
    _threadId: string,
    _options?: FetchOptions,
  ): Promise<FetchResult<WeixinMessage>> {
    throw new NotImplementedError(
      "Weixin does not support fetching message history",
      "fetchMessages",
    );
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const userId = this.assertThread(threadId);
    const accountId = this.config.accountId;
    return {
      id: threadId,
      channelId: this.channelIdFromThreadId(threadId),
      channelName: userId,
      isDM: true,
      metadata: { accountId, userId },
    };
  }

  async openDM(userId: string): Promise<string> {
    this.assertUser(userId);
    return encodeThreadId({ accountId: this.config.accountId, userId });
  }

  isDM(threadId: string): boolean {
    this.assertThread(threadId);
    return true;
  }

  async startTyping(threadId: string, _status?: string): Promise<void> {
    return this.enqueueTyping(threadId, TypingStatus.TYPING);
  }

  async stopTyping(threadId: string): Promise<void> {
    return this.enqueueTyping(threadId, TypingStatus.CANCEL);
  }

  private async enqueueTyping(threadId: string, status: number): Promise<void> {
    this.assertInitialized();
    const userId = this.assertThread(threadId);
    const captured=this.captureBinding(userId);
    const run = this.sendQueue.then(async () => {
      await this.assertSessionActive();
      const binding=await captured;await this.assertBinding(userId,binding);
      const contextToken = await this.replyContext(userId);
      if (!contextToken) throw new ValidationError("weixin", "No valid conversation context");
      await this.sendTyping(userId, contextToken, status,binding);
    });
    this.sendQueue = run.catch(() => undefined);
    await run;
  }

  private async sendTyping(userId: string, contextToken: string, status: number,binding?:string): Promise<void> {
    const signal = this.abortController!.signal;
    try {
      await this.assertBinding(userId,binding);
      const config = await this.protocol.getConfig(
        { ilinkUserId: userId, contextToken },
        { signal },
      );
      if (!config.typing_ticket) return;
      await this.assertSessionActive();
      if(this.config.messageBatching && await this.replyContext(userId)!==contextToken)
        throw new ValidationError("weixin","Weixin typing authorization changed");
      await this.assertBinding(userId,binding);
      await this.protocol.sendTyping(
        { ilink_user_id: userId, typing_ticket: config.typing_ticket, status },
        { signal },
      );
    } catch (error) {
      if (error instanceof WeixinProtocolError && (error.ret === -14 || error.errcode === -14))
        await this.pauseSession();
      throw error;
    }
  }

  private async pauseSession(): Promise<void> {
    const until = Date.now() + SESSION_PAUSE_MS;
    this.localPauseUntil = until;
    this.reportState({ status: "reauthorization-required", retryAt: until });
    await this.state!.pause(until);
  }

  private async pollLoop(signal: AbortSignal): Promise<void> {
    let consecutiveFailures = 0;
    let startAttempted = false;
    while (!signal.aborted) {
      try {
        const until = Math.max(this.localPauseUntil, await this.state!.pauseUntil());
        if (until > Date.now()) {
          this.reportState({
            status: "reauthorization-required",
            retryAt: until,
          });
          await sleep(until - Date.now(), signal);
          continue;
        }
        if (!startAttempted) {
          startAttempted = true;
          try {
            await this.protocol.notifyStart({ signal });
            this.notifiedStart = true;
          } catch {
            if (!signal.aborted) this.logger.warn("Weixin start notification failed");
          }
        }
        signal.throwIfAborted();
        const started = Date.now();
        await this.pollOnce(signal);
        consecutiveFailures = 0;
        const throttle = 100 - (Date.now() - started);
        if (throttle > 0) await sleep(throttle, signal);
      } catch {
        if (signal.aborted) return;
        if (
          this.connectionState.status === "reauthorization-required" &&
          (this.connectionState.retryAt ?? 0) > Date.now()
        ) {
          await sleep(Math.min(this.connectionState.retryAt! - Date.now(), 60_000), signal);
          continue;
        }
        consecutiveFailures += 1;
        const delay =
          consecutiveFailures >= this.config.polling.maxConsecutiveFailures
            ? this.config.polling.backoffDelayMs
            : this.config.polling.retryDelayMs;
        if (consecutiveFailures >= this.config.polling.maxConsecutiveFailures)
          consecutiveFailures = 0;
        this.reportState({ status: "retrying", retryAt: Date.now() + delay });
        this.logger.error("Weixin polling failed; retry scheduled");
        await sleep(delay, signal);
      }
    }
  }

  async pollOnce(signal?: AbortSignal): Promise<void> {
    this.assertInitialized();
    if (this.inFlightPoll) throw new ValidationError("weixin", "A poll is already running");
    const combined = signal
      ? AbortSignal.any([signal, this.abortController!.signal])
      : this.abortController!.signal;
    const task = this.pollBatch(combined);
    this.inFlightPoll = task;
    try {
      await task;
    } finally {
      this.inFlightPoll = null;
    }
  }

  private async pollBatch(signal: AbortSignal): Promise<void> {
    await this.assertSessionActive();
    signal.throwIfAborted();
    const getUpdatesBuf = await this.state!.getUpdatesBuf();
    const resp = await this.protocol.getUpdates({
      getUpdatesBuf,
      timeoutMs: this.nextPollTimeoutMs,
      signal,
    });
    signal.throwIfAborted();
    if (resp.ret === -14 || resp.errcode === -14) {
      await this.pauseSession();
      throw new Error("Weixin session stale; reauthorize");
    }
    if (
      (resp.ret !== undefined && resp.ret !== 0) ||
      (resp.errcode !== undefined && resp.errcode !== 0)
    ) {
      throw new Error("Weixin getUpdates rejected");
    }
    if (Number.isSafeInteger(resp.longpolling_timeout_ms) && resp.longpolling_timeout_ms! >= 1000) {
      this.nextPollTimeoutMs = Math.min(resp.longpolling_timeout_ms!, 120000);
    }
    const incoming=resp.msgs??[];
    const batching=this.config.messageBatching;
    // The page is already here; serial CDN loads must not distort the arrival
    // of later messages. Reservations are bounded, scope/identity-only hints,
    // never ACKs or permission to download. Release them on every error path.
    const page: WeixinMessage[] = [];
    for(let offset=0;offset<incoming.length;offset+=128){
      const slice=incoming.slice(offset,offset+128);
      const echo=await Promise.all(slice.map(raw=>raw?.client_id?this.state!.isSentClientId(raw.client_id):false));
      page.push(...slice.filter((_,i)=>!echo[i]));
    }
    const release=batching?.observe(page.flatMap(raw=>{
      if(!this.validInbound(raw)||!stableMessageId(raw)||!Array.isArray(raw.item_list))return [];
      if(!this.config.mediaEnabled && !raw.item_list.some(i=>i?.type===MessageItemType.TEXT))return [];
      const threadId=this.encodeThreadId({accountId:this.config.accountId,userId:raw.from_user_id!});
      return [{threadId,eventId:this.eventId(raw,raw.from_user_id!),text:raw.item_list.length>100?"":this.inboundText(raw.item_list)}];
    }));
    try {
      await release?.ready;
      for(const raw of page){signal.throwIfAborted();await this.processInbound(raw);}
    } finally {release?.();}
    await this.renewLease();
    signal.throwIfAborted();
    if (typeof resp.get_updates_buf === "string")
      await this.state!.setUpdatesBuf(resp.get_updates_buf);
    this.reportState({ status: "connected" });
  }

  private eventId(raw: WeixinMessage, userId: string): string {
    return `wx-${crypto
      .createHash("sha256")
      .update(JSON.stringify([this.config.accountId, userId, buildMessageId(raw)]))
      .digest("hex")}`;
  }

  private validInbound(raw:WeixinMessage):boolean{
    return !!raw && !raw.group_id && !raw.delete_time_ms && raw.message_type===MessageType.USER &&
      (raw.message_state===undefined || raw.message_state===MessageState.FINISH) &&
      validUser(raw.from_user_id) && raw.from_user_id!==this.config.accountId &&
      (!raw.to_user_id || raw.to_user_id===this.config.accountId) &&
      (!this.config.ownerId || raw.from_user_id===this.config.ownerId);
  }
  private inboundText(items:MessageItem[]):string{
    return bodyFromItemList((this.config.structuredReferences ? items.map(i=>({...i,ref_msg:undefined})) : items).filter(
      i=>i?.type===MessageItemType.TEXT || (this.config.mediaEnabled && i?.type===MessageItemType.VOICE)));
  }
  private async processInbound(raw: WeixinMessage): Promise<void> {
    if (!this.chat || !this.state || !this.validInbound(raw)) return;
    const userId = raw.from_user_id!;
    // Filter account, sender and conversation before constructing any attachment capability.
    if (
      !Array.isArray(raw.item_list) ||
      (!this.config.mediaEnabled &&
        !raw.item_list.some((item) => item?.type === MessageItemType.TEXT))
    )
      return;
    const stableId = stableMessageId(raw);
    if (stableId === undefined) {
      // A malformed entry must neither cause side effects nor block all later DMs.
      this.logger.warn("Skipped malformed Weixin inbound item: missing stable message identity");
      return;
    }
    const eventId = this.eventId(raw, userId);
    const batching=this.config.messageBatching;
    if (!batching && await this.state.received(eventId)) return;
    // Limit untrusted descriptors before expanding them or fetching any media.
    if (batching && raw.item_list.length>100) {
      await batching.ingest({threadId:encodeThreadId({accountId:this.config.accountId,userId}),eventId,sourceId:stableId,
        text:"",attachments:[],attachmentFailures:[{index:0,code:"item-count-limit"}]});
      return;
    }
    const text=this.inboundText(raw.item_list);
    const enriched = this.state.enrichMessage(
      {
        message_id: raw.message_id,
        client_id: raw.client_id,
        seq: raw.seq,
        from_user_id: raw.from_user_id,
        to_user_id: raw.to_user_id,
        message_type: raw.message_type,
        message_state: raw.message_state,
        create_time_ms: raw.create_time_ms,
        item_list: [{ type: MessageItemType.TEXT, msg_id: stableId, text_item: { text } }],
      },
      false,
    );
    const parsed = this.parseMessage(enriched);
    if (this.config.structuredReferences) parsed.raw.references=references(raw.item_list);
    const parts:({type:"text";index:number;text:string}|{type:"attachment";index:number})[]=[];
    const signal=this.abortController!.signal;
    const guard=()=>this.assertSessionActive();
    for(const [idx,item] of raw.item_list.entries()) {
      if (!item) continue;
      const body=bodyFromItemList([this.config.structuredReferences?{...item,ref_msg:undefined}:item]);
      if (body && (item.type===MessageItemType.TEXT || this.config.mediaEnabled)) parts.push({type:"text",index:idx,text:body});
      if (!this.config.mediaEnabled) continue;
      const ref=parsed.raw.references?.find(r=>r.itemIndex===idx);
      const descriptors=[{item,quoted:false},...(ref?.media && item.ref_msg?.message_item?[{item:item.ref_msg.message_item,quoted:true}]:[])];
      for(const descriptor of descriptors) {
        if(!isMediaItem(descriptor.item))continue;
        let attachment: Attachment|null;
        try {
          attachment=attachmentFromMessageItem({
            item:descriptor.item,cdnBaseUrl:this.config.cdnBaseUrl,fetchFn:this.fetchFn,signal,
            gate:async(run)=>{
              if(this.loadingAttachment) throw new WeixinMediaError("retryable","download-busy");
              this.loadingAttachment=true;
              try {
                try { await guard(); } catch {throw new WeixinMediaError("retryable","session-unavailable");}
                return await run();
              } finally {this.loadingAttachment=false;}
            }
          });
        } catch {attachment=null;}
        if(!attachment) {
          if(!batching || descriptor.item.voice_item?.text)continue;
          // Keep a failed slot at the same ordinal as its incoming descriptor;
          // interleaved text, quote metadata and subsequent media keep their indices.
          attachment={type:descriptor.item.type===MessageItemType.IMAGE?"image":descriptor.item.type===MessageItemType.VIDEO?"video":descriptor.item.type===MessageItemType.VOICE?"audio":"file",
            name:"unavailable",fetchData:async()=>{throw new WeixinMediaError("permanent","invalid-attachment");}};

        }
        if(!batching && this.config.voiceFormat==="wav" && attachment.mimeType==="audio/silk") {
          // A permanently invalid CDN descriptor must not poison the poll cursor.
          try {attachment=await prepareVoiceAttachment(attachment,signal,guard);}
          catch(error){if(error instanceof WeixinMediaError && error.outcome==="permanent")continue;throw error;}
        }
        const index=parsed.attachments.push(attachment)-1;
        if(descriptor.quoted && ref?.media)ref.media.attachmentIndex=index;
        else parts.push({type:"attachment",index});
      }
    }
    if (!batching && !parsed.text.trim() && !parsed.attachments.length) return;
    const threadId = encodeThreadId({
      accountId: this.config.accountId,
      userId,
    });
    if(batching){
      await batching.ingest({threadId,eventId,sourceId:stableId,text:parsed.text,attachments:parsed.attachments,
        prepareAttachment:this.config.voiceFormat==="wav"?(a:Attachment)=>prepareVoiceAttachment(a,signal,guard):undefined,
        prepareContext:typeof raw.context_token==="string" && raw.context_token ?
          (scope:string)=>this.state!.setContextToken(userId,raw.context_token!,scope):undefined,
        references:parsed.raw.references,parts});
      return;
    }
    if (typeof raw.context_token === "string" && raw.context_token)
      await this.state.setContextToken(userId, raw.context_token);
    if (this.config.durableInbound) {
      await this.config.durableInbound({
        accountId: this.config.accountId,
        eventId,
        threadId,
        message: parsed,
      });
    } else {
      // Unlike the durable inbox, an ordinary handler cannot safely be replayed: it may have
      // run tools or posted a reply before a timeout. Record intent before entering user code.
      if (!(await this.state.claimDispatch(eventId))) return;
      try {
        await this.chat.processMessage(this, threadId, () => Promise.resolve(parsed), {
          deduplicate: false,
          propagateHandlerErrors: true,
        });
      } catch {
        this.logger.error(`Weixin handler outcome uncertain; reconcile event ${eventId} manually`);
        await this.state.markUncertain(eventId);
        return;
      }
    }
    await this.state.markReceived(eventId);
  }

  private async sendItems(
    toUserId: string,
    itemList: MessageItem[],
    contextToken: string,
    clientId: string,
    sendId: string,
    index: number,
    contentDigest?: string,
    binding?:string,
    claimOrderedPart?: () => Promise<void>,
  ): Promise<WeixinMessage> {
    const raw: WeixinMessage = {
      from_user_id: "",
      to_user_id: toUserId,
      client_id: clientId,
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      item_list: itemList,
      context_token: contextToken,
      create_time_ms: Date.now(),
    };
    const digest =
      contentDigest ?? crypto.createHash("sha256").update(JSON.stringify(itemList)).digest("hex");
    await this.assertSessionActive();
    if(binding && (await this.outboundScope(toUserId)!==binding || await this.replyContext(toUserId)!==contextToken))
      throw new ValidationError("weixin","Weixin reply authorization changed");
    await claimOrderedPart?.();
    if (!(await this.state!.claimSend(clientId, digest))) {
      const prior = await this.state!.sentStatus(clientId);
      if (prior && prior.digest !== digest)
        throw new ValidationError("weixin", "Send ID reused with different content");
      if (prior?.status === "accepted") return { ...raw, message_id: prior.messageId };
      throw new WeixinSendError(
        prior?.status === "rejected" ? "rejected" : "uncertain",
        sendId,
        index,
      );
    }
    try {
      await this.assertBinding(toUserId,binding);
      const response = await this.protocol.sendMessage(
        { msg: raw },
        { signal: this.abortController!.signal },
      );
      raw.message_id = response.message_id;
      await this.state!.markSentClientId(clientId, "accepted", digest, response.message_id);
    } catch (error) {
      if (
        error instanceof WeixinProtocolError &&
        (error.kind === "business" ||
          (error.kind === "http" &&
            error.status !== undefined &&
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 408 &&
            error.status !== 429))
      ) {
        if (error.errcode === -14 || error.ret === -14) {
          await this.pauseSession();
        }
        await this.state!.markSentClientId(clientId, "rejected", digest);
        throw new WeixinSendError("rejected", sendId, index);
      }
      throw new WeixinSendError("uncertain", sendId, index);
    }
    return raw;
  }

  rehydrateAttachment(attachment: Attachment): Attachment {
    return {
      ...attachment,
      url: undefined,
      fetchMetadata: undefined,
      fetchData: undefined,
    };
  }

  private assertUser(userId: string): void {
    if (
      !validUser(userId) ||
      userId === this.config.accountId ||
      (this.config.ownerId && userId !== this.config.ownerId)
    ) {
      throw new ValidationError(
        "weixin",
        "Conversation identity is not authorized for this account",
      );
    }
  }

  private assertThread(threadId: string): string {
    const { accountId, userId } = decodeThreadId(threadId);
    if (accountId !== this.config.accountId)
      throw new ValidationError("weixin", "Thread belongs to a different account");
    this.assertUser(userId);
    return userId;
  }

  private captureBinding(userId:string){
    const promise=this.outboundScope(userId);
    // Keep FIFO admission, even when the host ACL is asynchronously checked. A
    // rejection may arrive before the queue slot runs and must not be unhandled.
    void promise.catch(()=>{});
    return promise;
  }
  private async assertBinding(userId:string,expected?:string){
    if(expected!==undefined && await this.outboundScope(userId)!==expected)
      throw new ValidationError("weixin","Weixin authorization changed");
  }
  private async outboundScope(userId:string):Promise<string|undefined>{
    const batching=this.config.messageBatching;
    if(!batching)return undefined;
    const scope=await batching.authorizedScope(this.encodeThreadId({accountId:this.config.accountId,userId}));
    if(!scope)throw new ValidationError("weixin","Weixin recipient is not authorized");
    return scope;
  }
  private async replyContext(userId:string):Promise<string|undefined>{
    const batching=this.config.messageBatching;
    const scope=batching?await batching.authorizedScope(this.encodeThreadId({accountId:this.config.accountId,userId})):undefined;
    if(batching&&!scope)return undefined;
    return this.state!.getContextToken(userId,scope??undefined);
  }
  private async assertSessionActive(): Promise<void> {
    this.abortController!.signal.throwIfAborted();
    await this.renewLease();
    this.abortController!.signal.throwIfAborted();
    const until = Math.max(this.localPauseUntil, await this.state!.pauseUntil());
    if (until > Date.now()) {
      this.reportState({ status: "reauthorization-required", retryAt: until });
      throw new Error("Weixin session stale; reauthorize");
    }
  }

  private assertInitialized(): void {
    if (!this.chat || !this.state || this.abortController?.signal.aborted) {
      throw new Error("WeixinAdapter is not initialized");
    }
  }
}

function validUser(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    !/[\s\x00-\x1f]/.test(value)
  );
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = () => {
      clearTimeout(timeout);
      reject(signal.reason);
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}
