import crypto, { createCipheriv, createDecipheriv } from "node:crypto";
import { ValidationError } from "@chat-adapter/shared";
import type { Attachment, FileUpload } from "chat";
import {
  DEFAULT_CDN_BASE_URL,
  MessageItemType,
  UploadMediaType,
  type CDNMedia,
  type GetUploadUrlResp,
  type MessageItem,
  type UploadedFileInfo,
  type WeixinFetch,
} from "./types.js";
import type { WeixinProtocolClient } from "./protocol.js";
export const MAX_MEDIA = 8 * 1024 * 1024;
const CDN = new URL(DEFAULT_CDN_BASE_URL).origin;
const invalid = (msg: string) => new ValidationError("weixin", msg);

/** A sanitized classification for durable inbox implementations; no URL, key, or raw cause. */
export class WeixinMediaError extends Error {
  constructor(readonly outcome: "permanent" | "retryable" | "cancelled", readonly code: string) {
    super(`Weixin attachment ${outcome}: ${code}`);
    this.name = "WeixinMediaError";
  }
}
function cdnUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw invalid("Invalid Weixin media endpoint");
  }
  if (
    raw.length > 16384 ||
    /[\\\s]/.test(raw) ||
    u.origin !== CDN ||
    u.username ||
    u.password ||
    u.hash ||
    !raw.startsWith(CDN + "/")
  )
    throw invalid("Untrusted Weixin media endpoint");
  return u.href;
}
export function safeFilename(input?: unknown): string {
  const leaf = (typeof input === "string" ? input : "")
    .normalize("NFC")
    .split(/[\\/]/)
    .pop()!
    .replace(/[\p{C}<>:"|?*]/gu, "_")
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 100);
  return !leaf || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(leaf)
    ? "attachment.bin"
    : leaf;
}
function sized(n: number) {
  if (!Number.isSafeInteger(n) || n <= 0 || n > MAX_MEDIA)
    throw invalid("Weixin media size outside local limit");
}
function timeout(signal?: AbortSignal) {
  return AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
}
async function readCapped(res: Response, max: number, signal: AbortSignal) {
  const cancel = () => {
    void res.body?.cancel().catch(() => {});
  };
  if (res.status === 408 || res.status === 429 || res.status >= 500) {
    cancel();
    throw new WeixinMediaError("retryable", "cdn-unavailable");
  }
  if (!res.ok || !res.body || Number(res.headers.get("content-length")) > max) {
    cancel();
    throw invalid("Weixin media response refused");
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0,
    complete = false;
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        complete = true;
        break;
      }
      total += value.byteLength;
      if (total > max) throw invalid("Weixin media exceeds byte limit");
      if (value.byteLength) chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } finally {
    if (!complete) abort();
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

export function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Parse CDNMedia.aes_key into a raw 16-byte AES key.
 *
 * Two encodings appear on the wire (see @tencent-weixin/openclaw-weixin):
 *   - base64(raw 16 bytes)           → images (aes_key from media field)
 *   - base64(32-char hex string)     → file / voice / video
 *
 * In the second case, base64-decoding yields 32 ASCII hex chars which must
 * then be parsed as hex to recover the actual 16-byte key.
 */
export function parseAesKey(aesKeyBase64: string): Buffer {
  if (typeof aesKeyBase64 !== "string" || aesKeyBase64.length > 44)
    throw invalid("Malformed Weixin media key");
  const decoded = Buffer.from(aesKeyBase64, "base64");
  if (decoded.toString("base64") !== aesKeyBase64) throw invalid("Malformed Weixin media key");
  if (decoded.length === 16) {
    return decoded;
  }
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  throw new ValidationError(
    "weixin",
    `aes_key must decode to 16 raw bytes or a 32-char hex string, got ${decoded.length} bytes`,
  );
}

export async function fileUploadToBuffer(file: FileUpload): Promise<Buffer> {
  if (Buffer.isBuffer(file.data) || file.data instanceof ArrayBuffer) {
    sized(file.data.byteLength);
    return Buffer.isBuffer(file.data)
      ? Buffer.from(file.data)
      : Buffer.from(new Uint8Array(file.data));
  }
  if (file.data instanceof Blob) {
    sized(file.data.size);
    return Buffer.from(await file.data.arrayBuffer());
  }
  throw invalid("Expected a local media buffer or blob");
}

export async function attachmentToBuffer(a: Attachment): Promise<Buffer> {
  // Never follow caller URLs or invoke untrusted fetchData callbacks.
  if (!Buffer.isBuffer(a.data) && !(a.data instanceof Blob))
    throw invalid("Expected local attachment bytes");
  return fileUploadToBuffer({ data: a.data, filename: "attachment" });
}

export async function uploadBufferToWeixin(params: {
  protocol: WeixinProtocolClient;
  fetchFn?: WeixinFetch;
  cdnBaseUrl?: string;
  toUserId: string;
  beforeNetwork?:()=>Promise<void>;
  buffer: Buffer;
  signal?: AbortSignal;
  mediaType: (typeof UploadMediaType)[keyof typeof UploadMediaType];
}): Promise<UploadedFileInfo> {
  sized(params.buffer.length);
  params.signal?.throwIfAborted();
  const filekey = crypto.randomBytes(16).toString("hex");
  const aeskey = crypto.randomBytes(16);
  const rawfilemd5 = crypto.createHash("md5").update(params.buffer).digest("hex");
  const ciphertext = encryptAesEcb(params.buffer, aeskey);
  if(params.beforeNetwork)await params.beforeNetwork();
  const uploadUrl = await params.protocol.getUploadUrl(
    {
      filekey,
      media_type: params.mediaType,
      to_user_id: params.toUserId,
      rawsize: params.buffer.length,
      rawfilemd5,
      filesize: ciphertext.length,
      no_need_thumb: true,
      aeskey: aeskey.toString("hex"),
    },
    { signal: params.signal },
  );
  if(params.beforeNetwork)await params.beforeNetwork();
  const downloadEncryptedQueryParam = await uploadCiphertextToCdn({
    fetchFn: params.fetchFn,
    cdnBaseUrl: params.cdnBaseUrl ?? DEFAULT_CDN_BASE_URL,
    uploadUrl,
    signal: params.signal,
    filekey,
    ciphertext,
  });

  return {
    filekey,
    downloadEncryptedQueryParam,
    aeskey: aeskey.toString("hex"),
    fileSize: params.buffer.length,
    fileSizeCiphertext: ciphertext.length,
  };
}

async function uploadCiphertextToCdn(params: {
  signal?: AbortSignal;
  uploadUrl: GetUploadUrlResp;
  filekey: string;
  cdnBaseUrl: string;
  ciphertext: Buffer;
  fetchFn?: WeixinFetch;
}): Promise<string> {
  const url =
    params.uploadUrl.upload_full_url?.trim() ||
    (params.uploadUrl.upload_param
      ? buildCdnUploadUrl(params.cdnBaseUrl, params.uploadUrl.upload_param, params.filekey)
      : undefined);
  if (!url) {
    throw new ValidationError("weixin", "getUploadUrl returned no upload URL or upload_param");
  }
  const fetchFn = params.fetchFn ?? fetch;
  const res = await fetchFn(cdnUrl(url), {
    signal: timeout(params.signal),
    redirect: "error",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(params.ciphertext),
  });
  void res.body?.cancel().catch(() => {});
  if (res.status !== 200) {
    throw new ValidationError("weixin", `CDN upload failed with status ${res.status}`);
  }
  const encryptedParam = res.headers.get("x-encrypted-param");
  if (!encryptedParam || encryptedParam.length > 8192) {
    throw new ValidationError("weixin", "CDN upload response missing x-encrypted-param");
  }
  return encryptedParam;
}

function buildCdnUploadUrl(cdnBaseUrl: string, uploadParam: string, filekey: string): string {
  return `${cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(
    uploadParam,
  )}&filekey=${encodeURIComponent(filekey)}`;
}

export function buildCdnDownloadUrl(encryptedQueryParam: string, cdnBaseUrl: string): string {
  return `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`;
}

export function uploadedToMessageItem(params: {
  uploaded: UploadedFileInfo;
  kind: "image" | "video" | "file";
  fileName?: string;
}): MessageItem {
  // aes_key wire format: base64(hex string) — consistent across all media types.
  // The hex string is 32 chars (16-byte key encoded as hex), then base64-encoded.
  // This matches the wechatbot reference implementation and WeChat client expectations.
  const aesKeyForKind = Buffer.from(params.uploaded.aeskey, "ascii").toString("base64");
  const media: CDNMedia = {
    encrypt_query_param: params.uploaded.downloadEncryptedQueryParam,
    aes_key: aesKeyForKind,
    encrypt_type: 1,
  };
  if (params.kind === "image") {
    return {
      type: MessageItemType.IMAGE,
      image_item: {
        media,
        mid_size: params.uploaded.fileSizeCiphertext,
      },
    };
  }
  if (params.kind === "video") {
    return {
      type: MessageItemType.VIDEO,
      video_item: {
        media,
        video_size: params.uploaded.fileSizeCiphertext,
      },
    };
  }
  return {
    type: MessageItemType.FILE,
    file_item: {
      media,
      file_name: params.fileName ?? "file.bin",
      len: String(params.uploaded.fileSize),
    },
  };
}

export function inferUploadKind(
  mimeType: string | undefined,
  type?: Attachment["type"],
): {
  kind: "image" | "video" | "file";
  mediaType: (typeof UploadMediaType)[keyof typeof UploadMediaType];
} {
  if (type === "image" || mimeType?.startsWith("image/")) {
    return { kind: "image", mediaType: UploadMediaType.IMAGE };
  }
  if (type === "video" || mimeType?.startsWith("video/")) {
    return { kind: "video", mediaType: UploadMediaType.VIDEO };
  }
  return { kind: "file", mediaType: UploadMediaType.FILE };
}

/** Only closures retain the signed capability and media key, not serialized SDK metadata. */
export function attachmentFromMessageItem(params: {
  item: MessageItem;
  cdnBaseUrl: string;
  fetchFn?: WeixinFetch;
  signal?: AbortSignal;
  gate?: <T>(f: () => Promise<T>) => Promise<T>;
}): Attachment | null {
  const { item } = params;
  const meta =
    item.type === MessageItemType.IMAGE
      ? item.image_item
      : item.type === MessageItemType.FILE
        ? item.file_item
        : item.type === MessageItemType.VIDEO
          ? item.video_item
          : item.type === MessageItemType.VOICE && !(typeof item.voice_item?.text === "string" && item.voice_item.text.trim())
            ? item.voice_item
            : undefined;
  const media = meta?.media;
  if (!media || typeof media !== "object" ||
    !(typeof media.full_url === "string" && media.full_url ||
      typeof media.encrypt_query_param === "string" && media.encrypt_query_param)) return null;
  const kind =
    item.type === MessageItemType.IMAGE
      ? "image"
      : item.type === MessageItemType.VIDEO
        ? "video"
        : item.type === MessageItemType.VOICE
          ? "audio"
          : "file";
  const load = async () => {
    const signal = timeout(params.signal);
    signal.throwIfAborted();
    const hex = kind === "image" ? item.image_item?.aeskey : undefined;
    if (hex && !/^[0-9a-f]{32}$/i.test(hex)) throw invalid("Invalid Weixin image key");
    if (media.encrypt_type !== undefined && media.encrypt_type !== 1)
      throw invalid("Unsupported Weixin media encoding");
    if (hex !== undefined && typeof hex !== "string") throw invalid("Invalid Weixin image key");
    const key = hex ? Buffer.from(hex, "hex") : parseAesKey(media.aes_key ?? "");
    if (media.full_url !== undefined && typeof media.full_url !== "string" ||
        media.encrypt_query_param !== undefined && typeof media.encrypt_query_param !== "string")
      throw invalid("Invalid Weixin media endpoint");
    const url = cdnUrl(
      typeof media.full_url === "string" && media.full_url ||
        buildCdnDownloadUrl(media.encrypt_query_param!, params.cdnBaseUrl),
    );
    const res = await (params.fetchFn ?? fetch)(url, {
      signal,
      // Do not follow any Location. Inspect 3xx as a permanent media rejection.
      redirect: "manual",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    const bytes = await readCapped(res, MAX_MEDIA + 16, signal);
    if (!bytes.length || bytes.length % 16) throw invalid("Invalid Weixin media payload");
    let plain: Buffer;
    try {
      plain = decryptAesEcb(bytes, key);
    } catch {
      throw invalid("Invalid Weixin media payload");
    }
    sized(plain.length);
    const expected = kind === "file" ? item.file_item?.len : undefined;
    if (expected !== undefined && String(plain.length) !== expected)
      throw invalid("Weixin media length mismatch");
    const declaredMd5 =
      kind === "file"
        ? item.file_item?.md5
        : kind === "video"
          ? item.video_item?.video_md5
          : undefined;
    if (
      declaredMd5 &&
      (typeof declaredMd5 !== "string" || !/^[a-f0-9]{32}$/i.test(declaredMd5) ||
        crypto.createHash("md5").update(plain).digest("hex") !== declaredMd5.toLowerCase())
    )
      throw invalid("Weixin media checksum mismatch");
    return plain;
  };
  const voiceEncoding = item.voice_item?.encode_type;
  // Unknown codecs are opaque files; only the advertised SILK codec gets a SILK MIME type.
  const voice = voiceEncoding === 6 ? {name: "voice.silk", mimeType: "audio/silk"} :
    voiceEncoding === 7 ? {name: "voice.mp3", mimeType: "audio/mpeg"} :
    voiceEncoding === 5 ? {name: "voice.amr", mimeType: "audio/amr"} :
    {name: "voice.bin", mimeType: "application/octet-stream"};
  return {
    type: kind === "audio" && voice.mimeType === "application/octet-stream" ? "file" : kind,
    name:
      kind === "file"
        ? safeFilename(item.file_item?.file_name)
        : kind === "audio"
          ? voice.name
          : kind,
    mimeType:
      kind === "file" ? "application/octet-stream" : kind === "audio" ? voice.mimeType : kind + "/*",
    fetchData: async () => {
      try {
        return await (params.gate ? params.gate(load) : load());
      } catch (error) {
        if (params.signal?.aborted) throw new WeixinMediaError("cancelled", "connection-closed");
        if (error instanceof WeixinMediaError) throw error;
        if (error instanceof ValidationError) throw new WeixinMediaError("permanent", "invalid-media");
        throw new WeixinMediaError("retryable", "download-failed");
      }
    },
  };
}
