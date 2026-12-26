# @azrael/chat-adapter-weixin

独立的 [Chat SDK](https://chat-sdk.dev/) 微信私聊适配器。协议对齐腾讯 [v3.0.0-beta-1，6486fd1f](https://github.com/Tencent/openclaw-weixin/tree/6486fd1f86502951a6045ac720f7f796b21691a3)，不依赖 OpenClaw，不含 CloudCLI 业务。此 0.4.0 候选尚未发布到 npm；使用真实微信前需验证自己的接入资格。

## 先离线跑通

```sh
npm ci --ignore-scripts
npm run typecheck && npm test && npm run build
node examples/offline.mjs
node examples/restart-receipt.mjs
npm pack --ignore-scripts
```

在源码目录运行 `npm run test:package`：重新构建、打包、在临时空白宿主安装 tarball，验证 ESM 导出、TypeScript 声明、CLI、真实 SDK 离线收发及 SQLite 重启。它不会登录微信或发布 npm；安装依赖时可能访问 npm。回执和测试安装目录用后清除。

测试宿主可在自己的项目目录安装，不用复制任何协议源码：

```sh
npm install --save-exact /absolute/path/azrael-chat-adapter-weixin-0.4.0.tgz chat@4.49.0
# 仅运行随包示例时需要这个内存状态适配器；生产使用宿主自己的持久 StateAdapter。
npm install --save-dev --save-exact @chat-adapter/state-memory@4.49.0
node node_modules/@azrael/chat-adapter-weixin/examples/offline.mjs
```

临时 tarball 路径仅用于试接，不应提交为生产依赖。待候选正式发布并通过真实微信验收，再切换到确定版本的 scoped npm 包；不要安装无 scope 的同名包。

## 接入私聊文本

```ts
import { Chat } from 'chat';
import { createMemoryState } from '@chat-adapter/state-memory';
import { createWeixinAdapter } from '@azrael/chat-adapter-weixin';

// hostCredentials 是你在扫码后保存到 secret manager 的结果；不要记录或回显它。
if (!hostCredentials.userId) throw new Error("请先在宿主绑定允许私聊的微信身份");
const weixin = createWeixinAdapter({
  accountId: hostCredentials.accountId,
  token: hostCredentials.token,
  ownerId: hostCredentials.userId,
  baseUrl: hostCredentials.baseUrl,
});
const bot = new Chat({userName:'assistant', adapters:{weixin}, state:createMemoryState()});
bot.onDirectMessage(async (thread, message) => {
  // 在此之前由宿主校验用户权限。不要将任意发信人映射成 Agent 管理员。
  await thread.post(`收到：${message.text}`);
});
await bot.initialize();
// 宿主退出时：await weixin.disconnect();
```

普通回调适合本地体验，不保证崩溃后可靠投递；`createMemoryState()` 重启即丢状态。生产宿主应提供持久 StateAdapter 和 `durableInbound`。后者**替代**普通入站回调：见 `examples/durable-inbox.mjs`，按账号和稳定事件 ID 幂等落库后再返回；数据落库失败抛错，游标不越过本批。Agent 应从已入库消息另行调度，不应在收据回调等待模型或重复执行。不同进程/实例不要争抢同一账号。Context token、StateAdapter 和消息文本也是私密数据；不要记录、跨账号复用或放进工作区。

## 私聊媒体（显式启用）

默认仍为纯文本。显式设置 `mediaEnabled: true` 后，实时 DM 或 `durableInbound` 可读 `message.attachments`。**先校验发信人和消息权限**，再按顺序调用每个附件的 `await attachment.fetchData()`。仅处理可信微信 CDN、已加密的附件；不会访问联系人给的任意网址。文件名只供展示，不作本地路径，附件不要自动执行。

| 能力 | 入站 | 出站 |
|---|---|---|
| 图片、文件、视频 | 延迟下载并解密 | 默认单件；开启 orderedSending 后可一次提交多件，按序发成不同消息 |
| 微信语音 | 有平台转写时取文本；否则按编码返回原始 SILK、MP3、AMR 或不透明文件；可选将 SILK 本地转为 WAV | 不生成微信语音条；音频文件可作为普通文件发送 |

```ts
// 数据来自宿主已授权的文件选择，而非用户给出的可访问 URL。
await thread.post({ raw: "", files: [{filename: "photo.png", mimeType: "image/png", data: bytes}] });
// 持久出件用同一 sendId 对账；结果 uncertain 时不要用新 ID 重发。
await weixin.postMedia(thread.id, {filename: "report.pdf", data: pdf}, {sendId: outboxId});
```

- 只收发单件不超过 8 MiB 的媒体；30 秒 CDN 请求时限，同账号最多一个下载和一个待发送媒体。仅接受本地 Buffer/Blob（FileUpload 也可用 ArrayBuffer）。不允许 URL 附件。默认发件仅单件无说明文字；开启 0.3 有序发件后，可发送图文和多个附件。一律拒绝重定向。除非后续双人审查并固定增加允许的 CDN 源，否则其他区域源或未加密资源会被拒绝。
- **持久收件**：下载链接、解密密钥只保存在当前消息的函数闭包，不进入 SDK 的 raw、队列或普通状态。旧的单条 durable-inbox 示例只存文本；0.4 批量收件箱将获准附件字节与事件在同一 SQLite 事务提交。如果需要可靠附件，宿主必须在 `durableInbound` 返回前把获准接收的附件存入自己的私有存储，并按 eventId 去重；重启后无法从已序列化的 SDK 描述符重建下载。普通 SDK 实时 handler 可读附件，但不保证跨进程排队后还能下载。
- 已做离线 Chat SDK 收发、重放和失败验证；实际账号的媒体权限、地区 CDN、手机表现尚待自愿扫码验证。遵循上游媒体格式，不宣称协议提供端到端完整性认证。

## 能力边界

- V1 面向官方 iLink 私聊文本，不承诺群聊、消息编辑、删除、远程历史或伪流式更新；媒体仅限上述实验能力；请求腾讯成功只代表平台受理，不等于手机实际收到。
- 超时等投递结果不明，不应自动重试，更不能重新执行 Agent。登录遇到 PIN、实名或权限阻断，交由操作者按官方流程处理，不跳过验证。
- 完整计划与验收门槛见 [设计文档](docs/设计/微信适配器.md)；来源、版权及协议升级方式见 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES.md)。

### 读取二维码 / 保存授权

宿主可调用 `startWeixinLogin({ onQRCode, onVerifyCode, onRealNameQRCode, signal, saveCredentials })`。二维码只向发起绑定者显示；不要把回调参数或凭证打印到日志。终端登录需显式保存，例如 `weixin-chat-adapter login --save --state-dir /path/to/private-dir`；不能用 `--json`/`--env` 将 token 输出到控制台。默认本人绑定，他人绑定涉及腾讯实名验证。若服务返回区域域名，核实后在宿主的 `trustedApiOrigins` 里显式加入精确 HTTPS origin；不要允许任意用户控制这个配置。

Windows 下 CLI 不写明文凭证；请用库的 saveCredentials 回调连接宿主安全存储。Unix CLI 使用私有目录与 0600 文件，不覆盖已有凭证。断开连接不代表腾讯已撤销 token；解绑时还需宿主删除保留的授权与账号状态，在微信侧管理或撤销平台授权。

从 0.1.4 升级时请先停旧实例。候选版使用新的 `weixin-v3` 状态空间，不导入旧游标或上下文；首次启动可能重收近期消息，首次主动回复需等联系人发来新消息。不要同时运行新旧轮询实例。

**旧私聊历史：** 当前版以完整私聊 threadId 作为 channelId，每个联系人独立，threadId 格式不变。如果试用过旧版且开放了多个联系人，停旧实例后应清除旧的账号级 Chat SDK 历史缓存（4.49.0：`msg-history:weixin:<base64url账号>`，不要删除带有联系人后缀的私聊键），并移除旧 channelId 的订阅或授权。不要把旧的混合历史导入任何一个私聊；宿主只能使用从已授权私聊生成的 channelId 查询历史，不能直接接受用户提供的任意键。

收件时接受 iLink 的顶层消息标识，也支持仅带 item.msg_id 的私聊。仅对没有任何稳定标识的畸形条目记录不含正文/身份的警告并跳过，避免一直重试同一批；宿主收据失败仍不推进游标。

普通 SDK 回调采用“先登记、最多尝试一次”，不是可靠队列。回调可能已经调用工具、或手机可能已收到回复；失败时仅记录不含正文的事件 ID 供人工核对，不重跑回调。崩溃发生在登记后、回调前可能漏处理；跨重启需使用持久 StateAdapter，收据保留 30 天。不能接受这个取舍时，请使用 durableInbound 和持久 inbox。

附件下载异常可检查导出的 `WeixinMediaError.outcome`：`permanent`（无效地址/密钥/长度等不可恢复拒绝）应持久记录拒绝原因后完成该条收据；`retryable`（CDN 暂时不可用、网络、下载忙）应让宿主持久收件回调失败并等待重放；`cancelled` 也应抛错，不能推进游标。错误仅含分类与安全 code，不含下载凭证。使用旧 durableInbound 时，宿主自行实现附件落盘及失败分类；使用 0.4 批量收件箱时，适配器已提供 SQLite 实现。

### 实机私聊验收（仅测试账号）

```sh
npm ci --ignore-scripts
npm run build
node examples/live-smoke.mjs
node examples/live-smoke.mjs --live
```

默认命令仅执行合成数据测试，不联网。只有显式 `--live`、本地交互终端才允许联网扫码；如需 PIN，可加 `--verify-pin`。仅本次进程内保存凭证，账号返回的本人身份缺失则拒绝连接。扫码后按照终端显示发送随机挑战词，手机应仅收到固定测试回复。发送后缀 `-slow` 的挑战词，等待 30 秒确认长任务回复；短暂断网恢复后观察连接状态，再发挑战词验证重连。按 Ctrl+C 停止轮询；重新运行需重新授权，不在磁盘存 token。媒体关闭，不调用 Agent、不回显消息正文、不回复其他联系人，也不会自动重发结果不明的回复。退出前请在微信侧管理或撤销测试授权。该示例为手工验收入口，默认离线测试通过不代表真机验证通过。

### 0.3：有序图文发送（默认关闭）
Set `orderedSending: {}` and `mediaEnabled: true` to enable a Chat SDK
`thread.post({markdown, files})` as separate, ordered Weixin messages (text
segments, then files, then SDK attachments). This does not create one native
bubble. Optional `longTextFileThreshold` sends the original Markdown as
`message.md` before attachments; with media disabled long text remains text.

For durable outboxes use `adapter.postOrdered(threadId, message, {sendId: outboxId})`.
SDK-generated IDs are convenient for one-off posts, **not** stable across calls.
`adapter.getOrderedReceipt(threadId, outboxId)` returns per-child client IDs,
platform IDs (when supplied) and accepted/rejected/uncertain/not-attempted.
The returned SDK message ID represents the last accepted child, not a combined
Weixin message. Resuming with the same ID requires identical content and ordering.
Accepted children skip; rejection or uncertain outcome blocks continuation. Do
not retry the whole batch under a different ID. An upload failure prior to a
Weixin send leaves that child not-attempted. A crash after reserving a child is
conservatively uncertain. Manual reconciliation is required before any alternate
delivery; iLink does not promise client-side exactly-once delivery.

Use a durable Chat SDK StateAdapter supporting atomic setIfNotExists. Parent
fingerprints and child receipt keys have no automatic expiry, and contain no
message body or binary payload. A memory StateAdapter loses receipts on restart.
The host must manage private storage and retention; removing a receipt removes
its duplicate guard. Maximum 8 attachments, 8 MiB/file and 32 MiB/plan.

Explicit interleaving, unlike the SDK's fixed text/files/attachments sequence:

```ts
await adapter.postOrdered(threadId, [
  {text:"First"},
  {file:{filename:"photo.png",mimeType:"image/png",data:imageBuffer}},
  {text:"After the image"},
  {file:{filename:"report.pdf",mimeType:"application/pdf",data:pdfBuffer}},
], {sendId: durableOutboxId});
```

All parts are frozen and validated **before** the first platform send. Up to
eight whole plans can wait for the single queue; only one plan is prepared at
a time. Keep submitted input immutable until its Promise completes. The
adapter uses local bytes only, with at most 8 attachments (including any
generated Markdown file), 8 MiB per output file, 32 MiB per output plan,
400,000 UTF-16 units and 100 text segments (each ≤4,000 units).
Optional `orderedSending.imagePreprocessor` is a trusted local callback for
PNG/JPEG/WebP that receives an AbortSignal, never a URL. The adapter validates
container headers and limits input to 16 MiB/16 MP, verifies output dimensions
and 8 MiB size, and times out after 5 seconds; animated PNG/WebP conversion
is rejected. Host plugins must themselves use an abortable worker for CPU-heavy
processing and remain occupied until actually finished. Other image formats
remain unchanged. Output must be deterministic for crash recovery.

Use `orderedSending.bindingVersion` as an opaque host generation and advance it
on rebinding even when the token is unchanged. Changed token, owner, endpoint
or generation prevents old receipt reuse. Legacy send IDs and ordered IDs
share a durable conflict guard: never reuse an ID across these APIs.
Pre-0.3 legacy IDs with surviving historical records but no durable guard
are rejected conservatively (an expired child could already have been accepted);
reconcile manually instead of resending them. The 0.3 state uses nonexpiring
send guards and claims (including legacy sends); a durable host must provide
capacity/retention controls and never erase uncertain or retryable IDs. A
historical ID whose old 30-day records were already lost cannot be inferred by
the adapter; the host must never restore those IDs as new outbox work.
`examples/ordered-restart.mjs` exercises the packaged API with reopened SQLite
and synthetic iLink responses; its in-process lease is not a multi-process
production StateAdapter.

### 0.4：跨重启的连续私聊收件（默认关闭）

同一用户快速发「文字、图片、图片、文字」，宿主可以只启动一次 Agent，同时保留四个原事件和附件顺序。用 `new WeixinBatchInbox({db,accountId,bindingFor,receive})` 并传入 `messageBatching`；不要同时传旧的 `durableInbound`。默认等最后一条后 2 秒，最迟第一条后 8 秒，满 10 条提前封批。以 `/` 开头的命令独立交付。

- `bindingFor(threadId)` 返回**当前有效、不可复用**的宿主绑定版本或 `null`。解绑、换人或账号凭据变化后，不得给新身份交付旧消息或附件。
- `receive(batch)` 只把 `batch.id` 与原事件**幂等写入宿主持久 inbox**，事务成功才返回。不要在此直接调用 Agent 或第三方服务；进程崩溃后同一 ID 可能重投。已入宿主 inbox 之后的外部动作不保证恰好一次。
- 默认附件关闭。显式 `mediaEnabled:true` 后，先持久化授权附件的字节/结果，再推进游标。通过 `inbox.readAttachment(threadId, ref)` 读取，不提供外部 URL；宿主应保护数据库、备份以及 WAL 文件，在私有目录使用 0600/0700 或 Windows 用户 ACL。诊断日志不要打印 envelope 正文。
- `structuredReferences:true` 将引用预览与本轮正文分开（合并模式自动开启），仅凭同一私聊与绑定可解引用。协议没有提供真实引用 ID 时不猜测。
- `voiceFormat:"wav"` 只改变**接收**无转写 SILK 的处理，可在宿主额外安装 `silk-wasm@3.7.1`；解码成功才返回 WAV，否则仍给原 SILK 与正确 MIME。MP3、AMR 不改。可以发送音频文件，不是原生微信语音条。
- **回滚前**先停止接收新消息、交付完已封批的数据，并对账未确认发送。旧版本不能消费新 inbox，别清库。

[离线可运行的 SQLite 宿主示例](examples/batched-consumer.mjs)展示公开 API、进程重开和 host receipt。示例中的内存 Chat state 仅作夹具；生产要配共享、持久、支持原子 claim/租约的 Chat SDK StateAdapter。


`inbox.status()` 返回各状态计数；`purgeTerminal(beforeMs)` 只删除截止时间前已交付的内容和字节，保留防重放身份记录。隔离的旧绑定批次默认不清理，需管理员显式选择。待处理上限 128 条，账号数据预算 256 MiB；达到上限后反压，不删除未交付的数据。可注入 `blobStore` 在同一 SQLite 事务内持久化字节（例如宿主加密 BLOB）；不把普通外部对象存储写入伪装成事务。宿主 `receive` 如有独立绑定表，应在同一 host 事务内核对绑定版本。

窗口时间以**看见消息**而不是图片下载结束为准。同一私聊已有一张图片正在持久化时，2 秒静默点不会把刚刚连发的文字提前交给 Agent；另一个私聊仍可按时交付。达到首条后 8 秒，即使图片尚未完成也先交付已持久的成员，较晚完成的内容进入后续批次；下载失败或已观察到消息本身都不算已安全收件。
