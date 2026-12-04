# NodeCrypt

🌐 **[English README](README_EN.md)**

NodeCrypt (`v2.1.0`) 是一个零知识、无历史记录的**全栈后量子混合端到端加密（Full-Stack PQ-E2EE）**实时聊天房间系统。所有密钥协商、房间密码派生与加解密都在浏览器本地完成；中继服务器（Cloudflare Workers + 按房间分片的 Durable Objects，或自托管 Node.js）仅盲转发加密密文与路由元数据，无法读取任何用户名、消息、图片或文件明文。

## 核心特性

- **全栈后量子加密（v2.1.0）**：
  - **点对点 E2EE 层（v2）**：采用 `X25519 + ML-KEM-768 (FIPS 203)` 混合密钥协商、`PBKDF2-SHA256`（210,000 次迭代）房间密码派生、`HKDF-SHA256` 转录绑定双向密钥调度、`AES-256-GCM` AEAD 防重放计数器加密，以及 **128-bit Safety Number**（8 组 4 位十六进制指纹）带外 MITM 核验。
  - **中继信令层（v3）**：全面淘汰传统 `RSA-2048 / ECDH P-384 / AES-256-CBC`（移除 `aes-js` 与 `js-sha256`），由共享模块 `shared/relay-crypto.js` 提供 `ML-DSA-65 (FIPS 204)` 服务端身份签名 + `X25519 + ML-KEM-768 (FIPS 203)` 混合密钥协商 + `HKDF-SHA256` + `AES-256-GCM` 认证加密。
- **按房间分片 Durable Objects 与 WebSocket Hibernation**：Cloudflare Worker 按 `?r=<32-hex>` 路由至独立 `ChatRoom` Durable Object 分片实例，消除单实例瓶颈；启用 Cloudflare WebSocket Hibernation API（`acceptWebSocket` / `serializeAttachment` / `webSocketMessage` / `webSocketClose` / `webSocketError`）与自动心跳（auto-ping），空闲连接休眠零计费。
- **零已知漏洞依赖与自动化 CI**：根项目与 `server/` 依赖全部升级至 `0 vulnerabilities`（`server/` 迁移至 ESM 与 `ws@^8`），并内置轻量 GitHub Actions CI（`.github/workflows/ci.yml`）在 PR 与 `main` push 时自动运行契约门禁、ESLint、Vitest 单元测试、Vite 构建与独立服务端语法检查。
- **零存储与无历史记录**：无数据库、无持久化消息日志，房间仅驻留内存并在清空后销毁；新加入成员无法查看历史聊天记录。
- **多房间与 1 对 1 私聊**：单会话可同时加入多个加密房间并显示未读角标；点击成员列表中的成员可切换加密 1 对 1 私聊，点击成员盾牌图标可打开 Safety Number 核验弹窗且不误触私聊。
- **端到端加密文件传输**：支持单文件与多文件归档上传，使用 `fflate` 异步 Web Worker 压缩并按 **96 KB 分卷**切分（确保加密帧严格低于 **512 KB** WebSocket 帧上限），下载端解压并执行 **SHA-256** 校验，内置 **50 MB** 单次传输大小限制与发送背压控制。
- **自适应图片粘贴**：支持直接粘贴图片（8 MB 输入限制），按中继帧预算（180 KB Data URL 目标）自适应缩放编码（WebP / JPEG），端到端加密发送并支持灯箱预览。
- **加密分享链接（`#r=&p=`）**：点击房间菜单「分享」可将房间名称与密码以 AES-GCM 加密写入 URL Fragment（`#r=...&p=...`，不发送至 HTTP 服务器或访问日志）；打开链接后自动填充并锁定 `readOnly` 密码框（隐藏密码显隐按钮），同时通过 `history.replaceState` 抹除地址栏参数。
- **一键随机安全房间与密码显隐切换**：登录页与加入房间弹窗支持密码显隐按钮；点击「随机生成安全房间」会自动生成 `room-xxxxxx` 房间名与 16 位强密码并自动切换为明文可见以便复制。
- **实时连接状态与清空聊天与缓存**：房间顶栏实时展示连接状态（已连接 / 连接中 / 重连中 / 已断开），菜单提供一键「清空聊天与缓存」，立即清除当前房间内存消息与本地文件传输缓存。
- **严格 CSP 与安全响应头**：Cloudflare Worker 统一注入严格 `Content-Security-Policy`（`script-src` 禁止 `'unsafe-inline'` 与 `blob:`，`worker-src 'self' blob:` 仅放行 `fflate` 异步 Worker）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Permissions-Policy`、`Strict-Transport-Security`，并强制校验 WebSocket `Origin` 及 `DOMPurify` HTML 净化。

## 安全架构（v2.1.0）

NodeCrypt 严格分离**端到端内容加密层**与**零知识中继信令层**，两层全部采用经审计的 `@noble/*` 纯 JavaScript 后量子与现代密码学实现（彻底禁用 `elliptic`、`js-chacha20`、`aes-js` 与 `js-sha256`）：

### 1. 端到端加密层（Peer-to-Peer PQ-E2EE，`client/js/crypto.pq.js`）

所有点对点用户内容均在此层加密：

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
| 浏览器原生加密 | Web Cryptography API（分享链接 `AES-GCM` 与 CSPRNG） |
| 前端与压缩安全 | 原生 ES6+、Vite、`fflate`（异步 Blob Worker）、`DOMPurify`、`@dicebear/core` |
| 服务端运行时 | Cloudflare Workers + 分片 Durable Objects（WebSocket Hibernation + auto-ping）或 Node.js 22 ESM + `ws@^8`（`server/server.js`） |
| 持续集成 | GitHub Actions（`.github/workflows/ci.yml`，Node 22 `.nvmrc`） |

## 部署方式

### 方式一：Cloudflare Workers（推荐）

需要 Node.js 22+ 与 Cloudflare 账号：

```bash
git clone https://github.com/Banezzz/NodeCrypt.git
cd NodeCrypt
npm install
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

`server/server.js` 使用 `"type": "module"`、`ws@^8` 与 `../shared/relay-crypto.js`，默认在 `127.0.0.1:8088` 监听 WebSocket 连接（与 Cloudflare Worker 完整保持 PQ v3 信令及 `clientId` / `selfId` 元数据一致）。请在前方配置 Nginx / Caddy 等反向代理：托管 `dist/` 静态文件并将 WebSocket 升级请求代理至 `127.0.0.1:8088`。

> 注意：非 `localhost` 环境下，浏览器 Web Cryptography API 必须在 **HTTPS / WSS** 安全上下文中运行，自托管部署请务必配置有效 TLS 证书。

## 本地开发与验证

项目开发与验证脚本使用 Node.js 22+：

```bash
# 安装依赖
npm install

# 构建前端并启动本地 Cloudflare Workers + Durable Objects 开发服务
npm run build
npm run dev

# 单元测试（Vitest + happy-dom）
npm test

# 静态 Worker / Client 契约门禁（Gate A–E：Workerd 导出、CSP blob worker、分卷帧上限、全栈 PQ 与旧库禁用、DO Hibernation 与分片）
npm run verify:contract

# 真实双端无头 Chrome 端到端验证（Doctor/CSP、PQ Safety Number 校验、文本消息、2 KB & 350 KB 多卷文件 SHA-256 逐字节核对）
npm run build && npm run verify:e2e -- --evidence-dir /tmp/verify-nodecrypt-proof

# 验证线上 Cloudflare 站点时，如边缘开启 Bot Fight Mode / JS Detections 注入根文档内联脚本，可加 --ignore-cf-jsd
# （严格仅过滤目标 origin 根 HTML 的 script-src/script-src-elem inline 违规，并在 report.json 中审计记录）
npm run verify:e2e -- --url https://privacy.curvlabs.xyz --ignore-cf-jsd --evidence-dir /tmp/verify-live-proof

# 代码静态检查
npm run lint
```

仓库内置 GitHub Actions 工作流 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)（基于 `.nvmrc` 的 Node 22），在 `main` 分支的 `pull_request` 与 `push` 时自动执行 `npm run verify:contract`、`npm run lint`、`shared/` 与单元测试 lint、`npm test`、`npm run build` 及 `server/server.js` 语法检查。

## 安全建议

- **使用强房间密码**：建议直接使用「随机生成安全房间」或足够复杂的房间密码，并通过可信渠道共享。
- **核对 128-bit Safety Number**：对高敏感对话，点击成员列表中的盾牌图标并通过其他独立通道核对双方 8 组 Safety Number，防范主动中间人攻击。
- **使用现代浏览器与 HTTPS**：确保原生 Web Cryptography API 与严格传输安全策略生效。

## 致谢、协议与免责声明

- 本仓库维护于 [`Banezzz/NodeCrypt`](https://github.com/Banezzz/NodeCrypt)，最初 Fork 自 [`@shuaiplus/NodeCrypt`](https://github.com/shuaiplus/NodeCrypt)。
- 开源协议：**ISC License**。
- 免责声明：本项目仅供学习、隐私通信与安全技术研究使用，请严格遵守所在国家与地区的法律法规。
