// Opt-in, owner-only smoke test. No credential file, no real network by default.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import qrcode from "qrcode-terminal";
import { createWeixinAdapter, startWeixinLogin } from "@iazrael/chat-adapter-weixin";

const args = process.argv.slice(2);
if (args.some(a => a !== "--live" && a !== "--verify-pin")) {
  console.error("Usage: node examples/live-smoke.mjs [--live] [--verify-pin]");
  process.exit(1);
}
const live = args.includes("--live");
const controller = new AbortController();
const nonce = randomBytes(4).toString("hex");
const command = `smoke-${nonce}`;
const fixedReply = "微信适配器测试：收到。";
const cancel = () => controller.abort();
process.once("SIGINT", cancel);
process.once("SIGTERM", cancel);

function showQR(content) {
  // Render only to this interactive terminal, never persist the QR.
  qrcode.generate(content, { small: true }, qr => process.stderr.write(qr + "\n"));
}

async function promptPIN({ retry, signal }) {
  const stdin = process.stdin;
  const oldMode = stdin.isRaw;
  stdin.setRawMode(true);
  process.stderr.write(retry ? "PIN 错误，请重新输入：" : "请输入微信显示的 PIN（不回显）：");
  try {
    return await new Promise((resolve, reject) => {
      let digits = "";
      const finish = (err) => {
        stdin.removeListener("data", onData);
        signal.removeEventListener("abort", onAbort);
        stdin.pause();
        if (err) reject(err); else resolve(digits);
      };
      const onAbort = () => finish(new Error("PIN cancelled"));
      const onData = data => {
        for (const ch of data.toString()) {
          if (ch === "\u0003") { cancel(); return; }
          if (ch === "\r" || ch === "\n") { finish(); return; }
          if (ch === "\u007f" || ch === "\b") digits = digits.slice(0,-1);
          else if (/\d/.test(ch) && digits.length < 16) digits += ch;
        }
      };
      signal.addEventListener("abort", onAbort, {once:true});
      stdin.on("data", onData);
      stdin.resume();
      if (signal.aborted) onAbort();
    });
  } finally {
    stdin.setRawMode(oldMode);
    process.stderr.write("\n");
  }
}

let bot, adapter;
try {
  let credentials;
  const sent = [];
  if (live) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error("Interactive terminal required");
    console.error("请使用测试账号本人授权。扫码、PIN 和凭证不写文件。");
    credentials = await startWeixinLogin({
      bindOwnerMode:"self", verifyPin:args.includes("--verify-pin"),
      signal:controller.signal, onQRCode:showQR, onVerifyCode:promptPIN,
      onRealNameQRCode:showQR,
    });
  } else {
    credentials = {accountId:"fixture-bot", userId:"fixture-peer", token:"fixture-token"};
  }
  if (typeof credentials.userId !== "string" || !credentials.userId.trim()) {
    throw new Error("Login did not return an owner identity; refusing to start");
  }
  const ownerId = credentials.userId;
  const fetchFn = live ? undefined : async (url, init) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body);
    if (path === "/ilink/bot/getupdates") {
      return Response.json({get_updates_buf:"next", msgs:["intruder", ownerId].map((peer,i) => ({
        from_user_id:peer,to_user_id:credentials.accountId,message_id:i+1,message_type:1,
        context_token:"fixture-context",item_list:[{type:1,text_item:{text:command}}],
      }))});
    }
    assert.equal(path,"/ilink/bot/sendmessage");
    sent.push(body.msg);
    return Response.json({ret:0});
  };
  adapter = createWeixinAdapter({
    accountId:credentials.accountId, token:credentials.token, baseUrl:credentials.baseUrl,
    ownerId, mediaEnabled:false, fetchFn, polling:{enabled:live},
    onConnectionState:({status})=> console.error("连接状态:",status),
  });
  bot = new Chat({userName:"smoke",adapters:{weixin:adapter},state:createMemoryState(),logger:"silent"});
  bot.onDirectMessage(async (thread, message) => {
    // Never reply unless the owner sends this run's unique challenge.
    if (controller.signal.aborted || message.author.userId !== ownerId) return;
    if (message.text !== command && message.text !== command + "-slow") return;
    if (message.text.endsWith("-slow")) {
      try { await delay(30_000, undefined, {signal:controller.signal}); }
      catch { return; }
    }
    if (controller.signal.aborted) return;
    try {
      await thread.post(fixedReply);
      if (live) console.error("固定测试回复已提交；请在手机确认收到。");
    } catch {
      console.error("回复失败或结果不明；不会自动重发。");
    }
  });
  await bot.initialize();
  if (live) {
    console.error("请在微信发送:",command,"；30秒长任务测试:",command+"-slow");
    console.error("按 Ctrl+C 停止；断网再恢复，等待连接状态恢复后重新发送测试命令。");
    await new Promise(resolve=>{
      controller.signal.addEventListener("abort",resolve,{once:true});
      if(controller.signal.aborted) resolve();
    });
  } else {
    await adapter.pollOnce();
    await adapter.pollOnce();
    assert.equal(sent.length,1);
    assert.equal(sent[0].to_user_id,ownerId);
    assert.equal(sent[0].item_list[0].text_item.text,fixedReply);
    console.log("Offline smoke passed: owner-only, one fixed reply, duplicate replay suppressed.");
  }
} catch {
  if (!controller.signal.aborted) {
    console.error("Smoke test failed; consult connection status, no raw credentials or messages logged.");
    process.exitCode=1;
  }
} finally {
  controller.abort();
  // SDK may manage lifecycle; explicit adapter shutdown handles partially initialized cases.
  try { if (bot) await bot.shutdown(); else await adapter?.disconnect(); }
  catch { console.error("Stop incomplete; wait for lease expiry before retrying."); process.exitCode=1; }
  process.removeListener("SIGINT",cancel);
  process.removeListener("SIGTERM",cancel);
}
