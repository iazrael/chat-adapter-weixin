// Check the artifact a host installs, not the adjacent source tree or devDependencies.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const host = await mkdtemp(join(tmpdir(), "weixin-package-check-"));
const npm = process.env.npm_execpath;
if (!npm) throw Error("Run via npm run test:package");
const run = (args, cwd = host) => execFileSync(process.execPath, args, { cwd, stdio: "inherit" });
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
try {
  run([npm, "run", "build"], root);
  const [pack] = JSON.parse(execFileSync(process.execPath, [npm, "pack", "--ignore-scripts", "--json", "--pack-destination", host], { cwd: root, encoding:"utf8" }));
  for (const path of ["dist/index.js", "dist/index.d.ts", manifest.bin["weixin-chat-adapter"],
    "LICENSE", "LICENSE.tencent", "THIRD_PARTY_NOTICES.md", "examples/live-smoke.mjs",
    "docs/设计/微信适配器.md", "examples/offline.mjs", "examples/durable-inbox.mjs", "examples/restart-receipt.mjs", "docs/设计/增强版收发与持久合并.md", "examples/ordered-restart.mjs"]) {
    assert.ok(pack.files.some(file => file.path === path), `tarball missing ${path}`);
  }
  const deps = { [manifest.name]: "file:" + pack.filename, chat: manifest.peerDependencies.chat,
    "@chat-adapter/state-memory": manifest.devDependencies["@chat-adapter/state-memory"] };
  await writeFile(join(host, "package.json"), JSON.stringify({ name: "weixin-consumer-smoke", private: true, type: "module", dependencies: deps }));
  // Seed from reviewed resolutions, then let npm reconcile the artifact and prune dev tools.
  await copyFile(join(root, "package-lock.json"), join(host, "package-lock.json"));
  run([npm, "install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"]);
  const installed = join(host, "node_modules", manifest.name);
  const pkg = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
  assert.equal(pkg.version, manifest.version);
  await access(join(host, "node_modules/.bin", process.platform === "win32" ? "weixin-chat-adapter.cmd" : "weixin-chat-adapter"));
  await copyFile(join(root, "scripts/consumer-fixture.mjs"), join(host, "smoke.mjs"));
  await writeFile(join(host, "host.mts"), `
import { createWeixinAdapter, type WeixinDurableInbound, type WeixinAdapterConfig } from "@azrael/chat-adapter-weixin";
const persist: WeixinDurableInbound = async ({ accountId, eventId, message }) => { void [accountId, eventId, message.text]; };
const config: WeixinAdapterConfig = { accountId: "fixture", ownerId: "owner", token: "synthetic", durableInbound: persist };
const adapter = createWeixinAdapter(config);
void adapter.postText(adapter.encodeThreadId({accountId: "fixture", userId: "owner"}), "ok", {sendId:"fixture-outbox"});
void adapter.postOrdered(adapter.encodeThreadId({accountId: "fixture", userId: "owner"}), [{text:"one"},{file:{filename:"proof.txt",data:new Blob(["two"])}}], {sendId:"fixture-ordered"});
`);
  run([join(root, "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--skipLibCheck",
    "--target", "ES2022", "--module", "NodeNext", "host.mts"]);
  run([join(installed, pkg.bin["weixin-chat-adapter"]), "--help"]);
  for (const entry of ["offline", "restart-receipt", "ordered-restart", "batched-consumer", "binding-race", "live-smoke"]) run([join(installed, `examples/${entry}.mjs`)]);
  run(["smoke.mjs"]);
  // A freshly installed tarball must work without the optional decoder. Install it
  // explicitly in the same disposable host for the second pass.
  await copyFile(join(root,"scripts/consumer-voice.mjs"), join(host,"voice.mjs"));
  const {encode}=await import("silk-wasm");
  const {data}=await encode(Buffer.alloc(24000),24000);
  await writeFile(join(host,"synthetic.silk"), data);
  run(["voice.mjs", "without-codec"]);
  run([npm,"install","--ignore-scripts","--no-audit","--no-fund","--prefer-offline","--save-exact","silk-wasm@3.7.1"]);
  run(["voice.mjs","with-codec"]);

  console.log("Consumer tarball check passed:", manifest.name, manifest.version, pack.integrity);
} finally {
  await rm(host, { recursive:true, force:true });
}
