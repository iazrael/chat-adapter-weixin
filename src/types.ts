import type { Logger } from "chat";
import type { WeixinDurableInbound, WeixinConnectionState } from "./reliability.js";

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
export const DEFAULT_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
export const DEFAULT_BOT_TYPE = "3";
export const DEFAULT_BOT_USERNAME = "weixin-bot";
export const ADAPTER_NAME = "weixin";

export interface WeixinAdapterConfig {
  /** Explicit opt-in; default remains text only. */
  mediaEnabled?: boolean;
  /** Opt in to ordered multi-message posting. Use postOrdered and a stable ID for durable retries. */
  orderedSending?: import("./ordered.js").OrderedOptions;
  /** Separate quoted content from this message. */
  structuredReferences?: boolean;
  voiceFormat?: "original"|"wav";
  messageBatching?: import("./batch.js").WeixinBatchInbox;
  ownerId?: string;
  durableInbound?: WeixinDurableInbound;
  onConnectionState?: (state: WeixinConnectionState) => void;
  trustedApiOrigins?: readonly string[];
  accountId?: string;
  token?: string;
  baseUrl?: string;
  cdnBaseUrl?: string;
  userName?: string;
  botType?: string;
  routeTag?: string | number;
  polling?: WeixinPollingConfig;
  logger?: Logger;
}

export interface WeixinPollingConfig {
  enabled?: boolean;
  longPollTimeoutMs?: number;
  retryDelayMs?: number;
  backoffDelayMs?: number;
  maxConsecutiveFailures?: number;
}

export interface ResolvedWeixinAdapterConfig {
  /** Explicit opt-in; default remains text only. */
  mediaEnabled?: boolean;
  /** Opt in to ordered multi-message posting. Use postOrdered and a stable ID for durable retries. */
  orderedSending?: import("./ordered.js").OrderedOptions;
  /** Separate quoted content from this message. */
  structuredReferences?: boolean;
  voiceFormat?: "original"|"wav";
  messageBatching?: import("./batch.js").WeixinBatchInbox;
  ownerId?: string;
  durableInbound?: WeixinDurableInbound;
  onConnectionState?: (state: WeixinConnectionState) => void;
  trustedApiOrigins?: readonly string[];
  accountId: string;
  token: string;
  baseUrl: string;
  cdnBaseUrl: string;
  userName: string;
  botType: string;
  routeTag?: string | number;
  polling: Required<WeixinPollingConfig>;
  logger?: Logger;
}

export interface WeixinThreadId {
  accountId: string;
  userId: string;
}

export interface BaseInfo {
  channel_version?: string;
  bot_agent?: string;
}

export const UploadMediaType = {
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
  VOICE: 4,
} as const;

export const MessageType = {
  NONE: 0,
  USER: 1,
  BOT: 2,
} as const;

export const MessageItemType = {
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
} as const;

export const MessageState = {
  NEW: 0,
  GENERATING: 1,
  FINISH: 2,
} as const;

export const TypingStatus = {
  TYPING: 1,
  CANCEL: 2,
} as const;

export interface CDNMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
  full_url?: string;
}

export interface TextItem {
  text?: string;
}

export interface ImageItem {
  media?: CDNMedia;
  thumb_media?: CDNMedia;
  aeskey?: string;
  url?: string;
  mid_size?: number;
  thumb_size?: number;
  thumb_height?: number;
  thumb_width?: number;
  hd_size?: number;
}

export interface VoiceItem {
  media?: CDNMedia;
  encode_type?: number;
  bits_per_sample?: number;
  sample_rate?: number;
  playtime?: number;
  text?: string;
}

export interface FileItem {
  media?: CDNMedia;
  file_name?: string;
  md5?: string;
  len?: string;
}

export interface VideoItem {
  media?: CDNMedia;
  video_size?: number;
  play_length?: number;
  video_md5?: string;
  thumb_media?: CDNMedia;
  thumb_size?: number;
  thumb_height?: number;
  thumb_width?: number;
}

export interface PartialText { start:string; end:string; startindex:number; endindex:number; quotemd5:string }
export interface RefMessage {
  svr_id?:string; partial_text?:PartialText;
  message_item?: MessageItem;
  title?: string;
}

export interface MessageItem {
  type?: number;
  create_time_ms?: number;
  update_time_ms?: number;
  is_completed?: boolean;
  msg_id?: string;
  ref_msg?: RefMessage;
  text_item?: TextItem;
  image_item?: ImageItem;
  voice_item?: VoiceItem;
  file_item?: FileItem;
  video_item?: VideoItem;
}

export interface WeixinMessage {
  /** Sanitized structured inbound metadata; never a transport capability. */
  references?: import("./references.js").WeixinReference[];
  seq?: number;
  message_id?: number | string;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  update_time_ms?: number;
  delete_time_ms?: number;
  session_id?: string;
  group_id?: string;
  message_type?: number;
  message_state?: number;
  item_list?: MessageItem[];
  context_token?: string;
}

export interface EnrichedWeixinMessage extends WeixinMessage {
  __isMe?: boolean;
}

export interface GetUpdatesReq {
  get_updates_buf?: string;
}

export interface GetUpdatesResp {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

export interface SendMessageReq {
  msg?: WeixinMessage;
}

export interface GetUploadUrlReq {
  filekey?: string;
  media_type?: number;
  to_user_id?: string;
  rawsize?: number;
  rawfilemd5?: string;
  filesize?: number;
  thumb_rawsize?: number;
  thumb_rawfilemd5?: string;
  thumb_filesize?: number;
  no_need_thumb?: boolean;
  aeskey?: string;
}

export interface GetUploadUrlResp {
  upload_param?: string;
  thumb_upload_param?: string;
  upload_full_url?: string;
}

export interface GetConfigResp {
  ret?: number;
  errmsg?: string;
  typing_ticket?: string;
}

export interface SendTypingReq {
  ilink_user_id?: string;
  typing_ticket?: string;
  status?: number;
}

export interface SendTypingResp {
  ret?: number;
  errmsg?: string;
}

export interface WeixinLoginOptions {
  botType?: string;
  timeoutMs?: number;
  verbose?: boolean;
  onQRCode?: (qrCodeUrl: string) => void | Promise<void>;
  /** The operator must expressly choose other-owner binding. */
  bindOwnerMode?: "self" | "other";
  verifyPin?: boolean;
  onRealNameQRCode?: (content: string, signal: AbortSignal) => void | Promise<void>;
  onVerifyCode?: (request: { retry: boolean; signal: AbortSignal }) => string | Promise<string>;
  onStatus?: (status: QRStatusResponse["status"]) => void | Promise<void>;
  signal?: AbortSignal;
  routeTag?: string | number;
  trustedApiOrigins?: readonly string[];
  /** Only include credentials for this intended binding, never all host accounts. */
  localTokenList?: readonly string[];
  saveCredentials?: (result: WeixinLoginResult, signal: AbortSignal) => void | Promise<void>;
  fetchFn?: typeof fetch;
}

export interface WeixinLoginResult {
  accountId: string;
  token: string;
  baseUrl: string;
  userId?: string;
}

export interface QRCodeResponse {
  qrcode: string;
  qrcode_img_content: string;
}

export interface QRStatusResponse {
  status:
    | "wait"
    | "scaned"
    | "confirmed"
    | "expired"
    | "scaned_but_redirect"
    | "need_verifycode"
    | "confirmed_but_need_verifycode"
    | "verify_code_blocked"
    | "binded_redirect";
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
  redirect_host?: string;
}

export interface UploadedFileInfo {
  filekey: string;
  downloadEncryptedQueryParam: string;
  aeskey: string;
  fileSize: number;
  fileSizeCiphertext: number;
}

export type WeixinFetch = typeof fetch;

export interface WeixinProtocolOptions {
  baseUrl: string;
  token?: string;
  routeTag?: string | number;
  fetchFn?: WeixinFetch;
  channelVersion?: string;
  botAgent?: string;
  trustedApiOrigins?: readonly string[];
}

export interface WeixinApiOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface WeixinSendMessageResp {
  message_id?: string;
  ret?: number;
  errcode?: number;
}
