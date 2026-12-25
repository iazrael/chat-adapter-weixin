# Upstream source and licenses

This independent fork derives from [wong2/chat-adapter-weixin](https://github.com/wong2/chat-adapter-weixin/tree/62a2b42a26b48f731ef585114017669fccf95ca5) (0.1.4). The original MIT grant is reproduced in `LICENSE`.

The wire fields, message lifecycle and QR/PIN state machine are based on the Tencent [openclaw-weixin v3.0.0-beta-1 source](https://github.com/Tencent/openclaw-weixin/tree/6486fd1f86502951a6045ac720f7f796b21691a3): `src/api/{api,types}.ts`, `src/auth/{login-qr,bot-spam-ticket,route-tag}.ts`, `src/monitor/monitor.ts` and `src/messaging/send.ts`. The separate Tencent MIT notice is reproduced in full in `LICENSE.tencent`. This fork adapts the protocol for a standalone TypeScript Chat SDK transport. It neither bundles OpenClaw nor represents itself as its official plugin. Adapter version, upstream release and host identity are distinct.

Media wire formats are checked against that same pinned Tencent source: `src/cdn/{aes-ecb,cdn-url,upload,cdn-upload}.ts`, `src/media/media-download.ts` and `src/messaging/send.ts`. This fork implements its own opt-in host policy, byte limits, redaction and SDK attachment lifecycle. No OpenClaw media runner, decoder or additional npm runtime dependency is used.

When rebasing protocol support, pin and record a new upstream commit, compare the actual request, response and authorization branches, and update the offline fixtures. Do not change a header just to match the newest upstream version.
