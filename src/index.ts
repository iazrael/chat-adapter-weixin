export { WeixinAdapter } from "./adapter.js";
export { createWeixinAdapter } from "./factory.js";
export { WeixinFormatConverter, markdownToPlainText } from "./format-converter.js";
export { startWeixinLogin } from "./login.js";
export { decodeThreadId, encodeThreadId, channelIdFromThreadId } from "./thread-id.js";
export { WeixinProtocolClient } from "./protocol.js";
export type {
  EnrichedWeixinMessage,
  GetUpdatesResp,
  MessageItem,
  ResolvedWeixinAdapterConfig,
  WeixinAdapterConfig,
  WeixinLoginOptions,
  WeixinLoginResult,
  WeixinMessage,
  WeixinPollingConfig,
  WeixinThreadId,
} from "./types.js";
export { WeixinSendError } from "./reliability.js";
export type { WeixinDurableInbound, WeixinConnectionState } from "./reliability.js";
export { WeixinProtocolError, ILINK_PROTOCOL_VERSION } from "./protocol.js";
export { WeixinLoginError } from "./login.js";
export { WeixinMediaError } from "./media.js";

export { WeixinOrderedError, splitReadableText } from "./ordered.js";
export type {
  OrderedInputPart,
  OrderedOptions,
  OrderedReceipt,
  SendPartReceipt,
  SendPartStatus,
} from "./ordered.js";
export type { ImagePreprocessor } from "./image-preprocessor.js";

export { WeixinBatchInbox } from "./batch.js";
export type {
  WeixinObservedEvent,
  WeixinObservation,
  WeixinInboundBatch,
  WeixinBatchOptions,
  WeixinBatchBlobStore,
  WeixinBatchEvent,
  WeixinBatchPart,
  WeixinStoredAttachment,
} from "./batch.js";
export type { WeixinReference } from "./references.js";
