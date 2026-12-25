import type { Message } from "chat";
import type { WeixinMessage } from "./types.js";

/** Return only after committing an idempotent inbox transaction keyed by eventId.
 * Throw on failure. Do not wait for Agent execution or send a reply here.
 * When supplied, this replaces ordinary Chat SDK handler dispatch. The host owns delivery.
 */
export type WeixinDurableInbound = (event: {
  accountId: string;
  eventId: string;
  threadId: string;
  message: Message<WeixinMessage>;
}) => Promise<void>;

export type WeixinConnectionState = {
  status: "connecting" | "connected" | "retrying" | "reauthorization-required" | "disconnected";
  retryAt?: number;
};

export class WeixinSendError extends Error {
  constructor(
    readonly outcome: "rejected" | "uncertain",
    readonly sendId: string,
    readonly acceptedSegments: number,
  ) {
    super(
      `Weixin send ${outcome} after ${acceptedSegments} accepted segment(s); reconcile before retrying`,
    );
    this.name = "WeixinSendError";
  }
}

/** Upstream adapter's textChunkLimit=4000. Count code points; never split surrogates. */
export function splitWeixinText(text: string): string[] {
  const segments: string[] = [];
  let segment = "";
  for (const char of text) {
    if (segment.length + char.length > 4000) {
      segments.push(segment);
      segment = "";
    }
    segment += char;
  }
  if (segment) segments.push(segment);
  return segments;
}
