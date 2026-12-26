import { safeFilename } from "./media.js";
import type { MessageItem, PartialText } from "./types.js";
export interface WeixinReference {
  itemIndex: number;
  sourceId?: string;
  title?: string;
  text?: string;
  partial?: PartialText;
  media?: { type: "image" | "audio" | "file" | "video"; name?: string; attachmentIndex?: number };
}
const str = (v: unknown, max: number) =>
  typeof v === "string" && v.length > 0 ? v.slice(0, max) : undefined;
export function references(items: MessageItem[]): WeixinReference[] {
  return items.slice(0, 100).flatMap((item, itemIndex) => {
    const r = item?.ref_msg;
    if (!r || typeof r !== "object") return [];
    const q = r.message_item,
      part = r.partial_text;
    const sourceId = r.svr_id ?? q?.msg_id;
    const partial =
      part &&
      typeof part.start === "string" &&
      typeof part.end === "string" &&
      Number.isSafeInteger(part.startindex) &&
      part.startindex >= 0 &&
      part.startindex <= 100000 &&
      Number.isSafeInteger(part.endindex) &&
      part.endindex >= 0 &&
      part.endindex <= 100000
        ? {
            start: part.start.slice(0, 256),
            end: part.end.slice(0, 256),
            startindex: part.startindex,
            endindex: part.endindex,
            quotemd5: str(part.quotemd5, 32) ?? "",
          }
        : part !== undefined
          ? { start: "", end: "", startindex: 0, endindex: 0, quotemd5: "" }
          : undefined;
    const type: NonNullable<WeixinReference["media"]>["type"] | undefined =
      q?.type === 2
        ? "image"
        : q?.type === 3
          ? "audio"
          : q?.type === 4
            ? "file"
            : q?.type === 5
              ? "video"
              : undefined;
    return [
      {
        itemIndex,
        sourceId:
          typeof sourceId === "string" && sourceId.length <= 256 && sourceId.length > 0
            ? sourceId
            : undefined,
        title: str(r.title, 1024),
        text: str(q?.text_item?.text ?? q?.voice_item?.text, 8000),
        partial,
        media: type
          ? { type, name: q?.file_item?.file_name ? safeFilename(q.file_item.file_name) : undefined }
          : undefined,
      },
    ];
  });
}
