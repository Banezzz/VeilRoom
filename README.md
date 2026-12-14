# NodeCrypt

🌐 **[English README](README_EN.md)**

NodeCrypt (`v2.1.0`) 提供匿名、无聊天历史的加密房间，支持文字、私聊、图片、文件和房主主持的音视频会议。浏览器用混合后量子握手保护端到端内容。中继管理房间和会议的必要控制信息，无法读取聊天内容、媒体密钥或音视频明文。

## 核心特性

- **[房间通话](#房间通话)** 每个房间同时只有一个会议。房主决定通信方式和权限，其他人沿用相同设置。支持独立屏幕共享、设备预检、仅收听、实时白板、端侧字幕和本地背景模糊。
- **全栈后量子加密（v2.1.0）**：
  - **点对点 E2EE 层（v2）**：采用 `X25519 + ML-KEM-768 (FIPS 203)` 混合密钥协商、`PBKDF2-SHA256`（210,000 次迭代）房间密码派生、`HKDF-SHA256` 转录绑定双向密钥调度、`AES-256-GCM` AEAD 防重放计数器加密，以及 **128-bit Safety Number**（8 组 4 位十六进制指纹）带外 MITM 核验。
  - **中继信令层（v3）**：全面淘汰传统 `RSA-2048 / ECDH P-384 / AES-256-CBC`（移除 `aes-js` 与 `js-sha256`），由共享模块 `shared/relay-crypto.js` 提供 `ML-DSA-65 (FIPS 204)` 服务端身份签名 + `X25519 + ML-KEM-768 (FIPS 203)` 混合密钥协商 + `HKDF-SHA256` + `AES-256-GCM` 认证加密。
- **按房间分片 Durable Objects 与 WebSocket Hibernation**：Cloudflare Worker 按 `?r=<32-hex>` 路由至独立 `ChatRoom` Durable Object 分片实例，消除单实例瓶颈；启用 Cloudflare WebSocket Hibernation API（`acceptWebSocket` / `serializeAttachment` / `webSocketMessage` / `webSocketClose` / `webSocketError`）与自动心跳（auto-ping），减少空闲连接的运行时长费用。
- **自动化 CI** [GitHub Actions](.github/workflows/ci.yml) 在 PR 和 `main` push 时运行契约检查、ESLint、Vitest、Vite 构建及独立服务端检查。
- **无聊天历史** 服务端不保存聊天内容。新成员无法查看过去的消息。Durable Object 存储中继身份密钥和轮换状态。
- **多房间与 1 对 1 私聊**：单会话可同时加入多个加密房间并显示未读角标；点击成员列表中的成员可切换加密 1 对 1 私聊，点击成员盾牌图标可打开 Safety Number 核验弹窗且不误触私聊。
- **端到端加密文件传输**：支持单文件与多文件归档上传，使用 `fflate` 异步 Web Worker 压缩并按 **96 KB 分卷**切分（确保加密帧严格低于 **512 KB** WebSocket 帧上限），下载端解压并执行 **SHA-256** 校验，内置 **50 MB** 单次传输大小限制与发送背压控制。
- **自适应图片粘贴**：支持直接粘贴图片（8 MB 输入限制），按中继帧预算（180 KB Data URL 目标）自适应缩放编码（WebP / JPEG），端到端加密发送并支持灯箱预览。
- **[邀请与消息保留](#邀请与消息保留)** 支持本地生成二维码、限时和单次兑换、邀请撤销、阅后清除及紧急退出。
- **一键随机安全房间与密码显隐切换**：登录页与加入房间弹窗支持密码显隐按钮；点击「随机生成安全房间」会自动生成 `room-xxxxxx` 房间名与 16 位强密码并自动切换为明文可见以便复制。
- **实时连接状态与清空聊天与缓存**：房间顶栏实时展示连接状态（已连接 / 连接中 / 重连中 / 已断开），菜单提供一键「清空聊天与缓存」，立即清除当前房间内存消息与本地文件传输缓存。
- **严格 CSP 与安全响应头**：Cloudflare Worker 统一注入严格 `Content-Security-Policy`（`script-src` 禁止 `'unsafe-inline'` 与 `blob:`，`worker-src 'self' blob:` 支持 `fflate` 异步压缩和同源媒体加密 Worker）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Permissions-Policy`、`Strict-Transport-Security`，并强制校验 WebSocket `Origin` 及 `DOMPurify` HTML 净化。

## 安全架构（v2.1.0）

NodeCrypt 将端到端内容加密与客户端到中继的信令加密分开。两层混合密钥协商都使用 `@noble/*`。

### 1. 端到端加密层（Peer-to-Peer PQ-E2EE，`client/js/crypto.pq.js`）

此层保护聊天内容、参会者间的通话信令与媒体密钥分发。音视频帧由浏览器单独加密，详见[房间通话](#房间通话)。

- **混合密钥协商**：每对在线成员基于中继分配的 `clientId` 确定 Initiator / Responder 角色，执行临时 `X25519`（RFC 7748）+ `ML-KEM-768`（FIPS 203）混合密钥协商，同时抵御经典攻击与「先截获、后量子解密（HNDL）」威胁。
- **房间密码 KDF**：房间密码经 `PBKDF2-SHA256`（210,000 次迭代，结合房间哈希加盐）派生房间隔离密钥材料；服务器永不接触房间密码，密码不一致的成员在密码学上完全隔离。
- **转录绑定密钥调度**：`HKDF-SHA256` 将 `(X25519 共享密钥 || ML-KEM-768 共享密钥 || PBKDF2 房间密钥)` 与长度前缀编码的完整握手转录（房间哈希、双方 ID、双方临时公钥与 KEM 密文）绑定，派生独立的双向密钥（`nc-v2-i2r` / `nc-v2-r2i`）与 **128-bit Safety Number**（`8 × 4` 位大写十六进制）。
- **认证加密与防重放**：所有聊天文本、私聊、图片与文件分卷均使用 `AES-256-GCM` AEAD（NIST SP 800-38D）加密，结合随机前缀 + 64 位单调递增序列号构建 96-bit IV、绑定发送方/接收方/序列号 AAD，并按方向校验严格递增防重放计数器。

### 2. 中继信令层（PQ v3 Relay Signaling，`shared/relay-crypto.js`）

由 `worker/index.js`、`server/server.js` 与 `client/js/NodeCrypt.js` 共同复用：

- 在生产环境 `TLS 1.3`（WSS）之上，由中继服务器提供 `ML-DSA-65`（FIPS 204）后量子身份签名 + 客户端-服务器 `X25519 + ML-KEM-768`（FIPS 203）混合密钥协商 + `HKDF-SHA256` 密钥派生 + `AES-256-GCM` 认证加密信令通道。
- Cloudflare Worker 按 `?r=<32-hex>` 路由至独立的 `ChatRoom` Durable Object 分片，并通过 WebSocket Hibernation（`acceptWebSocket` / `serializeAttachment` / `webSocketMessage` / `webSocketClose` / `webSocketError`）与 auto-ping 降低长连接开销。
- 中继按房间哈希和匿名成员 ID 转发端到端密文，处理房主、会议类型、准入、共享者和短期授权等控制信息。它不需要明文用户名、房间密码或媒体密钥。

### 加密握手与消息流程

```mermaid
sequenceDiagram
    participant A as 客户端 A (Initiator)
    participant S as 中继服务器 (?r=<32-hex> 分片)
    participant B as 客户端 B (Responder)

    Note over A,B: PQ v3 信令层: TLS 1.3 + ML-DSA-65 / X25519 + ML-KEM-768 / HKDF-SHA256 / AES-256-GCM
    A->>S: WSS 连接 (?r=<32-hex>) + 混合握手 (验证 ML-DSA-65 签名)
    S-->>A: 分配 clientId + 建立 AES-256-GCM 信令通道
    B->>S: WSS 连接 (?r=<32-hex>) + 混合握手 (验证 ML-DSA-65 签名)
    S-->>B: 分配 clientId + 建立 AES-256-GCM 信令通道

    A->>S: 加入房间 (房间哈希和建房设置)
    B->>S: 加入房间 (房间哈希)
    S-->>A: 加密成员 ID 列表 (含 selfId)
    S-->>B: 加密成员 ID 列表 (含 selfId)
    Note over A,B: 中继同步唯一会议状态，后加入者沿用首个房主的设置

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

**7～10 人开会**时，房主可在「新建房间设置」中选择「纯语音会议」和 SFU。没有托管服务时可使用 P2P，所有成员都需同意向其他参会者公开自己的公网 IP。只关闭摄像头不会提高视频会议的人数上限。

| 连接方式 | 纯语音 | 语音与视频 | 数据路径与适用场景 |
| --- | ---: | ---: | --- |
| P2P 直连 | 12 人 | 4 人 | 浏览器之间逐对发送。无需 Realtime 凭据，使用 [Cloudflare 免费 STUN](https://developers.cloudflare.com/realtime/turn/faq/) 寻址。房友可能看到彼此的公网 IP，受限网络可能无法连通。 |
| TURN 中继 | 12 人 | 4 人 | 浏览器仍逐对发送，强制经过中继。房友看到中继地址，中继可见 IP 和连接时间。适合需要隐藏 IP 或无法直连的小组。 |
| SFU 转发 | 16 人 | 16 人 | 每条音视频轨道只上传一份，由 Cloudflare 分发给订阅者。房友无需交换真实 IP，服务可见连接及轨道元数据。适合多人会议。 |

人数含发起人，仅限制本次通话。10 人时，P2P 和 TURN 中的每个浏览器都要发送 9 份音频，SFU 中每个浏览器只需上传 1 份。实际体验取决于设备、上行带宽和网络环境。

### 发起与加入

1. **建房**　第一个进入空房间的会议客户端成为房主。房主设置房间类型、连接方式、默认静音、审批、共享权限、双人共享和消息保留。加入已有房间时沿用房主设置。修改设置需在会议开始前保存。
2. **开会**　房主和已准入成员都能发起或加入同一场会议。仅聊天房间不能开会。公开托管站点无需额外通话码。在受限部署上，托管会议须先由房主使用站点独立访问码授权一次。房间密码仅在浏览器中用于加密，不能用它换取站点额度。
3. **入会**　完成加密握手后，房主客户端自动准入成员或由房主逐个审批。加入聊天不打开麦克风和摄像头。进入会议前可测试设备、仅收听或静音。每次直连都需本人明确同意向其他参会者公开 IP。
4. **管理**　房主可锁定会议、请求静音、移除成员、转让主持权或结束全员会议。静音请求由本人决定。锁定、拒绝准入或移出会议都不影响文字聊天。
5. **离房**　房主主动离房时可由已准入成员接任。意外断线后，原页面可在 20 秒内用内存中的一次性凭证恢复主持权。刷新或关闭页面会丢失凭证。超过宽限期，服务端在后续同步时处理移交。空房销毁后须重新设置。

**自动选择**按发起时已完成加密握手的人数（含本人）选择服务。托管服务齐全时，纯语音从 5 人起、视频从 3 人起优先用 SFU，小型会议用 TURN。只启用一项时使用该项。没有托管服务时可选免费直连。会议中途不自动更换传输方式。若计划稍后有更多人加入，请房主在建房时直接选 SFU。

### 邀请与消息保留

- 从房间菜单或会议栏打开邀请。房主可邀请成员聊天或进入与房间类型匹配的会前准备页，设置默认静音、有效期（10 分钟或 1 小时）、单次兑换及是否加密包含密码。其他人只能分享房间名。二维码在浏览器内生成。
- 房主每次生成新邀请都会替换上一份。打开链接后先确认昵称，提交时才兑换。链接未包含密码时，需另行取得房间密码。单次限制针对兑换，成功兑换后即使没有完成入会也无法再次使用。撤销、替换、到期或房间清空均不能收回已获知的密码，也不会禁止手动入房。邀请不赋予主持权或豁免审批。
- `#invite=` 片段包含解密所需的秘密。限时邀请另需中继在兑换时返回的密钥材料。请把完整链接、二维码和剪贴板内容当作敏感凭证。客户端仍兼容旧版 `#r=…&p=…` 链接。
- 房主可选不自动清除、阅后 10 秒或 1 分钟、发送后 5 或 30 分钟，或离开会议时清除。倒计时依据各设备的可见状态及本地时间，无已读回执。阅读模式下，后台标签和仍在传输的文件不会启动阅读计时。浏览器冻结可能推迟清理。过期会移除本页消息、相应附件缓存与预览，无法删除已下载、已复制或被其他设备保存的内容。

### 会议中的常用操作

- **视图与聊天**　使用宫格、主讲或演示布局，固定画面、缩放或全屏。聊天侧栏支持消息、图片、文件和私聊。会议工具可在浏览器支持时打开系统画中画，其他环境可收起会议。可单独调整其他参与者的本地播放音量。
- **屏幕共享**　默认仅一人展示，房主可允许两人同时共享并切换查看。每次开始或切换共享都需确认。可选文字、幻灯片、动态画面预设，独立保留摄像头。共享声音需主动勾选且由浏览器和共享源支持。可在本机发送前遮住敏感区域，遮罩失效时停止发送受影响画面。标注和激光笔只用来协作，不能用于保密。应用在共享期间抑制自身聊天通知，其他应用通知仍需自行处理。
- **互动**　可以举手、发送表情、同步白板，以及在共享画面上使用激光笔、画笔、箭头和椭圆。白板不回放早先笔迹。会议中有 3～16 人且房主在场时，房主可创建 2～6 个选项的匿名投票。全员投票或弃权后公布合计。成员或主持人变化、超时 3 分钟会取消投票。成对加密掩码保护选择，但串通或全票一致时仍可能推断个人选择。
- **设备与画质**　可在浏览器支持时切换输入、输出设备和摄像头。网络详情显示连接质量、延迟、抖动、丢包、码率以及可用的画面尺寸与帧率。支持自动、低、标准或高画质，带宽紧张时优先语音。挂断、离线、切房、离开页面或信令中断会停止采集。
- **本机音频**　可选本地 RNNoise 降噪。静音讲话提醒默认关闭，明确开启后静音时麦克风仍会在本机检测声音，发送音轨保持关闭。关闭提醒会撤销检测。没有输入或设备断开时请检查设备面板。
- **本机视频与字幕**　背景虚化有两档，可选本机 JPG、PNG 或 WebP 图片（不超过 6 MB）和自动取景。处理按需从本站加载 MediaPipe 模型及约 11 MB 的 WASM，原始背景图片不上传，合成画面会发给参会者。人物分割可能有误，请检查预览。处理失败时停发视频。字幕仅在浏览器支持 `SpeechRecognition.processLocally` 并备有对应语言包时识别本机语音，临时文本加密发送至会议，无云端回退。
- **隐私与快捷键**　`Alt+P` 打开隐私中心查看 IP、媒体和采集状态。默认 `Alt+A` 静音，`Alt+V` 切换摄像头，`Alt+S` 打开共享，`Alt+H` 举手，`Alt+C` 打开聊天。可在隐私中心调整，普通快捷键在输入框与弹窗中停用。`Alt+Shift+X` 紧急退出本页所有房间，停止采集、断开连接并清理本页消息和草稿。浏览器和系统可能占用某些快捷键。
- **安装**　支持安装的浏览器可通过菜单将站点添加到桌面或主屏幕。PWA 使用应用清单，不引入离线内容缓存，通信仍需联网。

### 加密、隐私与兼容性

所有模式均通过聊天的 X25519 + ML-KEM-768 混合握手建立认证通道，为每条发送轨道分发独立的随机 256 位密钥。浏览器在 WebRTC 传输加密之外使用 AES-256-GCM 逐帧加密，认证轨道上下文和必要的明文编解码头，检查帧计数以拒绝重放。SFU 成员变化时发布者轮换发送密钥。敏感会议请使用强房间密码并通过独立渠道核对 Safety Number。

NodeCrypt 不录制通话，不持久化媒体、通话密钥、字幕、白板、标注、投票或用户输入的管理密码。用户主动下载的文件和复制的文本可能保留在设备上。本地偏好（包括快捷键）可写入浏览器存储。服务凭据由站长配置。休眠期间，Durable Object 的 WebSocket 附件保留中继会话、房主恢复凭证摘要和限时邀请的服务器端密钥材料等必要信息，不保存完整邀请或房间密码。操作系统换页、浏览器诊断和参与者自行录制超出网页控制范围。

请使用 HTTPS（本机 localhost 除外）和新版 Chrome、Edge、Firefox 或 Safari。通话需要 [WebRTC 编码帧变换](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpScriptTransform)及相应编解码器（音频 Opus、视频 VP8）。缺少必要能力时仍可聊天，通话不会降级加密。共享屏幕还需浏览器支持 `getDisplayMedia`。

### 可选的 Cloudflare Realtime 配置

不配置托管服务也能在 Worker、Docker 或独立 Node.js 中继上使用直连。仓库通过 Worker 提供 TURN 和 SFU。请只配置需要的服务，凭据放在 [Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)。

| 配置 | 来源与用途 |
| --- | --- |
| `CALL_HOST_ACCESS` | 默认受限。设为 `public` 时，任何房主都可使用本站托管额度，已准入成员可按房间策略发起会议。陌生人也可能建房消耗额度。公开模式不要求配置站点访问码。 |
| `CALL_ACCESS_CODE` | 受限模式下由站长私下提供给可信房主。使用密码管理器生成 32～128 位随机字符，仅使用英文字母、数字、下划线或连字符。 |
| `TURN_KEY_ID`、`TURN_KEY_API_TOKEN` | [创建 TURN 密钥](https://developers.cloudflare.com/realtime/turn/generate-credentials/)返回的 `uid` 和 `secret`。 |
| `SFU_APP_ID`、`SFU_APP_SECRET` | [创建 SFU 应用](https://developers.cloudflare.com/realtime/sfu/get-started/connection-patterns/)得到的 App ID 和 App Secret。 |

[本站](https://privacy.curvlabs.xyz/)采用公开托管策略。自行部署的默认行为仍为受限。两种策略都要求成员经过准入并获得限定个人、会议和连接方式的短期凭证。每位成员的托管通话最长 55 分钟。退出或移出会议会撤销本站授权，服务商已签发的 TURN 凭证可能在到期前继续有效。长效凭据不得写进客户端、邀请或 Git。检查 `/api/calls` 的 `relay` 和 `sfu` 后，还要用两台设备实际验证连通性。

### 费用与用量

P2P 不占用 Realtime 媒体出站额度。按 [Cloudflare Realtime 定价](https://developers.cloudflare.com/realtime/sfu/platform/pricing/)，TURN 与 SFU 按账户共享每月首 1,000 GB 出站流量，超出部分每 GB 0.05 美元。Workers 和 Durable Objects 分开计量。

**站长面板** 位于主站 [`/stats`](https://privacy.curvlabs.xyz/stats)，聊天和参会界面没有入口。只在自己的受信任站点输入独立站长管理密码，可查看本期流量、每日趋势、预计费用和可用会议时长。人数、码率与订阅画面数都会影响时长估算。可手动或每 60 秒刷新，浏览器提醒需授权并保持页面打开。面板使用内存中的管理密码，退出后清除。

启用监测需配置下表前三项，管理密码和 Analytics Token 使用 Worker Secrets。Docker 和纯静态部署用 `npm run build:docker` 构建，不包含面板。

| 配置 | 设置方法 |
| --- | --- |
| `CALL_ACCOUNT_ID` | Realtime 资源所在的 Cloudflare 账户 ID。 |
| `CALL_ANALYTICS_TOKEN` | 仅限目标账户的 [Analytics API Token](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/)，授予 `Account → Account Analytics → Read`。 |
| `CALL_USAGE_CODE` | 站长管理密码。与 `CALL_ACCESS_CODE` 使用相同字符规则，但值必须独立，不能与房间密码或服务凭据共用。 |
| `CALL_CYCLE_DAY` | UTC 账期首日，1～31，默认 1。短月取月末。 |
| `CALL_STOP_GB` | 总保护线上限，0～1,000 GB，默认 950。面板不能调高到超过此值。0 暂停托管。 |
| `CALL_VIDEO_STOP_GB` | 可提前限制托管视频的新连接，默认跟随总线，实际值取两者较低值。 |
| `CALL_DEFAULT_QUALITY` | 默认画质，支持 `auto`、`low`、`standard`、`high`。 |
| `CALL_STATS_HOST` | 旧部署兼容项，旧域名返回 HTTP 410。新部署无需配置。 |

**额度保护**　本站视频和总保护线初始均为 950 GB。站长可在面板选择严格 800 GB、均衡 900 GB、充分 950 GB，或设置不高于部署上限的整数。服务器只持久化这一个站级限额数值，不记录个人用量。设置更低的视频线可预留语音额度。

启用监测后，每次签发 TURN 凭据或创建 SFU 会话前均须通过用量检查。查询失败时拒绝新签发。达到总保护线时，本站停止提供托管通话，活动房间约每分钟检查一次并在确认达到上限后结束托管会议。重新直连需再次明确同意 IP 提示。已签发的凭据、在途流量和其他站点仍可能消耗额度。完全不配置监测时没有自动额度保护。

[GraphQL](https://developers.cloudflare.com/realtime/turn/analytics/) 数据可能[采样](https://developers.cloudflare.com/analytics/graphql-api/sampling/)、延迟或包含重叠路径。单个 Worker 实例可缓存最多 30 秒，结算以账单为准。最近五个分钟区间按语音、摄像头和屏幕拆分的匿名接收采样只保留在内存，可能因实例回收丢失，不参与计费。保护线不能保证零费用。如要避免 Realtime 超额费用，请仅使用直连。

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
npm run build:docker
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

可用 `npm run verify:e2e -- --voice --calls` 合并运行语音和视频检查。详见[浏览器验证指南](.agents/skills/verify-nodecrypt/SKILL.md)，包括本地证据目录、线上 CSP 检查与 SFU 本地验证。

仓库内置 GitHub Actions 工作流 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)（基于 `.nvmrc` 的 Node 22），在 `main` 分支的 `pull_request` 与 `push` 时自动执行 `npm run verify:contract`、`npm run lint`、`shared/` 与单元测试 lint、`npm test`、`npm run build` 及 `server/server.js` 语法检查。

可选的本地音视频测试可在构建后运行 `node tests/unit/local-effects-browser.js`，使用与 `tests/unit/call-sfu-browser.js` 相同的测试依赖和合成媒体。请勿在证据中保留真实媒体、邀请或凭据。

## 安全建议

- **使用强房间密码**：建议直接使用「随机生成安全房间」或足够复杂的房间密码，并通过可信渠道共享。
- **核对 128-bit Safety Number**：对高敏感对话，点击成员列表中的盾牌图标并通过其他独立通道核对双方 8 组 Safety Number，防范主动中间人攻击。
- **使用现代浏览器与 HTTPS**：确保原生 Web Cryptography API 与严格传输安全策略生效。

## 致谢、协议与免责声明

- 本仓库维护于 [`Banezzz/NodeCrypt`](https://github.com/Banezzz/NodeCrypt)，最初 Fork 自 [`@shuaiplus/NodeCrypt`](https://github.com/shuaiplus/NodeCrypt)。
- 开源协议：**ISC License**。
- 免责声明：本项目仅供学习、隐私通信与安全技术研究使用，请严格遵守所在国家与地区的法律法规。
