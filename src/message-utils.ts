import crypto from "node:crypto";
import { MessageItemType, MessageType, type MessageItem, type WeixinMessage } from "./types.js";

function stableId(id: unknown): id is string | number {
  return (typeof id === "string" && Boolean(id.trim())) || (typeof id === "number" && Number.isSafeInteger(id));
}

/** Existing top-level receipt keys keep precedence. iLink may only supply item.msg_id. */
export function stableMessageId(msg: WeixinMessage): string | undefined {
  if (stableId(msg.message_id)) return String(msg.message_id);
  if (typeof msg.client_id === "string" && msg.client_id.trim()) return msg.client_id;
  if (Number.isSafeInteger(msg.seq)) return `seq:${msg.seq}`;
  const itemId = Array.isArray(msg.item_list) && msg.item_list.find(item => stableId(item?.msg_id))?.msg_id;
  return itemId ? String(itemId).trim() : undefined;
}

export function buildMessageId(msg: WeixinMessage): string {
  const id = stableMessageId(msg);
  if (id !== undefined) return id;
  const stable = JSON.stringify({
    from: msg.from_user_id,
    to: msg.to_user_id,
    ts: msg.create_time_ms,
    items: msg.item_list,
  });
  return `weixin:${crypto.createHash("sha1").update(stable).digest("hex").slice(0, 20)}`;
}

export function getMessageUserId(msg: WeixinMessage): string {
  if (msg.message_type === MessageType.BOT) {
    return msg.to_user_id || msg.from_user_id || "unknown";
  }
  return msg.from_user_id || msg.to_user_id || "unknown";
}

export function isBotMessage(msg: WeixinMessage): boolean {
  return msg.message_type === MessageType.BOT;
}

export function bodyFromItemList(itemList?: MessageItem[], depth = 0): string {
  if (!Array.isArray(itemList) || depth > 4) return "";
  const messages: string[] = [];
  for (const item of itemList) {
    if (!item) continue;
    if (item.type === MessageItemType.TEXT && typeof item.text_item?.text === "string") {
      const text = item.text_item.text;
      const ref = item.ref_msg;
      if (!ref || (ref.message_item && isMediaItem(ref.message_item))) {
        messages.push(text);
        continue;
      }
      const parts: string[] = [];
      if (typeof ref.title === "string") parts.push(ref.title);
      if (ref.message_item) {
        const refBody = bodyFromItemList([ref.message_item], depth + 1);
        if (refBody) parts.push(refBody);
      }
      messages.push(parts.length ? `[引用: ${parts.join(" | ")}]\n${text}` : text);
    } else if (item.type === MessageItemType.VOICE && typeof item.voice_item?.text === "string") {
      messages.push(item.voice_item.text);
    }
  }
  return messages.join("\n");
}

export function isMediaItem(item: MessageItem): boolean {
  return (
    item.type === MessageItemType.IMAGE ||
    item.type === MessageItemType.VIDEO ||
    item.type === MessageItemType.FILE ||
    item.type === MessageItemType.VOICE
  );
}

export function messageItemsOfType(msg: WeixinMessage, type: number): MessageItem[] {
  return (msg.item_list ?? []).filter((item) => item.type === type);
}

export function createClientId(prefix = "chat-adapter-weixin"): string {
  return `${prefix}-${crypto.randomUUID()}`;
}
