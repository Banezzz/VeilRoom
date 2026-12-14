# NodeCrypt

🌐 **[English README](README_EN.md)**

NodeCrypt (`v2.1.0`) 是一个零知识、无历史记录的**全栈后量子混合端到端加密（Full-Stack PQ-E2EE）**实时聊天房间系统。所有密钥协商、房间密码派生与加解密都在浏览器本地完成；中继服务器（Cloudflare Workers + 按房间分片的 Durable Objects，或自托管 Node.js）仅盲转发加密密文与路由元数据，无法读取任何用户名、消息、图片或文件明文。

## 核心特性

- **[房间通话](#房间通话)** 支持端到端加密的纯语音会议、视频通话和屏幕共享。直连或 TURN 最多 12 人语音、4 人视频，SFU 最多 16 人。
- **全栈后量子加密（v2.1.0）**：
  - **点对点 E2EE 层（v2）**：采用 `X25519 + ML-KEM-768 (FIPS 203)` 混合密钥协商、`PBKDF2-SHA256`（210,000 次迭代）房间密码派生、`HKDF-SHA256` 转录绑定双向密钥调度、`AES-256-GCM` AEAD 防重放计数器加密，以及 **128-bit Safety Number**（8 组 4 位十六进制指纹）带外 MITM 核验。
  - **中继信令层（v3）**：全面淘汰传统 `RSA-2048 / ECDH P-384 / AES-256-CBC`（移除 `aes-js` 与 `js-sha256`），由共享模块 `shared/relay-crypto.js` 提供 `ML-DSA-65 (FIPS 204)` 服务端身份签名 + `X25519 + ML-KEM-768 (FIPS 203)` 混合密钥协商 + `HKDF-SHA256` + `AES-256-GCM` 认证加密。
- **按房间分片 Durable Objects 与 WebSocket Hibernation**：Cloudflare Worker 按 `?r=<32-hex>` 路由至独立 `ChatRoom` Durable Object 分片实例，消除单实例瓶颈；启用 Cloudflare WebSocket Hibernation API（`acceptWebSocket` / `serializeAttachment` / `webSocketMessage` / `webSocketClose` / `webSocketError`）与自动心跳（auto-ping），减少空闲连接的运行时长费用。
- **零已知漏洞依赖与自动化 CI**：根项目与 `server/` 依赖全部升级至 `0 vulnerabilities`（`server/` 迁移至 ESM 与 `ws@^8`），并内置轻量 GitHub Actions CI（`.github/workflows/ci.yml`）在 PR 与 `main` push 时自动运行契约门禁、ESLint、Vitest 单元测试、Vite 构建与独立服务端语法检查。
- **无聊天历史** 服务端不保存聊天内容。新成员无法查看过去的消息。Durable Object 存储中继身份密钥和轮换状态。
- **多房间与 1 对 1 私聊**：单会话可同时加入多个加密房间并显示未读角标；点击成员列表中的成员可切换加密 1 对 1 私聊，点击成员盾牌图标可打开 Safety Number 核验弹窗且不误触私聊。
- **端到端加密文件传输**：支持单文件与多文件归档上传，使用 `fflate` 异步 Web Worker 压缩并按 **96 KB 分卷**切分（确保加密帧严格低于 **512 KB** WebSocket 帧上限），下载端解压并执行 **SHA-256** 校验，内置 **50 MB** 单次传输大小限制与发送背压控制。
- **自适应图片粘贴**：支持直接粘贴图片（8 MB 输入限制），按中继帧预算（180 KB Data URL 目标）自适应缩放编码（WebP / JPEG），端到端加密发送并支持灯箱预览。
- **加密分享链接（`#r=&p=`）**：点击房间菜单「分享」可将房间名称与密码以 AES-GCM 加密写入 URL Fragment（`#r=...&p=...`，不发送至 HTTP 服务器或访问日志）；打开链接后自动填充并锁定 `readOnly` 密码框（隐藏密码显隐按钮），同时通过 `history.replaceState` 抹除地址栏参数。
- **一键随机安全房间与密码显隐切换**：登录页与加入房间弹窗支持密码显隐按钮；点击「随机生成安全房间」会自动生成 `room-xxxxxx` 房间名与 16 位强密码并自动切换为明文可见以便复制。
- **实时连接状态与清空聊天与缓存**：房间顶栏实时展示连接状态（已连接 / 连接中 / 重连中 / 已断开），菜单提供一键「清空聊天与缓存」，立即清除当前房间内存消息与本地文件传输缓存。
- **严格 CSP 与安全响应头**：Cloudflare Worker 统一注入严格 `Content-Security-Policy`（`script-src` 禁止 `'unsafe-inline'` 与 `blob:`，`worker-src 'self' blob:` 支持 `fflate` 异步压缩和同源媒体加密 Worker）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Permissions-Policy`、`Strict-Transport-Security`，并强制校验 WebSocket `Origin` 及 `DOMPurify` HTML 净化。

## 安全架构（v2.1.0）

NodeCrypt 严格分离**端到端内容加密层**与**零知识中继信令层**，两层全部采用经审计的 `@noble/*` 纯 JavaScript 后量子与现代密码学实现（彻底禁用 `elliptic`、`js-chacha20`、`aes-js` 与 `js-sha256`）：

### 1. 端到端加密层（Peer-to-Peer PQ-E2EE，`client/js/crypto.pq.js`）

此层保护聊天内容、通话信令与媒体密钥分发。音视频帧由浏览器单独加密，详见[房间通话](#房间通话)。

- **混合密钥协商**：每对在线成员基于中继分配的 `clientId` 确定 Initiator / Responder 角色，执行临时 `X25519`（RFC 7748）+ `ML-KEM-768`（FIPS 203）混合密钥协商，同时抵御经典攻击与「先截获、后量子解密（HNDL）」威胁。
- **房间密码 KDF**：房间密码经 `PBKDF2-SHA256`（210,000 次迭代，结合房间哈希加盐）派生房间隔离密钥材料；服务器永不接触房间密码，密码不一致的成员在密码学上完全隔离。
- **转录绑定密钥调度**：`HKDF-SHA256` 将 `(X25519 共享密钥 || ML-KEM-768 共享密钥 || PBKDF2 房间密钥)` 与长度前缀编码的完整握手转录（房间哈希、双方 ID、双方临时公钥与 KEM 密文）绑定，派生独立的双向密钥（`nc-v2-i2r` / `nc-v2-r2i`）与 **128-bit Safety Number**（`8 × 4` 位大写十六进制）。
- **认证加密与防重放**：所有聊天文本、私聊、图片与文件分卷均使用 `AES-256-GCM` AEAD（NIST SP 800-38D）加密，结合随机前缀 + 64 位单调递增序列号构建 96-bit IV、绑定发送方/接收方/序列号 AAD，并按方向校验严格递增防重放计数器。

### 2. 零知识中继信令层（PQ v3 Relay Signaling，`shared/relay-crypto.js`）

由 `worker/index.js`、`server/server.js` 与 `client/js/NodeCrypt.js` 共同复用：

- 在生产环境 `TLS 1.3`（WSS）之上，由中继服务器提供 `ML-DSA-65`（FIPS 204）后量子身份签名 + 客户端-服务器 `X25519 + ML-KEM-768`（FIPS 203）混合密钥协商 + `HKDF-SHA256` 密钥派生 + `AES-256-GCM` 认证加密信令通道。
- Cloudflare Worker 按 `?r=<32-hex>` 路由至独立的 `ChatRoom` Durable Object 分片，并通过 WebSocket Hibernation（`acceptWebSocket` / `serializeAttachment` / `webSocketMessage` / `webSocketClose` / `webSocketError`）与 auto-ping 降低长连接开销。
- 该层仅承载房间哈希、成员 `clientId` 列表及点对点 PQ-E2EE 不透明密文，服务器始终保持零知识盲转。

### 加密握手与消息流程

```mermaid
sequenceDiagram
    participant A as 客户端 A (Initiator)
    participant S as 零知识中继服务器 (?r=<32-hex> 分片)
    participant B as 客户端 B (Responder)

    Note over A,B: PQ v3 信令层: TLS 1.3 + ML-DSA-65 / X25519 + ML-KEM-768 / HKDF-SHA256 / AES-256-GCM
    A->>S: WSS 连接 (?r=<32-hex>) + 混合握手 (验证 ML-DSA-65 签名)
    S-->>A: 分配 clientId + 建立 AES-256-GCM 信令通道
    B->>S: WSS 连接 (?r=<32-hex>) + 混合握手 (验证 ML-DSA-65 签名)
    S-->>B: 分配 clientId + 建立 AES-256-GCM 信令通道

    A->>S: 加入房间 (仅发送房间名 SHA-256 哈希)
    B->>S: 加入房间 (仅发送房间名 SHA-256 哈希)
    S-->>A: 加密成员 ID 列表 (含 selfId)
    S-->>B: 加密成员 ID 列表 (含 selfId)

    Note over A,B: PQ-E2EE v2 层: 各自通过 PBKDF2-SHA256 (210k) 派生房间密码密钥
    Note over A: 确定性角色 (A.id < B.id): 生成临时 X25519 + ML-KEM-768 密钥对
    A->>S: pq-init (X25519 公钥 + ML-KEM-768 公钥)
    S-->>B: 盲转发 pq-init
    Note over B: 执行 X25519 ECDH + ML-KEM-768 封装
    B->>S: pq-resp (X25519 公钥 + ML-KEM-768 密文)
    S-->>A: 盲转发 pq-resp

    Note over A,B: HKDF-SHA256(混合共享密钥 + 房间密码密钥 + 握手转录)
    Note over A,B: 派生双向 AES-256-GCM 密钥 + 128-bit Safety Number (8 × 4 Hex)
    A->>S: AES-256-GCM 密文 (用户名 / 消息 / 图片 / 96 KB 文件分卷)
    S-->>B: 盲转发 E2EE 密文 (服务器无法解密)
    Note over B: 验证防重放计数器与 GCM 标签并解密
```

### 技术栈

| 组件 | 实现 |
| --- | --- |
| 端到端密码学（v2） | `@noble/post-quantum`（`ML-KEM-768`）、`@noble/curves`（`X25519`）、`@noble/ciphers`（`AES-256-GCM`）、`@noble/hashes`（`HKDF-SHA256` / `PBKDF2-SHA256` / `SHA-256`） |
| 中继信令层（v3，`shared/relay-crypto.js`） | `@noble/post-quantum`（`ML-DSA-65`、`ML-KEM-768`）、`@noble/curves`（`X25519`）、`@noble/ciphers`（`AES-256-GCM`）、`@noble/hashes`（`HKDF-SHA256` / `SHA-256`） |
| 浏览器原生加密 | Web Cryptography API（分享链接、音视频帧的 `AES-GCM` 与 CSPRNG） |
| 前端与压缩安全 | 原生 ES6+、Vite、`fflate`（异步 Blob Worker）、`DOMPurify`、`@dicebear/core` |
| 服务端运行时 | Cloudflare Workers + 分片 Durable Objects（WebSocket Hibernation + auto-ping）或 Node.js 22 ESM + `ws@^8`（`server/server.js`） |
| 持续集成 | GitHub Actions（`.github/workflows/ci.yml`，Node 22 `.nvmrc`） |

## 房间通话

**7～10 人开会**时，发起人先选「纯语音会议」。网络通畅且所有人都愿意向房友公开 IP 时，可以直接用 P2P。手机上行带宽有限或需要隐藏 IP 时，优先用已配置的 SFU。仅关闭摄像头不会提高视频通话的人数上限。

| 连接方式 | 纯语音 | 语音与视频 | 数据路径与适用场景 |
| --- | ---: | ---: | --- |
| P2P 直连 | 12 人 | 4 人 | 浏览器之间逐对发送。无需 Realtime 凭据，使用 [Cloudflare 免费 STUN](https://developers.cloudflare.com/realtime/turn/faq/) 寻址。房友可能看到彼此的公网 IP，受限网络可能无法连通。 |
| TURN 中继 | 12 人 | 4 人 | 浏览器仍逐对发送，强制经过中继。房友看到中继地址，中继可见 IP 和连接时间。适合需要隐藏 IP 或无法直连的小组。 |
| SFU 转发 | 16 人 | 16 人 | 每条音视频轨道只上传一份，由 Cloudflare 分发给订阅者。房友无需交换真实 IP，服务可见连接及轨道元数据。适合多人会议。 |

人数含发起人，仅限制本次通话。10 人时，P2P 和 TURN 中的每个浏览器都要发送 9 份音频，SFU 中每个浏览器只需上传 1 份。实际体验取决于设备、上行带宽和网络环境。

### 发起与加入

1. 所有人进入同一个聊天房间。打开「房间通话」，由发起人选择连接方式和通话类型。加入聊天不会打开麦克风或摄像头。
2. 每次直连都需明确同意 IP 提示。使用 TURN 或 SFU 时输入站长单独提供的**通话访问码**。随后发起或加入通话，并授权麦克风。中继失败时应用不会自动切换到直连。
3. 后续加入者沿用已选的连接方式和类型。纯语音会议不发送视频，不能开摄像头或共享屏幕。若需要改变通话类型，请所有人挂断后重新发起。
4. 可静音或收起面板继续聊天。视频通话默认关闭摄像头，共享屏幕会替换摄像头，停止共享后需手动重开。SFU 默认接收所有人的语音和一路主讲视频，可切换至全员画面。
5. 挂断、切换房间、离线、信令断开或离开页面会停止采集。私聊对象只影响消息接收者。通话向符合条件的房间成员开放，包括后来加入的人。

### 加密、隐私与兼容性

所有模式均通过聊天的 X25519 + ML-KEM-768 混合握手建立认证通道，为每条发送轨道分发独立的随机 256 位密钥。浏览器在 WebRTC 传输加密之外使用 AES-256-GCM 逐帧加密，认证轨道上下文和必要的明文编解码头，检查帧计数以拒绝重放。SFU 成员变化时发布者轮换发送密钥。敏感会议请使用强房间密码并通过独立渠道核对 Safety Number。

NodeCrypt 不录制通话。应用不会把媒体、通话密钥或用户输入的访问码写入文件、聊天历史、浏览器持久存储或服务器数据库。站长配置的访问码作为 Worker Secret 保存。操作系统换页、浏览器诊断和参与者自行录制超出网页控制范围。

请使用 HTTPS（本机 localhost 除外）和新版 Chrome、Edge、Firefox 或 Safari。通话需要 [WebRTC 编码帧变换](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpScriptTransform)及相应编解码器（音频 Opus、视频 VP8）。缺少必要能力时仍可聊天，通话不会降级加密。共享屏幕还需浏览器支持 `getDisplayMedia`。

### 可选的 Cloudflare Realtime 配置

默认 Worker、Docker 和自托管 Node.js 均可直连。仓库中的 TURN 和 SFU 接口由 Worker 提供。只配置所需服务，将下列值保存到目标项目的 [Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)。

| Secret | 来源与用途 |
| --- | --- |
| `CALL_ACCESS_CODE` | 站点独立访问码，TURN 和 SFU 共用。用密码管理器生成 32～128 位随机字符，仅使用英文字母、数字、下划线和连字符。 |
| `TURN_KEY_ID`、`TURN_KEY_API_TOKEN` | [创建 TURN 密钥](https://developers.cloudflare.com/realtime/turn/generate-credentials/)返回的 `uid` 和 `secret`。 |
| `SFU_APP_ID`、`SFU_APP_SECRET` | [创建 SFU 应用](https://developers.cloudflare.com/realtime/sfu/get-started/connection-patterns/)得到的 App ID 和 App Secret。 |

只把访问码私下发给受信任的参与者。浏览器会将访问码发给本站验证，禁止复用房间密码或服务凭据。长效服务凭据仅留在服务端，不要写入前端、分享链接或 Git。可在部署后访问本站 `/api/calls` 查看 `relay` 和 `sfu` 开关，再用两台设备确认实际连通性。

### 费用与用量

P2P 直连不消耗 Realtime 媒体出站额度。按 [Cloudflare Realtime 定价](https://developers.cloudflare.com/realtime/sfu/platform/pricing/)，同一账户的 TURN 和 SFU 每月共享前 1,000 GB 免费出站流量，超出部分按每 GB 0.05 美元计费。Workers 和 Durable Objects 各自计量。

**站长面板** 在同一个 Worker 上额外绑定一个独立的 [Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)（例如 `stats.example.com`）。保留原有聊天域名和路由。打开 `https://stats.example.com/`，输入独立的站长查询码，查看本周期用量、免费余额和按 UTC 日拆分的 TURN、SFU 出站流量。可手动刷新或每 60 秒自动更新。页面仅在内存中保留查询码。

主站没有费用入口，也不提供查询 API。Docker 和纯静态部署用 `npm run build:docker` 构建，产物不含面板。统计域名不接收聊天 WebSocket。请在目标 Worker 上配置下表前四项，查询码和 API Token 必须使用 Secrets。后两项可按需设置。

| 配置 | 设置方法 |
| --- | --- |
| `CALL_STATS_HOST` | 独立的统计域名，小写且不含协议、端口或路径，例如 `stats.example.com`。不得使用聊天域名。 |
| `CALL_ACCOUNT_ID` | 使用 Realtime 资源所在的 Cloudflare 账户 ID。 |
| `CALL_ANALYTICS_TOKEN` | 创建仅限目标账户的 [Analytics API Token](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/)，授予 `Account → Account Analytics → Read`。 |
| `CALL_USAGE_CODE` | 单独生成站长查询码，字符规则同 `CALL_ACCESS_CODE`。两码不得相同。请勿将查询码分发给通话成员。 |
| `CALL_CYCLE_DAY` | 按实际账期设置起始日（UTC 1～31 日，默认 1）。当月无此日期时取月末。 |
| `CALL_STOP_GB` | 新会话保护线，范围 0～1,000 GB。启用监测后默认 900，设为 0 可暂停签发。 |

**控制新增用量** 任一监测项或保护线生效后，Worker 会在签发新的 TURN 凭据或创建 SFU 会话前检查账户用量。达到保护线、配置不完整或无法获取用量时，拒绝新请求。已建立的通话不会被强制挂断，文字和直连仍可使用。已有部署完全不配置监测和保护线时沿用原行为。

例如，本周期已用 875 GB 时，距免费上限还剩 125 GB，距默认保护线还剩 25 GB。保护线只限制本站新增会话。同账户内其他应用和正在通话的用户仍会消耗额度。统计来自 [Cloudflare GraphQL](https://developers.cloudflare.com/realtime/turn/analytics/)，覆盖整个账户，单个 Worker 实例可缓存结果最多 30 秒。数据可能延迟、[采样](https://developers.cloudflare.com/analytics/graphql-api/sampling/)或包含重叠转发路径，最终费用请以账单为准。

TURN 和 SFU 每人每次限 55 分钟，短期凭证或会话控制令牌一小时过期。服务端限制突发请求，还可按 `wrangler.toml` 示例配置区域限流。请为在途流量预留余量。要避免本部署产生 Realtime 超额费用，保留仅直连配置。

## 部署方式

### 方式一：Cloudflare Workers（推荐）

需要 Node.js 22+ 与 Cloudflare 账号：

```bash
git clone https://github.com/Banezzz/NodeCrypt.git
cd NodeCrypt
npm ci
npm run build
npm run deploy
```

> 说明：`wrangler.toml` 默认配置 `ASSETS` 静态资源与 `ChatRoom` Durable Object，并将 `workers_dev = false` 以配合自定义域名使用；如希望直接通过 `*.workers.dev` 访问，请在 `wrangler.toml` 中按需调整路由或启用 `workers_dev = true`。

也可以通过 **Cloudflare Workers Builds（GitHub 集成）** 自动部署：

1. Fork 或直接连接 `Banezzz/NodeCrypt` 仓库到 Cloudflare Workers 控制台（Import from GitHub）。
2. 设置构建命令为 `npm run build`，部署命令为 `npm run deploy`。
3. 绑定自定义域名并开启 HTTPS（Cloudflare 默认提供 TLS 1.3）。

### 方式二：Docker 或自托管 Node.js（`server/server.js`）

**Docker 构建与运行（基于 `node:22-alpine` 构建与 `alpine:3.21` 极简运行时，内置 `shared/` 模块）：**

```bash
git clone https://github.com/Banezzz/NodeCrypt.git
cd NodeCrypt
docker build -t nodecrypt .
docker run -d --name nodecrypt -p 8080:80 nodecrypt
```

**独立 Node.js 中继服务器（Node.js 22+ ESM）：**

```bash
npm ci
npm run build
cd server && npm ci && node server.js
```

`server/server.js` 使用 `"type": "module"`、`ws@^8` 与 `../shared/relay-crypto-core.js`，默认在 `127.0.0.1:8088` 监听 WebSocket 连接（与 Cloudflare Worker 完整保持 PQ v3 信令及 `clientId` / `selfId` 元数据一致）。请在前方配置 Nginx / Caddy 等反向代理：托管 `dist/` 静态文件并将 WebSocket 升级请求代理至 `127.0.0.1:8088`。

> 注意：非 `localhost` 环境下，浏览器 Web Cryptography API 必须在 **HTTPS / WSS** 安全上下文中运行，自托管部署请务必配置有效 TLS 证书。

## 本地开发与验证

在 Node.js 22+ 环境中安装依赖。启动开发服务前先构建静态资源。

```bash
npm ci
npm run build
npm run dev
```

以下检查独立运行。端到端测试使用本机 Chrome 和隔离的 Wrangler 实例，不需要启动上述开发服务。通话测试使用默认直连配置和合成媒体。

```bash
npm run verify:contract
npm run lint
npm test
```

| 要验证的行为 | 构建后运行 |
| --- | --- |
| 加密聊天、Safety Number、文件下载哈希与 CSP | `npm run verify:e2e` |
| 三方音视频、屏幕共享和错误密钥拒收 | `npm run verify:e2e -- --calls` |
| 10 人纯语音会议 | `npm run verify:e2e -- --voice` |

详见[浏览器验证指南](.agents/skills/verify-nodecrypt/SKILL.md)，包括本地证据目录、线上 CSP 检查与 SFU 本地验证。

仓库内置 GitHub Actions 工作流 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)（基于 `.nvmrc` 的 Node 22），在 `main` 分支的 `pull_request` 与 `push` 时自动执行 `npm run verify:contract`、`npm run lint`、`shared/` 与单元测试 lint、`npm test`、`npm run build` 及 `server/server.js` 语法检查。

## 安全建议

- **使用强房间密码**：建议直接使用「随机生成安全房间」或足够复杂的房间密码，并通过可信渠道共享。
- **核对 128-bit Safety Number**：对高敏感对话，点击成员列表中的盾牌图标并通过其他独立通道核对双方 8 组 Safety Number，防范主动中间人攻击。
- **使用现代浏览器与 HTTPS**：确保原生 Web Cryptography API 与严格传输安全策略生效。

## 致谢、协议与免责声明

- 本仓库维护于 [`Banezzz/NodeCrypt`](https://github.com/Banezzz/NodeCrypt)，最初 Fork 自 [`@shuaiplus/NodeCrypt`](https://github.com/shuaiplus/NodeCrypt)。
- 开源协议：**ISC License**。
- 免责声明：本项目仅供学习、隐私通信与安全技术研究使用，请严格遵守所在国家与地区的法律法规。
