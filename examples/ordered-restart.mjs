// Isolated package consumer: durable ordered receipts survive closing the DB and
// disconnecting the adapter. Only synthetic JSON and CDN responses, no network.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createWeixinAdapter, WeixinSendError } from "@azrael/chat-adapter-weixin";

const dir=await mkdtemp(join(tmpdir(),"weixin-ordered-"));
const path=join(dir,"receipts.sqlite");
const seen=[];
let dropAck=true;
function privateState(db){
  // Example state implementation persists only generic key/value entries.
  // It delegates non-KV methods (including leases) to a single local process.
  // Do not use this fixture as a shared multi-process lease implementation.
  const memory=createMemoryState();
  db.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY,v TEXT NOT NULL, expiry INTEGER)");
  const raw=db.prepare("SELECT v,expiry FROM kv WHERE k=?");
  memory.get=async key=>{
    const row=raw.get(key);
    return !row||(row.expiry!==null&&row.expiry<=Date.now())?null:JSON.parse(row.v);
  };
  memory.set=async(key,value,ttl)=>{db.prepare("INSERT OR REPLACE INTO kv VALUES (?,?,?)").run(key,JSON.stringify(value),ttl?Date.now()+ttl:null);};
  memory.setIfNotExists=async(key,value,ttl)=>{
    db.exec("BEGIN IMMEDIATE");
    try{
      db.prepare("DELETE FROM kv WHERE k=? AND expiry IS NOT NULL AND expiry<=?").run(key,Date.now());
      const updated=db.prepare("INSERT OR IGNORE INTO kv VALUES (?,?,?)").run(key,JSON.stringify(value),ttl?Date.now()+ttl:null);
      db.exec("COMMIT");
      return updated.changes===1;
    }catch(e){db.exec("ROLLBACK");throw e;}
  };
  return memory;
}
async function run(credential,restarted){
  const db=new DatabaseSync(path);
  const adapter=createWeixinAdapter({accountId:"fixture",ownerId:"peer",token:credential,polling:{enabled:false},orderedSending:{},mediaEnabled:true,
    fetchFn:async(url,opts)=>{
      const pathname=new URL(url).pathname;
      if(pathname.endsWith("/getupdates"))return Response.json({ret:0,get_updates_buf:"next",msgs:[{message_id:credential==="old"?"1":"2",from_user_id:"peer",to_user_id:"fixture",message_type:1,context_token:"synthetic",item_list:[{type:1,text_item:{text:"hello"}}]}]});
      if(pathname.endsWith("/sendmessage")){
        const body=JSON.parse(String(opts.body));seen.push(body.msg.client_id);
        if(seen.length===4&&dropAck){dropAck=false;throw Error("synthetic lost acknowledgement");}
        return Response.json({ret:0,message_id:String(seen.length)});
      }
      throw Error("Unexpected fixture request");
    }});
  const chat=new Chat({adapters:{weixin:adapter},userName:"bot",state:privateState(db),logger:"silent"});
  try{
    await chat.initialize();
    await adapter.pollOnce();
    const threadId=await adapter.openDM("peer"),parts=[{text:"one"},{text:"two"},{text:"three"}];
    if(credential!=="old"){
      await assert.rejects(adapter.getOrderedReceipt(threadId,"accepted"),/authorization/);
      await assert.rejects(adapter.postOrdered(threadId,parts,{sendId:"accepted"}),/authorization/);
      return;
    }
    const r=await adapter.postOrdered(threadId,parts,{sendId:"accepted"});
    assert.deepEqual(r.parts.map(x=>x.status),["accepted","accepted","accepted"]);
    await assert.rejects(adapter.postOrdered(threadId,parts,{sendId:"unknown"}),WeixinSendError);
    const uncertain=await adapter.getOrderedReceipt(threadId,"unknown");
    assert.deepEqual(uncertain.parts.map(x=>x.status),["uncertain","not-attempted","not-attempted"]);
    assert.equal(seen.length,4);
    if(restarted)assert.equal(new Set(seen).size,4);
  }finally{await chat.shutdown();db.close();}
}
try{
  await run("old",false);await run("old",true);await run("new",true);
  assert.equal(seen.length,4);
  console.log("SQLite ordered receipts survived restart: accepted skips, unknown does not resend, credential change denies receipt.");
}finally{await rm(dir,{recursive:true,force:true});}
