import { describe,it,expect } from "vitest";
import { splitReadableText, freezeOrderedParts } from "./ordered.js";
import { WeixinRuntimeState } from "./state.js";
import { createMemoryState } from "@chat-adapter/state-memory";

describe("ordered plan limits and identity",()=>{
  it("never emits tiny fragments or splits Unicode; preserves code blocks",()=>{
    const original="a".repeat(2800)+"\n```ts\n"+"z".repeat(1800)+"\n```\n"+"😀".repeat(4000);
    const pieces=splitReadableText(original);
    expect(pieces.join("")).toBe(original);
    expect(pieces[1]).toContain("```ts\n"+"z".repeat(1800)+"\n```");
    expect(pieces.every(p=>p.length<=4000 && !/[\ud800-\udbff]$/.test(p))).toBe(true);
    expect(splitReadableText(("\n"+"x".repeat(3999)).repeat(100))).toHaveLength(100);
  });
  it("keeps explicit interleaving, MIME fingerprint, and rejects oversize plans before sending",async()=>{
    const file={filename:"a",mimeType:"application/pdf",data:Buffer.from("sample")};
    const plan=await freezeOrderedParts([{text:"first"},{file},{text:"second"}],{},true);
    expect(plan.map(x=>x.kind)).toEqual(["text","file","text"]);
    expect(() => freezeOrderedParts([{text:"first"},{text:"\n"},{text:"second"}],{},true)).toThrow("blank");
    const changed=await freezeOrderedParts([{file:{...file,mimeType:"application/zip"}}],{},true);
    expect(changed[0].digest).not.toBe(plan[1].digest);
    await expect(freezeOrderedParts([{text:"a"},{file}],{},false)).rejects.toThrow("disabled");
    await expect(freezeOrderedParts([{text:"a"}].concat(Array(101).fill({text:"x"})),{},true)).rejects.toThrow("limit");
    await expect(freezeOrderedParts([{text:"abc"},{file}],{longTextFileThreshold:1},true)).resolves.toHaveLength(2);
  });
  it("shares a durable legacy/ordered namespace and rejects new credentials",async()=>{
    const store=createMemoryState();
    await store.connect();
    const a=new WeixinRuntimeState(store,"acct","credential-a","binding-a");
    const b=new WeixinRuntimeState(store,"acct","credential-b","binding-b");
    expect(await a.validateSendId("peer","legacy","legacy-digest")).toBe(true);
    await expect(a.openPlan("peer","legacy","ordered-digest",["text"])).rejects.toThrow("different content");
    await a.openPlan("peer","ordered","ordered-digest",["text"]);
    expect(await a.validateSendId("peer","ordered","legacy-digest")).toBe(false);
    await expect(b.openPlan("peer","ordered","ordered-digest",["text"])).rejects.toThrow("different content");
    await expect(b.planKinds("peer","ordered")).rejects.toThrow("authorization");
    expect(await a.planKinds("peer","ordered")).toEqual(["text"]);
    await store.disconnect();
  });
});

describe("local image preprocessing",()=>{
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/k2UAAAAASUVORK5CYII=","base64");
  const p=(data:Buffer,mimeType="image/png")=>({file:{filename:"image.png",data,mimeType}});
  it("validates PNG dimensions and output bytes, preserving unhandled media",async()=>{
    let calls=0;
    const imagePreprocessor=async ({bytes}: {bytes:Buffer})=>{calls++;return Buffer.from(bytes);};
    const actual=await freezeOrderedParts([p(png),p(Buffer.from("GIF fixture"),"image/gif")],{imagePreprocessor},true);
    expect(actual).toHaveLength(2);
    expect(calls).toBe(1);
    const bomb=Buffer.from(png);bomb.writeUInt32BE(100_000,16);
    await expect(freezeOrderedParts([p(bomb)],{imagePreprocessor},true)).rejects.toThrow("oversized image");
    expect(calls).toBe(1);
    await expect(freezeOrderedParts([p(png)],{imagePreprocessor:async()=>Buffer.alloc(8*1024*1024+1)},true)).rejects.toThrow("did not complete");
    expect(calls).toBe(1);
  });
  it("aborts a pending processor, and holds the slot until that plugin actually finishes",async()=>{
    const controller=new AbortController();
    let resolve!:(bytes:Buffer)=>void;
    const imagePreprocessor=()=>new Promise<Buffer>(res=>{resolve=res;});
    const pending=freezeOrderedParts([p(png)],{imagePreprocessor},true,controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toThrow("did not complete");
    await expect(freezeOrderedParts([p(png)],{imagePreprocessor},true)).rejects.toThrow("busy");
    resolve(png);await Promise.resolve();
  });
  it("emits the original Markdown bytes with optional long-text file conversion",async()=>{
    const text="## title\n\n```ts\nconst a = '😀';\n```";
    const r=await freezeOrderedParts([{text}],{longTextFileThreshold:3},true);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({kind:"file",name:"message.md",bytes:Buffer.from(text)});
    await expect(freezeOrderedParts([{text},...Array(8).fill({file:{filename:"x",data:Buffer.from("x")}})],{longTextFileThreshold:3},true)).rejects.toThrow("attachment limit");
  });
});
