import { createHash } from "node:crypto";
import type { Attachment, FileUpload } from "chat";
import { attachmentToBuffer, fileUploadToBuffer, inferUploadKind, safeFilename } from "./media.js";
import { preprocessImage, type ImagePreprocessor } from "./image-preprocessor.js";
import { WeixinSendError } from "./reliability.js";

export type SendPartStatus = "not-attempted" | "accepted" | "rejected" | "uncertain";
export interface SendPartReceipt {
  index: number; clientId: string; kind: "text" | "image" | "video" | "file";
  status: SendPartStatus; messageId?: string;
}
export interface OrderedReceipt { sendId: string; threadId: string; parts: SendPartReceipt[] }
export class WeixinOrderedError extends WeixinSendError {
  constructor(readonly receipt: OrderedReceipt) {
    super(receipt.parts.some(p=>p.status==="rejected")?"rejected":"uncertain",receipt.sendId,receipt.parts.filter(p=>p.status==="accepted").length);
    this.message="Ordered send incomplete; inspect each receipt before resuming";
    this.name = "WeixinOrderedError";
  }
}
export interface OrderedOptions {
  /** Long source text is attached as .md above this UTF-16 length; requires media opt-in. */
  longTextFileThreshold?: number;
  /** Trusted local processor for validated PNG/JPEG/WebP; no remote URL support. */
  imagePreprocessor?: ImagePreprocessor;
  /** Stable host binding generation; change on revoke/rebind even when token is reused. */
  bindingVersion?: string;
}
export type OrderedInputPart = {text:string;file?:never}|{file:FileUpload|Attachment;text?:never};
export type OrderedPart =
  | { kind: "text"; text: string; digest: string }
  | { kind: "image" | "video" | "file"; mediaType: 1|2|3|4; name: string; bytes: Buffer; digest: string };
export const hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");

/** Preserve all units and prefer complete paragraph, line and short fenced block boundaries. */
export function splitReadableText(value: string): string[] {
  if(value.length>400_000)throw new RangeError("Ordered text exceeds local safety limit");
  const blocks:Array<{start:number;end:number}>=[];
  const fences=/^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/gm;
  let opening: {start:number;mark:string}|undefined;
  for(const m of value.matchAll(fences)){
    if(!opening)opening={start:m.index!,mark:m[1]};
    else if(m[1][0]===opening.mark[0]&&m[1].length>=opening.mark.length&&m[0].trim()===m[1]){
      if(m.index!+m[0].length-opening.start<=4000)blocks.push({start:opening.start,end:m.index!+m[0].length});
      opening=undefined;
    }
  }
  const parts:string[]=[];
  let start=0;
  while(value.length-start>4000){
    let end=start+4000;
    if (/[\ud800-\udbff]/.test(value.charAt(end-1)))end--;
    // When a readable split would exceed the hard segment cap, use the full chunk.
    const chunk=value.slice(start,end);
    const paragraph=chunk.lastIndexOf("\n\n"),line=chunk.lastIndexOf("\n");
    let preferred=paragraph>=2000?start+paragraph+2:line>=2000?start+line+1:end;
    const block=blocks.find(b=>b.start<preferred&&b.end>preferred);
    if(block){
      if(block.start>start)preferred=block.start;
      else if(block.end<=end)preferred=block.end;
    }
    if(Math.ceil((value.length-preferred)/4000)>99-parts.length)preferred=end;
    parts.push(value.slice(start,preferred));
    start=preferred;
    if(parts.length>=100)throw new RangeError("Ordered text exceeds segment limit");
  }
  if(start<value.length)parts.push(value.slice(start));
  return parts;
}
type TextPart={text:string;source?:string};
async function compile(parts:readonly (TextPart|{file:FileUpload|Attachment})[],options:OrderedOptions,mediaEnabled:boolean,signal?:AbortSignal):Promise<OrderedPart[]> {
  const limit=options.longTextFileThreshold;
  if(limit!==undefined&&(!Number.isSafeInteger(limit)||limit<1||limit>400_000))throw new RangeError("Invalid long text threshold");
  if(!parts.length||parts.length>108)throw new RangeError("Ordered message exceeds local safety limit");
  let textSize=0, attachments=0;
  const plan:(TextPart|{file:FileUpload|Attachment})[]=[];
  for(const p of parts){
    if("text" in p){
      if(typeof p.text!=="string"||typeof (p.source??p.text)!=="string")throw new Error("Invalid text part");
      textSize+=Math.max(p.text.length,(p.source??p.text).length);
      if(textSize>400_000)throw new RangeError("Ordered message exceeds local safety limit");
      if(limit&&mediaEnabled&&(p.source??p.text).length>limit){attachments++;plan.push({file:{filename:"message.md",data:Buffer.from(p.source??p.text),mimeType:"text/markdown"}});}
      else if(p.text.trim().length)plan.push({text:p.text});
    }else{
      if(!mediaEnabled)throw new Error("Weixin media is disabled");
      attachments++;plan.push(p);
    }
    if(attachments>8)throw new RangeError("Ordered message exceeds attachment limit");
  }
  let size=0,textCount=0;
  const frozen:OrderedPart[]=[];
  for(const p of plan){
    signal?.throwIfAborted();
    if("text" in p){
      const chunks=splitReadableText(p.text);
      textCount+=chunks.length;
      if(textCount>100)throw new RangeError("Ordered text exceeds segment limit");
      frozen.push(...chunks.map(text=>({kind:"text" as const,text,digest:hash(text)})));
      continue;
    }
    const f=p.file;
    const mime=f.mimeType;
    if(mime!==undefined&&(typeof mime!=="string"||mime.length>128||/[^\x20-\x7e]/.test(mime)))throw new Error("Invalid MIME type");
    const bytes=options.imagePreprocessor?await preprocessImage(f,options.imagePreprocessor,signal):undefined;
    const actual=bytes??("filename" in f?await fileUploadToBuffer(f):await attachmentToBuffer(f));
    size+=actual.length;
    if(size>32*1024*1024)throw new RangeError("Ordered message exceeds byte limit");
    const name=safeFilename("filename" in f?f.filename:f.name);
    const {kind,mediaType}=inferUploadKind(mime,"type" in f?f.type:undefined);
    frozen.push({kind,mediaType,bytes:actual,name,digest:hash(JSON.stringify([kind,name,mime??null,hash(actual)]))});
  }
  if(!frozen.length)throw new Error("Cannot send an empty message");
  return frozen;
}
export function freezeOrderedParts(parts:readonly OrderedInputPart[],options:OrderedOptions,enabled:boolean,signal?:AbortSignal){
  return compile(parts.map(p=>{
    if (typeof p.text === "string" && p.file === undefined) {
      if (!p.text.trim()) throw new Error("Ordered text part must not be blank");
      return { text: p.text };
    }
    if(p.file&&p.text===undefined)return {file:p.file};
    throw new Error("Invalid ordered part");
  }),options,enabled,signal);
}
export function freezePlan(text:string,source:string,files:(FileUpload|Attachment)[],options:OrderedOptions,enabled:boolean,signal?:AbortSignal){
  return compile([{text,source},...files.map(file=>({file}))],options,enabled,signal);
}
