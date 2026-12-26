import { createHash } from "node:crypto";
import type { Attachment, FileUpload } from "chat";
import { attachmentToBuffer, fileUploadToBuffer, inferUploadKind, safeFilename } from "./media.js";

export type SendPartStatus = "not-attempted" | "accepted" | "rejected" | "uncertain";
export interface SendPartReceipt {
  index: number; clientId: string; kind: "text" | "image" | "video" | "file";
  status: SendPartStatus; messageId?: string;
}
export interface OrderedReceipt { sendId: string; threadId: string; parts: SendPartReceipt[] }
export class WeixinOrderedError extends Error {
  constructor(readonly receipt: OrderedReceipt) {
    super("Ordered send incomplete; inspect each receipt before resuming");
    this.name = "WeixinOrderedError";
  }
}
export interface OrderedOptions {
  /** Long source text is attached as .md above this UTF-16 length; requires media opt-in. */
  longTextFileThreshold?: number;
}
export type OrderedPart =
  | { kind: "text"; text: string; digest: string }
  | { kind: "image" | "video" | "file"; mediaType: 1|2|3|4; name: string; bytes: Buffer; digest: string };
export const hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");

/** Prefer complete paragraphs and lines; preserve every character and surrogate pair. */
export function splitReadableText(value: string): string[] {
  const parts: string[] = [];
  while (value.length > 4000) {
    let end = 4000;
    if (/[\ud800-\udbff]/.test(value.charAt(end-1))) end--;
    const chunk = value.slice(0, end);
    const paragraph = chunk.lastIndexOf("\n\n");
    const line = chunk.lastIndexOf("\n");
    if (paragraph >= 2000) end = paragraph+2;
    else if (line >= 0) end = line+1;
    parts.push(value.slice(0,end));
    value = value.slice(end);
  }
  if (value) parts.push(value);
  return parts;
}
export async function freezePlan(text: string, source: string, files: (FileUpload | Attachment)[], options: OrderedOptions, mediaEnabled: boolean): Promise<OrderedPart[]> {
  if (text.length > 400_000 || source.length > 400_000 || files.length > 10)
    throw new RangeError("Ordered message exceeds local safety limit");
  if (files.length && !mediaEnabled) throw new Error("Weixin media is disabled");
  const limit = options.longTextFileThreshold;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 400_000))
    throw new RangeError("Invalid long text threshold");
  let parts: OrderedPart[] = [];
  if (limit && source.length > limit && mediaEnabled) {
    files = [{filename:"message.md", data:Buffer.from(source), mimeType:"text/markdown"}, ...files];
  } else if (text.trim()) {
    parts = splitReadableText(text).map(t => ({kind:"text", text:t, digest:hash(t)}));
  }
  let size = 0;
  for (const f of files) {
    const bytes = "filename" in f ? await fileUploadToBuffer(f) : await attachmentToBuffer(f);
    size += bytes.length;
    if(size > 32*1024*1024) throw new RangeError("Ordered message exceeds byte limit");
    const name = safeFilename("filename" in f ? f.filename : f.name);
    const {kind, mediaType} = inferUploadKind(f.mimeType, "type" in f ? f.type : undefined);
    parts.push({kind, mediaType, bytes, name, digest:hash(JSON.stringify([kind,name,hash(bytes)]))});
  }
  if (!parts.length) throw new Error("Cannot send an empty message");
  return parts;
}
