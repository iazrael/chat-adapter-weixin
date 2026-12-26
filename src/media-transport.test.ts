import { createHash } from "node:crypto";
import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { describe, it, expect, vi } from "vitest";
import { WeixinAdapter } from "./adapter.js";
import { attachmentFromMessageItem, encryptAesEcb, MAX_MEDIA } from "./media.js";
import {
  DEFAULT_CDN_BASE_URL as CDN,
  MessageItemType as T,
  type MessageItem,
  type WeixinFetch,
  type WeixinMessage,
  type SendMessageReq,
} from "./types.js";
import type { WeixinProtocolClient } from "./protocol.js";
import { WeixinMediaError } from "./media.js";
import type { WeixinDurableInbound } from "./reliability.js";
const key = Buffer.alloc(16, 1),
  token = "secret-media-capability",
  plain = Buffer.from("some fixture bytes");
const ciphertext = encryptAesEcb(plain, key);
const item: MessageItem = {
  type: T.FILE,
  file_item: {
    file_name: "../../receipt.pdf",
    len: String(plain.length),
    md5: createHash("md5").update(plain).digest("hex"),
    media: { encrypt_query_param: token, aes_key: key.toString("base64") },
  },
};
function envelope(id: number, items: MessageItem[]): WeixinMessage {
  return {
    message_id: id,
    from_user_id: "peer",
    to_user_id: "account",
    message_type: 1,
    context_token: "only-api",
    item_list: items,
  };
}
function mockResponse() {
  return new Response(new Uint8Array(ciphertext));
}
async function fixture(args: {
  items?: MessageItem[];
  fetchFn: WeixinFetch;
  send?: (body: SendMessageReq) => Promise<any>;
  uploadUrl?: string;
  durableInbound?: WeixinDurableInbound;
  orderedSending?: import("./ordered.js").OrderedOptions;
  mediaEnabled?: boolean;
  state?: ReturnType<typeof createMemoryState>;
  credential?: string;
}) {
  const valid = envelope(1, args.items ?? [item]);
  const p = {
    getUpdates: vi.fn(async () => ({
      ret: 0,
      get_updates_buf: "next",
      msgs: [{ ...valid, message_id: 4, from_user_id: "intruder" }, valid],
    })),
    getUploadUrl: vi.fn(async () => ({
      upload_full_url: args.uploadUrl ?? CDN + "/upload",
    })),
    sendMessage: vi.fn(args.send ?? (async () => ({ message_id: "platform-id" }))),
  };
  const adapter = new WeixinAdapter({
    accountId: "account",
    token: args.credential ?? "private",
    ownerId: "peer",
    mediaEnabled: args.mediaEnabled ?? true,
    orderedSending: args.orderedSending,
    durableInbound: args.durableInbound,
    polling: { enabled: false },
    protocolClient: p as unknown as WeixinProtocolClient,
    fetchFn: args.fetchFn,
  });
  const chat = new Chat({
    adapters: { weixin: adapter },
    userName: "bot",
    state: args.state ?? createMemoryState(),
    logger: "silent",
  });
  await chat.initialize();
  return { chat, adapter, p };
}
describe("Weixin v3 opt-in media", () => {
  it.each([
    ["image", "image/png", T.IMAGE],
    ["file", "application/pdf", T.FILE],
    ["video", "video/mp4", T.VIDEO],
  ] as const)(
    "roundtrips actual %s upload bytes through a second inbound DM",
    async (kind, mimeType, itemType) => {
      let bytes: Uint8Array | undefined, transmitted: MessageItem | undefined;
      const fetchFn: WeixinFetch = async (_url, opts) => {
        if (opts?.method === "POST") {
          bytes = opts.body as Uint8Array;
          return new Response(null, { headers: { "x-encrypted-param": token } });
        }
        return new Response(new Uint8Array(bytes!));
      };
      const { chat, adapter, p } = await fixture({
        fetchFn,
        items: [{ type: T.TEXT, text_item: { text: "context" } }],
        send: async (body) => {
          transmitted = body.msg!.item_list![0];
          return { message_id: "platform-id" };
        },
      });
      let delivered = false;
      chat.onDirectMessage(async (_thread, msg) => {
        if (!msg.attachments.length) return;
        expect(msg.attachments[0].type).toBe(kind);
        expect(await msg.attachments[0].fetchData!()).toEqual(plain);
        delivered = true;
      });
      try {
        await adapter.pollOnce();
        const thread = await adapter.openDM("peer"),
          file = { filename: "fixture", mimeType, data: plain };
        await adapter.postMedia(thread, file, { sendId: "same" });
        await adapter.postMedia(thread, file, { sendId: "same" });
        expect(p.sendMessage).toHaveBeenCalledTimes(1);
        expect(transmitted?.type).toBe(itemType);
        expect(Buffer.from(bytes!)).not.toEqual(plain);
        p.getUpdates.mockResolvedValue({
          ret: 0,
          get_updates_buf: "next2",
          msgs: [envelope(2, [transmitted!])],
        });
        await adapter.pollOnce();
        expect(delivered).toBe(true);
      } finally {
        await chat.shutdown();
      }
    },
  );
  it("actual Chat SDK inbound DM: scope before fetch, redacted descriptor, bounded download, canceled after logout", async () => {
    const fetchFn = vi.fn(async (_url: RequestInfo | URL, _opts?: RequestInit) => mockResponse());
    const { adapter, chat } = await fixture({ fetchFn });
    let seen = 0,
      late: (() => Promise<Buffer | ArrayBuffer>) | undefined;
    chat.onDirectMessage(async (_t, m) => {
      seen++;
      expect(JSON.stringify(m.toJSON())).not.toContain(token);
      expect(JSON.stringify(m.toJSON())).not.toContain(key.toString("base64"));
      expect(m.attachments[0].name).toBe("receipt.pdf");
      late = m.attachments[0].fetchData!;
      expect(await late()).toEqual(plain);
    });
    try {
      await adapter.pollOnce();
      await adapter.pollOnce();
      expect(seen).toBe(1);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(fetchFn.mock.calls[0][1]).toMatchObject({
        redirect: "manual",
        credentials: "omit",
      });
      expect(fetchFn.mock.calls[0][1]?.headers).toBeUndefined();
    } finally {
      await chat.shutdown();
    }
    await expect(late!()).rejects.toThrow();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it("Chat SDK thread.post uploads exactly once without API headers; replies contain no media token", async () => {
    const fetchFn = vi.fn(
      async (_url: RequestInfo | URL, _opts?: RequestInit) =>
        new Response(null, { headers: { "x-encrypted-param": token } }),
    );
    const { adapter, chat, p } = await fixture({
      fetchFn,
      items: [{ type: T.TEXT, text_item: { text: "go" } }],
    });
    chat.onDirectMessage(async (thread) => {
      const result = await thread.post({
        raw: "",
        files: [{ filename: "f.png", data: plain, mimeType: "image/png" }],
      });
      expect(JSON.stringify(result.raw)).not.toContain(token);
    });
    try {
      await adapter.pollOnce();
      expect(p.getUploadUrl).toHaveBeenCalledTimes(1);
      expect(p.sendMessage).toHaveBeenCalledTimes(1);
      const request = (p.sendMessage.mock.calls[0] as [SendMessageReq])[0].msg!;
      expect(request.item_list?.[0].type).toBe(T.IMAGE);
      expect(request.item_list?.[0].image_item?.mid_size).toBe(ciphertext.length);
      expect(request.context_token).toBe("only-api");
      expect(fetchFn.mock.calls[0][1]?.headers).toEqual({
        "Content-Type": "application/octet-stream",
      });
    } finally {
      await chat.shutdown();
    }
  });
  it("same stable ID does not submit media twice, including timeout/ambiguous outcome", async () => {
    const fetchFn = vi.fn(
      async () => new Response(null, { headers: { "x-encrypted-param": token } }),
    );
    const { chat, adapter, p } = await fixture({
      fetchFn,
      send: async () => {
        throw new Error("timeout");
      },
    });
    try {
      await adapter.pollOnce();
      const thread = await adapter.openDM("peer"),
        file = { filename: "f", data: plain };
      for (let i = 0; i < 2; i++)
        await expect(
          adapter.postMedia(thread, file, { sendId: "durable-id" }),
        ).rejects.toMatchObject({ outcome: "uncertain" });
      await expect(
        adapter.postMedia(
          thread,
          { ...file, data: Buffer.from("changed") },
          { sendId: "durable-id" },
        ),
      ).rejects.toThrow(/different content/);
      expect(p.sendMessage).toHaveBeenCalledTimes(1);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    } finally {
      await chat.shutdown();
    }
  });
  it("untrusted upload destination or attachment URL only: no CDN request or message submission", async () => {
    const fetchFn = vi.fn(async () => mockResponse());
    const { chat, adapter, p } = await fixture({
      fetchFn,
      uploadUrl: "https://example.org/upload",
    });
    try {
      await adapter.pollOnce();
      const thread = await adapter.openDM("peer");
      await expect(
        adapter.postMedia(thread, { type: "file", url: "http://localhost" }),
      ).rejects.toThrow(/local/);
      await expect(adapter.postMedia(thread, { filename: "f", data: plain })).rejects.toThrow(
        /not submitted/,
      );
      expect(fetchFn).not.toHaveBeenCalled();
      expect(p.sendMessage).not.toHaveBeenCalled();
    } finally {
      await chat.shutdown();
    }
  });
  it.each([
    "http://novac2c.cdn.weixin.qq.com/x",
    "https://novac2c.cdn.weixin.qq.com.evil.invalid/",
    "https://t@novac2c.cdn.weixin.qq.com/x",
    "https://127.0.0.1/a",
    "https://novac2c.cdn.weixin.qq.com:8443/a",
  ])("refuses untrusted full_url %s", async (url) => {
    const fetchFn = vi.fn(async () => mockResponse());
    const a = attachmentFromMessageItem({
      cdnBaseUrl: CDN,
      fetchFn,
      item: {
        type: T.IMAGE,
        image_item: {
          media: { full_url: url, aes_key: key.toString("base64") },
        },
      },
    });
    await expect(a!.fetchData!()).rejects.toThrow();
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it("refuses a stream exceeding quota even with misleading Content-Length and cancels its reader", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream({
      pull(c) {
        c.enqueue(new Uint8Array(1 << 20));
      },
      cancel,
    });
    const a = attachmentFromMessageItem({
      cdnBaseUrl: CDN,
      item,
      fetchFn: async () => new Response(stream, { headers: { "content-length": "1" } }),
    });
    await expect(a!.fetchData!()).rejects.toThrow();
    expect(cancel).toHaveBeenCalled();
  });
  it("rejects file size, MD5, or encryption mismatches without returning bytes", async () => {
    for (const override of [
      { len: String(MAX_MEDIA) },
      { md5: "0".repeat(32) },
      { media: { ...item.file_item!.media, aes_key: "" } },
    ]) {
      const a = attachmentFromMessageItem({
        cdnBaseUrl: CDN,
        item: { type: T.FILE, file_item: { ...item.file_item, ...override } },
        fetchFn: async () => mockResponse(),
      });
      await expect(a!.fetchData!()).rejects.toThrow();
    }
  });
});

it("malformed runtime media fields cannot poison a mixed batch or mislabel codecs", async () => {
  const { chat, adapter, p } = await fixture({fetchFn: async () => mockResponse()});
  const malformed = JSON.parse(JSON.stringify({
    ...item,
    file_item: {...item.file_item, file_name: 42},
  })) as MessageItem;
  const voice = (encode_type?: number): MessageItem => ({
    type: T.VOICE,
    voice_item: {encode_type, media: item.file_item!.media},
  });
  p.getUpdates.mockResolvedValue({
    ret: 0, get_updates_buf: "after",
    msgs: [
      envelope(1, [malformed]),
      envelope(2, [voice(1), voice(6), voice(7), voice(5), voice()]),
      envelope(3, [{type:T.TEXT, text_item:{text:"next"}}]),
    ],
  });
  const seen: string[][] = [];
  chat.onDirectMessage(async (_thread, msg) => {
    seen.push([msg.text, ...msg.attachments.map(a => a.name + ":" + a.mimeType)]);
  });
  try {
    await adapter.pollOnce();
    await adapter.pollOnce();
    expect(seen).toEqual([
      ["", "attachment.bin:application/octet-stream"],
      ["", "voice.bin:application/octet-stream", "voice.silk:audio/silk",
        "voice.mp3:audio/mpeg", "voice.amr:audio/amr", "voice.bin:application/octet-stream"],
      ["next"],
    ]);
  } finally { await chat.shutdown(); }
});

it("classifies invalid media as permanent and CDN outages as retryable", async () => {
  const invalid = attachmentFromMessageItem({
    cdnBaseUrl: CDN, item: {...item, file_item: {...item.file_item, media: {
      full_url: "https://example.invalid/file", aes_key: key.toString("base64"),
    }}},
    fetchFn: async () => { throw Error("must not fetch"); },
  });
  await expect(invalid!.fetchData!()).rejects.toMatchObject({outcome:"permanent"});
  const unavailable = attachmentFromMessageItem({
    cdnBaseUrl: CDN, item, fetchFn: async () => new Response(null, {status:503}),
  });
  await expect(unavailable!.fetchData!()).rejects.toMatchObject({outcome:"retryable"});
});

it("durable inbox can quarantine permanent rejection while retrying temporary CDN failure", async () => {
  const received: string[] = [];
  let transient = true;
  const {chat, adapter, p} = await fixture({
    fetchFn: async () => transient ? new Response(null, {status:503}) : mockResponse(),
    durableInbound: async ({message}) => {
      try {
        for (const a of message.attachments) await a.fetchData!();
      } catch (error) {
        if (!(error instanceof WeixinMediaError) || error.outcome !== "permanent") throw error;
        received.push("permanent");
        return;
      }
      received.push(message.text || "attachment");
    },
  });
  p.getUpdates.mockResolvedValue({
    ret:0, get_updates_buf:"next",
    msgs: [
      envelope(1, [{...item, file_item:{...item.file_item, media:{
        full_url:"https://example.invalid/", aes_key:key.toString("base64"),
      }}}]),
      envelope(2, [item]),
      envelope(3, [{type:T.TEXT,text_item:{text:"after"}}]),
    ],
  });
  try {
    await expect(adapter.pollOnce()).rejects.toMatchObject({outcome:"retryable"});
    expect(received).toEqual(["permanent"]);
    transient = false;
    await adapter.pollOnce();
    expect(received).toEqual(["permanent","attachment","after"]);
    expect(p.getUpdates.mock.calls).toEqual(expect.arrayContaining([
      [expect.objectContaining({getUpdatesBuf:""})],
    ]));
  } finally {await chat.shutdown();}
});

it("GET redirect is permanently refused without following Location", async () => {
  const requested: string[] = [];
  // Native Fetch handles a real 302 from a synthetic loopback HTTP endpoint.
  const { createServer } = await import("node:http");
  const server = createServer((req,res) => {
    requested.push(req.url!);
    res.writeHead(302, { Location:"/must-not-follow" }).end();
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  try {
    const {port} = server.address() as {port:number};
    const a = attachmentFromMessageItem({
      cdnBaseUrl:CDN, item,
      // Only the loopback test transport is substituted, not redirect handling.
      fetchFn:async (_url,init)=>fetch(`http://127.0.0.1:${port}/redirect`,init),
    });
    await expect(a!.fetchData!()).rejects.toMatchObject({outcome:"permanent"});
    expect(requested).toEqual(["/redirect"]);
  } finally { await new Promise<void>(resolve=>server.close(()=>resolve())); }
});

describe("0.3 ordered posts", () => {
  it("uses the real thread.post caption/files path and sends receipt-backed ordered children",async()=>{
    const kinds:number[]=[];
    const {chat,adapter}=await fixture({orderedSending:{},items:[{type:1,text_item:{text:"hi"}}],
      fetchFn:async()=>new Response(null,{headers:{"x-encrypted-param":"fixture"}}),
      send:async body=>{kinds.push(body.msg!.item_list![0].type!); return {message_id:String(kinds.length)};}});
    const files=[{filename:"a.png",mimeType:"image/png",data:Buffer.from("a")},{filename:"b.pdf",mimeType:"application/pdf",data:Buffer.from("b")}];
    try {
      chat.onDirectMessage(async(thread)=>{await thread.post({markdown:"hello",files});});
      await adapter.pollOnce();
      expect(kinds).toEqual([1,2,4]);
      const tid=await adapter.openDM("peer");
      const receipt=await adapter.postOrdered(tid,{markdown:"test",files},{sendId:"job-1"});
      expect(receipt.parts.map(p=>p.status)).toEqual(["accepted","accepted","accepted"]);
      expect(await adapter.postOrdered(tid,{markdown:"test",files},{sendId:"job-1"})).toEqual(receipt);
      await expect(adapter.postOrdered(tid,{markdown:"test",files:[...files].reverse()},{sendId:"job-1"})).rejects.toThrow("different content");
      expect(kinds).toHaveLength(6);
    }finally{await chat.shutdown();}
  });
  it("lost acknowledgement stops at the unknown part even after a replay",async()=>{
    let sends=0;
    const {chat,adapter}=await fixture({orderedSending:{},items:[{type:1,text_item:{text:"context"}}],
      fetchFn:async()=>new Response(null,{headers:{"x-encrypted-param":"fixture"}}),
      send:async()=>{if(++sends===2) throw new Error("lost ack");return {message_id:"ok"};}});
    try {
      await adapter.pollOnce();
      const tid=await adapter.openDM("peer"), message={markdown:"text",files:["a","b"].map(n=>({filename:n,data:Buffer.from(n)}))};
      for(let i=0;i<2;i++) await expect(adapter.postOrdered(tid,message,{sendId:"outbox"})).rejects.toThrow("incomplete");
      expect((await adapter.getOrderedReceipt(tid,"outbox"))?.parts.map(p=>p.status)).toEqual(["accepted","uncertain","not-attempted"]);
      expect(sends).toBe(2);
    }finally{await chat.shutdown();}
  });
});

describe("ordered send safety",()=>{
  it("interleaves T/I/T/F, queues concurrent replay once and prevents either legacy bypass",async()=>{
    const kinds:number[]=[];
    const {chat,adapter}=await fixture({orderedSending:{},items:[{type:1,text_item:{text:"context"}}],
      fetchFn:async()=>new Response(null,{headers:{"x-encrypted-param":"fixture"}}),
      send:async body=>{kinds.push(body.msg!.item_list![0].type!);return {message_id:String(kinds.length)};}});
    try{
      await adapter.pollOnce();
      const tid=await adapter.openDM("peer");
      const parts=[{text:"first"},{file:{filename:"x.png",mimeType:"image/png",data:Buffer.from("x")}},{text:"second"},{file:{filename:"a.pdf",data:Buffer.from("pdf")}}];
      await adapter.postText(tid,"legacy",{sendId:"legacy"});
      await expect(adapter.postOrdered(tid,parts,{sendId:"legacy"})).rejects.toThrow("different content");
      const [a,b]=await Promise.all([adapter.postOrdered(tid,parts,{sendId:"ordered"}),adapter.postOrdered(tid,parts,{sendId:"ordered"})]);
      expect(a).toEqual(b);
      expect(a.parts.map(p=>p.kind)).toEqual(["text","image","text","file"]);
      await expect(adapter.postText(tid,"first",{sendId:"ordered"})).rejects.toThrow("different content");
      await expect(adapter.postMedia(tid,{filename:"b",data:Buffer.from("b")},{sendId:"ordered"})).rejects.toThrow("different content");
      expect(kinds).toEqual([1,1,2,1,4]);
    }finally{await chat.shutdown();}
  });
  it("resumes upload failure after accepted prefix without sending that prefix twice",async()=>{
    const kinds:number[]=[];
    let tries=0;
    const {chat,adapter}=await fixture({orderedSending:{},items:[{type:1,text_item:{text:"context"}}],
      fetchFn:async()=>++tries===1?new Response(null,{status:503}):new Response(null,{headers:{"x-encrypted-param":"fixture"}}),
      send:async body=>{kinds.push(body.msg!.item_list![0].type!);return {message_id:String(kinds.length)};}});
    try{
      await adapter.pollOnce();
      const tid=await adapter.openDM("peer"),parts=[{text:"first"},{file:{filename:"x",data:Buffer.from("x")}},{text:"last"}];
      await expect(adapter.postOrdered(tid,parts,{sendId:"resume"})).rejects.toThrow("incomplete");
      expect((await adapter.getOrderedReceipt(tid,"resume"))!.parts.map(p=>p.status)).toEqual(["accepted","not-attempted","not-attempted"]);
      expect(kinds).toEqual([1]);
      await adapter.postOrdered(tid,parts,{sendId:"resume"});
      expect(kinds).toEqual([1,4,1]);
    }finally{await chat.shutdown();}
  });
  it("media-disabled accepts long text fallback but rejects explicit media before any send",async()=>{
    const texts:string[]=[];
    const {chat,adapter,p}=await fixture({orderedSending:{longTextFileThreshold:10},mediaEnabled:false,items:[{type:1,text_item:{text:"context"}}],
      fetchFn:async()=>{throw Error("no media");},send:async body=>{texts.push(body.msg!.item_list![0].text_item!.text!);return {message_id:"ok"};}});
    try{
      await adapter.pollOnce();
      const tid=await adapter.openDM("peer");
      await expect(adapter.postOrdered(tid,[{text:"long caption"},{file:{filename:"x",data:Buffer.from("x")}}],{sendId:"blocked"})).rejects.toThrow("disabled");
      expect(texts).toEqual([]);
      const text="😀".repeat(3000);
      await adapter.postOrdered(tid,[{text}],{sendId:"long"});
      expect(texts.join("")).toEqual(text);
      expect(p.getUploadUrl).not.toHaveBeenCalled();
    }finally{await chat.shutdown();}
  });
});

it("accepted platform send with a lost local ordered commit remains uncertain",async()=>{
  const state=createMemoryState();
  const orig=state.set.bind(state);
  let failed=false;
  state.set=async(key,value,ttl)=>{
    if(key.split(":").includes(Buffer.from("ordered-part").toString("base64url")) && (value as any)?.status==="accepted"&&!failed){
      failed=true;throw Error("simulated receipt write failure");
    }
    return orig(key,value,ttl);
  };
  const {chat,adapter,p}=await fixture({state,orderedSending:{},items:[{type:1,text_item:{text:"context"}}],fetchFn:async()=>{throw Error("no media");}});
  try{
    await adapter.pollOnce();
    const tid=await adapter.openDM("peer"),parts=[{text:"one"},{text:"two"}];
    for(let i=0;i<2;i++)await expect(adapter.postOrdered(tid,parts,{sendId:"db-failure"})).rejects.toMatchObject({outcome:"uncertain",acceptedSegments:0});
    const receipt=await adapter.getOrderedReceipt(tid,"db-failure");
    expect(receipt?.parts.map(x=>x.status)).toEqual(["uncertain","not-attempted"]);
    expect(p.sendMessage).toHaveBeenCalledTimes(1);
  }finally{await chat.shutdown();}
});
