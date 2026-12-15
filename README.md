# VeilRoom 3.0.5

[English](README_EN.md) · [打开 VeilRoom](https://privacy.curvlabs.xyz/) · [作者 Banezzz](https://github.com/Banezzz)

VeilRoom 是可自托管的端到端加密聊天室和会议应用。打开浏览器就能用昵称加入房间，收发消息、图片和文件，或发起语音、视频和屏幕共享。无需注册，服务器不保存聊天记录，新成员只能看到加入后的内容。聊天和会议共用混合后量子密钥协商（X25519 + ML-KEM-768），浏览器用 AES-256-GCM 加密消息和音视频帧。

[核验版本](#verify-build) · [房间通话](#房间通话) · [限时邀请](#邀请与消息保留) · [隐私与兼容性](#加密隐私与兼容性) · [部署](#部署方式) · [多节点自建](docs/private-media.md) · [升级](#已有部署升级) · [用量管理](#费用与用量) · [开发与验证](#本地开发与验证)

## 第一次使用

1. 打开[在线站点](https://privacy.curvlabs.xyz/)。顶栏可直接切换中英文和明暗主题，无需注册。按住 Shift 点主题按钮可恢复跟随系统。
2. 点击「创建房间」即可开始聊天、发送文件或发起通话。入房不会自动申请麦克风或摄像头权限。在同一通话内可开关摄像头。房主可以在「高级设置」限制通话、摄像头和共享，指定连接策略、准入规则及消息期限。
3. 昵称、房间名和密码留空时，创建页会自动补全。点「随机生成」可预览随机房间名和强密码，分享屏幕前请隐藏密码。只有使用相同房间名和密码才能互相解密。手动填写已有房间名不会保留独占权。
4. 从房间菜单生成限时邀请，通过可信渠道发送。其他人可直接打开链接，或在「加入房间」粘贴本站邀请，确认后才会兑换。也可手填房间名和密码。若邀请未包含密码，请向房主索取。入房不会自动采集音视频。
5. 通过独立渠道核对成员盾牌中的八组安全码。展开「二维码与身份核对」让对方扫码，或输入对方给出的码。只有完全匹配才会在当前连接标记，连接重建后请重新核对。切勿把自己的安全码原样填回当作验证。

**自行部署**时，默认可用加密聊天和 P2P 直连。需要隐藏参会者之间的 IP 或支持 5～16 人视频时，请先阅读[连接方式对照表](#房间通话)和[托管配置](#可选的-cloudflare-realtime-配置)。在线站点与自建实例各自管理房间和额度。

## 聊天功能

- **回复与回应**　用消息旁的更多按钮回复、添加表情或在本机临时置顶。回复只引用原消息标识，收件方没有原文时无法显示引用内容。私聊互动仅在原会话双方间传递。
- **搜索与附件**　在输入栏上方搜索本房间仍保留的消息，按图片、文件和链接筛选，或跳至未读位置。会议侧栏与房间共用未读状态，只有当前窗口中实际可见的消息才算已读。搜索在本机完成。切换房间或私聊对象会丢弃未发送的草稿。
- **重试发送**　发送失败时，发送端可在当前页面重试，原接收者必须仍在线。从打开文件选择器起，群聊文件只允许发送给当时已建立加密连接的成员。读取、压缩、分卷或重试时若成员或对端安全码变化，后续发送会停止，请核对收件人后重新选择文件。已发出的分卷无法撤回。消息过期或会话清理后，关联引用、置顶和重试入口一并失效。
- **多房间与 1 对 1 私聊**：单会话可同时加入多个加密房间并显示未读角标；点击成员列表中的成员可切换加密 1 对 1 私聊，点击成员盾牌图标可打开 Safety Number 核验弹窗且不误触私聊。
- **端到端加密文件传输**：支持单文件与多文件归档上传，使用 `fflate` 异步 Web Worker 压缩并按 **96 KB 分卷**切分（确保加密帧严格低于 **512 KB** WebSocket 帧上限），下载端解压并执行 **SHA-256** 校验，内置 **50 MB** 单次传输大小限制与发送背压控制。
- **自适应图片粘贴**：支持直接粘贴图片（8 MB 输入限制），按中继帧预算（180 KB Data URL 目标）自适应缩放编码（WebP / JPEG），端到端加密发送并支持灯箱预览。
- **[邀请与消息保留](#邀请与消息保留)** 支持本地生成二维码、限时和单次兑换、邀请撤销、阅后清除及紧急退出。
- **一键随机安全房间与密码显隐切换**：登录页与加入房间弹窗支持密码显隐按钮；点击「随机生成」会自动生成 `room-xxxxxx` 房间名与 16 位强密码并自动切换为明文可见以便复制。
- **实时连接状态与清空聊天与缓存**：房间顶栏实时展示连接状态（已连接 / 连接中 / 重连中 / 已断开），菜单提供一键「清空聊天与缓存」，立即清除当前房间内存消息与本地文件传输缓存。
- **严格 CSP 与安全响应头**：Cloudflare Worker 统一注入严格 `Content-Security-Policy`（`script-src` 禁止 `'unsafe-inline'` 与 `blob:`，`worker-src 'self' blob:` 支持 `fflate` 异步压缩和同源媒体加密 Worker）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Permissions-Policy`、`Strict-Transport-Security`，并强制校验 WebSocket `Origin` 及 `DOMPurify` HTML 净化。

## 安全架构（v3.0.5）

VeilRoom 将端到端内容加密与客户端到中继的信令加密分开。两层混合密钥协商都使用 `@noble/*`。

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
- 中继按房间哈希和成员 ID 转发端到端密文，处理房主、会议类型、准入、共享者和短期授权等控制信息。它不需要明文用户名、房间密码或媒体密钥。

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
| 持续集成 | GitHub Actions（`.github/workflows/ci.yml`、`.github/workflows/main.yml`，Node 22 `.nvmrc`） |

## 房间通话

**5～10 人开会**建议保留自动选择。可用时优先使用 SFU。只想语音时关掉摄像头，想限制所有人的视频和共享时才需要房主设置通话权限。未配置托管服务时，P2P 需要每个人确认 IP 提示。

| 连接方式 | 纯语音 | 语音与视频 | 数据路径与适用场景 |
| --- | ---: | ---: | --- |
| P2P 直连 | 12 人 | 4 人 | 浏览器之间逐对发送。无需 Realtime 凭据，使用 [Cloudflare 免费 STUN](https://developers.cloudflare.com/realtime/turn/faq/) 寻址。房友可能看到彼此的公网 IP，受限网络可能无法连通。 |
| TURN 中继 | 12 人 | 4 人 | 浏览器仍逐对发送，强制经过中继。房友看到中继地址，中继可见 IP 和连接时间。适合需要隐藏 IP 或无法直连的小组。 |
| SFU 转发 | 16 人 | 16 人 | 向 SFU 发送加密轨道，自建版可同时发送两种摄像头分辨率。房友无需交换真实 IP，服务可见连接及轨道元数据。适合多人会议。 |

人数含发起人，仅限制本次通话。10 人时，P2P 和 TURN 中的每个浏览器都要发送 9 份音频，SFU 中每个浏览器只需上传 1 份。实际体验取决于设备、上行带宽和网络环境。

### 发起与加入

1. **建房**　第一个进入空房间的会议客户端成为房主。房主设置通话权限、连接方式、默认静音、审批、共享权限、双人共享和消息保留。加入已有房间时沿用房主设置。修改设置需在会议开始前保存。
2. **开会**　房主和已准入成员都能发起或加入同一场会议。仅聊天房间不能开会。公开托管站点无需额外通话码。在受限部署上，托管会议须先由房主使用站点独立访问码授权一次。房间密码仅在浏览器中用于加密，不能用它换取站点额度。
3. **入会**　完成加密握手后，房主客户端自动准入成员或由房主逐个审批。加入聊天不打开麦克风和摄像头。进入会议前可测试设备、仅收听或静音。每次直连都需本人明确同意向其他参会者公开 IP。
4. **管理**　房主可锁定会议、请求静音、移除成员、转让主持权或结束全员会议。静音请求由本人决定。锁定、拒绝准入或移出会议都不影响文字聊天。
5. **离房**　房主主动离房时可由已准入成员接任。意外断线后，原页面可在 20 秒内用内存中的一次性凭证恢复主持权。刷新或关闭页面会丢失凭证。超过宽限期，服务端在后续同步时处理移交。空房销毁后须重新设置。

**自动选择**优先 SFU，其次 TURN。没有可用托管服务时，直连仍须确认。支持测速的部署在入会前提供可关闭的「入会和会中测速」。它会并行向多个候选节点发少量 WebRTC 测试包，候选节点会看到连接 IP。纯聊天和直连不测速。全员共用一套后端选路方案。未启用级联时，一场会议固定在一条路径。成员增减时后端按实际人数重新评估，只有明显改善整体体验时才协调全员切换。房主无须预填人数。

### 连续通话与多地区会议

- 房主无需预估参会人数。后端结合入会实测、运行时质量和容量选择路径。开启测速后，会在通话期间定期或持续劣化时复测，可在入会前关闭。设置页和成员网络按钮显示往返延迟、抖动、收发丢包、清晰度与可能的瓶颈。
- 兼容的自建 SFU 为同一摄像头同时编码两个独立加密的 VP8 轨道，用不同的密钥和计数器。画廊、静态演示和弱网可订阅低层，发言人和置顶使用较清晰的画面。带宽紧张时优先语音和共享。画质由设备、可用带宽和订阅选择共同决定。
- 短时断网会暂停托管媒体，原页面最多等待 20 秒。仍在同一场会议并重新获准时尝试恢复原有轨道、静音与共享。直接通话需再次确认。完整刷新会丢失内存中的密码和身份凭据，重新进入房间后可确认恢复通话。绝不以昵称恢复权限。麦克风意外断开后，检测到可替换设备时尝试以静音状态接入。摄像头断开后需手动重新开启。
- 允许级联的自建部署可按地区分配 SFU。节点只按需转发加密 RTP，媒体密钥仍经参与者的加密信令交换。计划内调整先建立新连接，等待参与者确认后统一切换。彻底断线或无可用容量时仍可能短暂停顿或需重新入会。
- 在「核验版本」中也可比对自建媒体运行文件摘要。它依赖服务端如实报告，不能证明宿主机或运行内存安全。站长可在 `/stats` 查看级联流量、月末预测、验证状态及异常提示。浏览器通知须授权并保持面板打开。

### 邀请与消息保留

- 从房间菜单或会议栏打开邀请。房主可邀请成员聊天或进入与房间类型匹配的会前准备页，设置默认静音、有效期（10 分钟或 1 小时）、单次兑换及是否加密包含密码。其他人只能分享房间名。二维码在浏览器内生成。
- 房主每次生成新邀请都会替换上一份。打开链接后先确认昵称，提交时才兑换。邀请已加密附带密码时无需重输。受保护的房间只在邀请未附密码时才会在兑换后提示输入。旧版未附密码的链接可能显示可留空的密码栏。单次限制针对兑换，成功兑换后即使没有完成入会也无法再次使用。撤销、替换、到期或房间清空均不能收回已获知的密码，也不会禁止手动入房。邀请不赋予主持权或豁免审批。
- `#invite=` 片段包含解密所需的秘密。限时邀请另需中继在兑换时返回的密钥材料。请把完整链接、二维码和剪贴板内容当作敏感凭证。客户端仍兼容旧版 `#r=…&p=…` 链接。
- 房主可选不自动清除、阅后 10 秒或 1 分钟、发送后 5 或 30 分钟，或离开会议时清除。倒计时依据各设备的可见状态及本地时间，无已读回执。阅读模式下，后台标签和仍在传输的文件不会启动阅读计时。浏览器冻结可能推迟清理。过期会移除本页消息、相应附件缓存与预览，无法删除已下载、已复制或被其他设备保存的内容。

### 会议中的常用操作

- **预检与布局**　入会前可预览、检测麦克风、试听和测延迟。双人视频默认突出对方，拖动自己的小窗，或聚焦拖动手柄后用方向键移动。可切换平铺、发言人、演示和专注模式，收起会议后继续聊天。桌面聊天侧栏可拖动边界或用方向键调整宽度。手机支持滑动切换、双击调整画面和可用时切换镜头。
- **网络与共享回执**　画面会区分摄像头关闭、开启、等待首帧、解码停滞和重连。共享栏展示来源类型、可用的发送尺寸与帧率。「文档优先」让摄像头为演示留出带宽。画面确认是对端浏览器报告已呈现一帧，暂停确认是报告已移除播放源。两者都无法证明本人正在观看或未录制。未查看的共享、隐藏页面、旧客户端或不支持帧回调的浏览器可能不回执。共享标题不会作为反馈发送。
- **快捷工具**　更多菜单内可访问白板、字幕和省流量模式。音视频设置中的省流省电档将发送帧率限制在每秒 5 帧。隐私中心可查当前密钥协商、身份核对、版本核验、采集状态与浏览器授权。查看权限不会请求开启设备。
- **视图与聊天**　使用宫格、主讲或演示布局，固定画面、缩放或全屏。聊天侧栏支持消息、图片、文件和私聊。会议工具可在浏览器支持时打开系统画中画，其他环境可收起会议。可单独调整其他参与者的本地播放音量。
- **屏幕共享**　默认仅一人展示，房主可允许两人同时共享并切换查看。每次开始或切换共享都需确认。可选文字、幻灯片、动态画面预设，独立保留摄像头。共享声音需主动勾选且由浏览器和共享源支持。可在本机发送前遮住敏感区域，遮罩失效时停止发送受影响画面。遮罩固定在画面位置，滚动文档或移动窗口后需重新检查。标注和激光笔只用来协作，不能用于保密。应用在共享期间抑制自身聊天通知，其他应用通知仍需自行处理。
- **互动**　可以举手、发送表情、同步白板，以及在共享画面上使用激光笔、画笔、箭头和椭圆。白板不回放早先笔迹。会议中有 3～16 人且房主在场时，房主可创建 2～6 个选项的匿名投票。全员投票或弃权后公布合计。成员或主持人变化、超时 3 分钟会取消投票。成对加密掩码保护选择，但串通或全票一致时仍可能推断个人选择。
- **设备与画质**　可在浏览器支持时切换输入、输出设备和摄像头。网络详情显示连接质量、延迟、抖动、丢包、码率以及可用的画面尺寸与帧率。支持自动、低、标准或高画质，带宽紧张时优先语音。网络信号变红时，应用会降低发送画质和帧率，保留当前可见的摄像头画面。共享文档时优先选文字或幻灯片预设。丢包时切换内容可能延迟，可暂时关闭摄像头给共享留出带宽。停止共享后，旧共享轨道的网络报告不再影响当前画质。点击姓名旁的信号条可查看延迟和丢包。若双方只能看到自己的画面，请在挂断并保存所需信息后，双方刷新页面再入房，避免旧版继续停收视频。刷新会清空当前聊天记录。挂断、离线、切房、离开页面或信令中断会停止采集。
- **检测麦克风**　在入会预检或设备设置中点击检测，允许权限后说话、停顿、再说话，观察音量条是否随之变化。测试最长约 15 秒。只有开始时响了一下、随后持续无声时会提示重试。浏览器报告运行中但音频时钟停滞时，应用只尝试恢复当前音频处理一次，不会自行重新申请麦克风。同房间内其他人发起通话时，预检会保留静音和仅收听选择。直连仍需重新确认。检测仅在本机进行，不录音、不回放、不上传。音频暂停时会尝试恢复，持续无声或中断时自动停止。检查网站权限、所选麦克风和耳机后，点「重试检测」。若 Safari 无法启动可选的本地 AI 降噪，检测会停止，可点「关闭降噪并重试」切换到浏览器默认处理。旁边的「试听」单独播放扬声器测试音。
- **通话中断与静音**　切换摄像头或麦克风等待授权时，已接入的麦克风仍可立即静音，换麦后保留静音状态。浏览器暂停播放时，点通话页的恢复播放按钮。已开启的本地降噪只在浏览器中处理音频。模型加载失败时停止采集，由本人决定是否关闭降噪后重试。
- **本机音频**　可选本地 RNNoise 降噪。静音讲话提醒默认关闭，明确开启后静音时麦克风仍会在本机检测声音，发送音轨保持关闭。关闭提醒会撤销检测。没有输入或设备断开时请检查设备面板。
- **本机视频与字幕**　背景虚化有两档，可选本机 JPG、PNG 或 WebP 图片（不超过 6 MB）和自动取景。处理按需从本站加载 MediaPipe 模型及约 11 MB 的 WASM，原始背景图片不上传，合成画面会发给参会者。人物分割可能有误，请检查预览。处理失败时停发视频。字幕仅在浏览器支持 `SpeechRecognition.processLocally` 并备有对应语言包时识别本机语音，临时文本加密发送至会议，无云端回退。
- **隐私与快捷键**　`Alt+P` 打开隐私中心查看 IP、媒体和采集状态。默认 `Alt+A` 静音，`Alt+V` 切换摄像头，`Alt+S` 打开共享，`Alt+H` 举手，`Alt+C` 打开聊天。可在隐私中心调整，普通快捷键在输入框与弹窗中停用。`Alt+Shift+X` 紧急退出本页所有房间，停止采集、断开连接并清理本页消息和草稿。浏览器和系统可能占用某些快捷键。
- **安装**　支持安装的浏览器可通过菜单将站点添加到桌面或主屏幕。PWA 使用应用清单，不引入离线内容缓存，通信仍需联网。

### 加密、隐私与兼容性

所有模式均通过聊天的 X25519 + ML-KEM-768 混合握手建立认证通道，为每条发送轨道分发独立的随机 256 位密钥。浏览器在 WebRTC 传输加密之外使用 AES-256-GCM 逐帧加密，认证轨道上下文和必要的明文编解码头，检查帧计数以拒绝重放。SFU 成员变化时发布者轮换发送密钥。敏感会议请使用强房间密码并通过独立渠道核对 Safety Number。

VeilRoom 不录制通话，不持久化媒体、通话密钥、字幕、白板、标注、投票或用户输入的管理密码。用户主动下载的文件和复制的文本可能保留在设备上。浏览器存储可保留本地偏好、快捷键和中继签名公钥。服务凭据由站长配置。Durable Object 持久化中继身份密钥及轮换状态，另可保存站长设置的额度上限。休眠期间，Durable Object 的 WebSocket 附件保留中继会话、房主恢复凭证摘要和限时邀请的服务器端密钥材料等必要信息，不保存完整邀请或房间密码。操作系统换页、浏览器诊断和参与者自行录制超出网页控制范围。

请使用 HTTPS（本机 localhost 除外）和新版 Chrome、Edge、Firefox 或 Safari。通话需要 [WebRTC 编码帧变换](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpScriptTransform)及相应编解码器（音频 Opus、视频 VP8）。缺少必要能力时仍可聊天，通话不会降级加密。共享屏幕还需浏览器支持 `getDisplayMedia`。

### 中断与恢复
- 部署切换时，浏览器会在完整性校验下自动重试入口脚本或样式，最多 3 次。若仍未就绪，点“重新加载”，邀请片段会保留。不会自动刷新通话中的页面。
- Firefox 仅收听入会不会申请麦克风，也不会修改网络设置。部分网络下无采集权限时可能无法直连。主动打开麦克风或摄像头并授权后，应用会重新协商直连，已超时的连接重新建立并使用新密钥。要保持仅收听，请房主在可用时选择 TURN 或 SFU。
- 首次开麦、开启镜头或共享等待授权时，再次点击相应按钮可撤销。系统选择器可能仍需手动关闭。
- 修改邀请选项会清除当前生成结果，请重新生成。已发出的链接需单独撤销。手机放大后，视口外的消息不会提前触发已读或阅后销毁。
- 等待设备权限或网络恢复期间仍可关闭正在发送的镜头、静音或停止共享。停止后迟到的授权不会重新发布。暂停时更换共享来源会保留暂停，需手动恢复图像和共享声音。
- 如果直连持续收不到声音，请先核对对方是否静音。若重试无效，房主可在可用时选择 TURN 或 SFU 重新开会。应用不会擅自切换网络模式。
- 发送者离开、接收连接断开或连续 120 秒未收到新分卷时，未完成的附件会标记为不完整，释放已收分卷。请重新发送。系统消息也遵循 500 条历史上限，阅读旧消息时不会强制滚到底部。
- 并发额度查询以新快照为准。同一时间点保留用量较高的结果。缓存只在当前 Worker 实例有效，统计延迟仍可能导致实际使用量超过保护线。


手机开启视频后，可点摄像头旁的翻转按钮，也可在预览设置中切换镜头，具体取决于设备支持。旋转屏幕或弹出键盘时，通话工具栏和设备弹窗会跟随可视区域调整，仍可手动双指缩放。入会时若显示中继重试，请保持页面打开。两条路径都失败时可尝试蜂窝网络，并检查代理是否允许 WebRTC 和 TCP 3478。

### 自建和混合媒体服务

可使用一台或多台自建媒体服务器。每个入口可以使用本机的 SFU 或私网源站。房主仍然统一选择通话方式，部署者可以让 Worker 优先选择自建节点、在额度内回退到 Cloudflare，或完全关闭云端媒体签发。多条路径按会议双活。故障时同一会议的成员协同更换线路与密钥，直连仍须用户确认。

完整指南见[私网媒体部署、运维与回退](docs/private-media.md)。请勿把服务器清单、密钥、真实地址或部署位置放进仓库、截图或公开文档。入口 IP 对连接双方可见。需要隐藏地址的源站必须与入口分离。兼任入口的服务器会公开自己的 IP。

### 可选的 Cloudflare Realtime 配置

不配置托管服务也能在 Worker、Docker 或独立 Node.js 中继上使用直连。默认的 Cloudflare 托管方式由 Worker 提供 TURN 和 SFU。请只配置需要的服务，凭据放在 [Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)。

| 配置 | 来源与用途 |
| --- | --- |
| `CALL_HOST_ACCESS` | 默认受限。设为 `public` 时，任何房主都可使用本站托管额度，已准入成员可按房间策略发起会议。陌生人也可能建房消耗额度。公开模式不要求配置站点访问码。 |
| `CALL_ACCESS_CODE` | 受限模式下由站长私下提供给可信房主。使用密码管理器生成 32～128 位随机字符，仅使用英文字母、数字、下划线或连字符。 |
| `TURN_KEY_ID`、`TURN_KEY_API_TOKEN` | [创建 TURN 密钥](https://developers.cloudflare.com/realtime/turn/generate-credentials/)返回的 `uid` 和 `secret`。 |
| `SFU_APP_ID`、`SFU_APP_SECRET` | [创建 SFU 应用](https://developers.cloudflare.com/realtime/sfu/get-started/connection-patterns/)得到的 App ID 和 App Secret。 |

[本站](https://privacy.curvlabs.xyz/)采用公开托管策略。自行部署的默认行为仍为受限。两种策略都要求成员经过准入并获得限定个人、会议和连接方式的短期凭证。每张托管凭证有效 55 分钟，持续获准时会在到期前自动续签并轮换发送密钥。续签失败且到期后停止该成员的托管连接。退出或移出会议会撤销本站授权，服务商已签发的 TURN 凭证可能在到期前继续有效。长效凭据不得写进客户端、邀请或 Git。检查 `/api/calls` 的 `relay` 和 `sfu` 后，还要用两台设备实际验证连通性。

### 费用与用量

P2P 不占用 Realtime 媒体出站额度。按 [Cloudflare Realtime 定价](https://developers.cloudflare.com/realtime/sfu/platform/pricing/)，TURN 与 SFU 按账户共享每月首 1,000 GB 出站流量，超出部分每 GB 0.05 美元。Workers 和 Durable Objects 分开计量。

**保护站长入口**　在线站点在 Cloudflare Access 中将 `/stats` 及全部子路径交给同一个应用保护。请用获准的 GitHub 账号或白名单邮箱的一次性验证码登录，然后输入独立站长密码。退出面板清除本页凭据，Access 会话有独立有效期。会话失效时请刷新再登录。普通聊天室无需 Access 登录。

自托管时，Access 配置独立于仓库。创建 [Self-hosted 应用](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)，仅指定自己的主机和路径 `/stats`，配置 GitHub 组织与邮箱白名单两条 Allow 策略并分别限制登录方式。建议为该路径设置 HttpOnly 会话 Cookie。检查 `/stats`、`/stats/api/usage`、`/stats/api/policy` 和面板资源均被拦截，根路径及通话接口保持公开。不要让备用域名绕过保护。未配置 Access 时仍须验证站长密码。

**读懂剩余额度**　托管视频和共享使用视频保护线与总保护线中的较低值，语音会议使用总保护线。混合模式还执行云端上限。可用时长按对应场景计算，不能混用。P2P 不消耗该云端流量额度。

**站长面板** 位于各自部署域名下的 `/stats`，聊天和参会界面没有入口。请先核对域名，再输入该部署的独立站长管理密码。登录后可查看本期流量、每日趋势、预计费用和可用会议时长。人数、码率与订阅画面数都会影响时长估算。可手动或每 60 秒刷新，浏览器提醒需授权并保持页面打开。面板使用内存中的管理密码，退出后清除。 双活面板按自建 TURN、自建 SFU、本站云端 TURN 和 SFU 分开展示。网卡消耗和交付流量分别统计。路径切换记录只按小时、匿名路径和原因汇总。

**如何估算时长**　先选 P2P、TURN 或 SFU，输入 2～16 人、每场时长和场次。对照表覆盖纯语音、单人开镜、全员开镜、主讲人、单屏、双屏和全员开镜加共享。按实际情况调整语音、视频、共享码率与额外开销。以 10 人纯语音为例，全员互听有 90 路接收流。面板按接收端流量估算整场会议的小时数，分别显示距总保护线和距免费上限的余量。提前设置的视频线可能先限制视频。

启用监测需配置下表前三项，管理密码和 Analytics Token 使用 Worker Secrets。仅设置账期或保护线也会触发监测，缺少必需项时将无法新建云端连接。默认 Docker 和独立 Node.js 构建不含面板。自建媒体版使用专用 Compose 配置，包含独立的节点运维面板。

| 配置 | 设置方法 |
| --- | --- |
| `CALL_ACCOUNT_ID` | Realtime 资源所在的 Cloudflare 账户 ID。 |
| `CALL_ANALYTICS_TOKEN` | 仅限目标账户的 [Analytics API Token](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/)，授予 `Account → Account Analytics → Read`。 |
| `CALL_USAGE_CODE` | 站长管理密码。与 `CALL_ACCESS_CODE` 使用相同字符规则，但值必须独立，不能与房间密码或服务凭据共用。 |
| `CALL_CYCLE_DAY` | UTC 账期首日，1～31，默认 1。短月取月末。 |
| `CALL_STOP_GB` | 总保护线上限，0～1,000 GB，默认 950。面板不能调高到超过此值。0 暂停云端。 |
| `CALL_VIDEO_STOP_GB` | 可提前限制托管视频的新连接，默认跟随总线，实际值取两者较低值。 |
| `CALL_DEFAULT_QUALITY` | 默认画质，支持 `auto`、`low`、`standard`、`high`。 |
| `CALL_STATS_HOST` | 旧部署兼容项，旧域名返回 HTTP 410。新部署无需配置。 |

**额度保护**　Cloudflare 模式默认 950 GB，混合模式取部署上限、站长设置和 900 GB 中的最小值。可以单独降低视频上限。云端保护线不会关闭仍有容量的自建服务。

启用监测后，新建云端 TURN、SFU 和新增轨道均需通过用量检查。混合模式只有自建路径均不可用时才允许云端回退。云端已超限时优先尝试恢复到自建线路。无可用线路时停止托管通话，聊天继续，直连需重新同意 IP 提示。已签发的凭据和统计延迟仍可能影响账单。

[GraphQL](https://developers.cloudflare.com/realtime/turn/analytics/) 数据可能[采样](https://developers.cloudflare.com/analytics/graphql-api/sampling/)、延迟或包含重叠路径。单个 Worker 实例可缓存最多 30 秒，结算以账单为准。最近五个分钟区间按语音、摄像头和屏幕拆分的匿名接收采样只保留在内存，可能因实例回收丢失，不参与计费。保护线不能保证零费用。如要避免 Realtime 超额费用，请仅使用直连。

## 部署方式

### 方式一：Cloudflare Workers（推荐）

使用仓库 `.nvmrc` 指定的 Node.js 22 和 Cloudflare 账号。先拉取仓库并构建。

```bash
git clone https://github.com/Banezzz/VeilRoom.git
cd VeilRoom
npm ci
npm run build
```

首次部署前，检查 `wrangler.toml` 的 `name`。新站可以选用未占用的名称，例如 `veilroom`，避免覆盖同账号下已有的 Worker。已上线的实例请参照[升级说明](#已有部署升级)。执行安装在项目中的 Wrangler 检查登录状态，首次使用时可运行 `npx wrangler login`。

```bash
npx wrangler whoami
```

确认账号正确后再部署。

```bash
npm run deploy
```

> 说明：`wrangler.toml` 默认配置 `ASSETS` 静态资源与 `ChatRoom` Durable Object，并将 `workers_dev = false` 以配合自定义域名使用；如希望直接通过 `*.workers.dev` 访问，请在 `wrangler.toml` 中按需调整路由或启用 `workers_dev = true`。

也可以通过 **Cloudflare Workers Builds（GitHub 集成）** 自动部署：

1. Fork [Banezzz/VeilRoom](https://github.com/Banezzz/VeilRoom)，在 Cloudflare Workers 控制台连接自己的仓库。项目名与 `wrangler.toml` 的 `name` 保持一致。
2. 设置构建命令为 `npm run build`，部署命令为 `npm run deploy`。
3. 绑定自定义域名并开启 HTTPS（Cloudflare 默认提供 TLS 1.3）。

### 方式二：Docker 或自托管 Node.js（`server/server.js`）

**Docker 构建与运行（基于 `node:22-alpine` 构建与 `alpine:3.21` 极简运行时，内置 `shared/` 模块）：**

```bash
git clone https://github.com/Banezzz/VeilRoom.git
cd VeilRoom
docker build -t veilroom .
docker run -d --name veilroom -p 8080:80 veilroom
```

使用浏览器打开 [http://localhost:8080](http://localhost:8080)。以上镜像由本机从源码构建。也可在 GitHub Actions 手动运行 [Docker 构建验证](.github/workflows/docker-image.yml)，检查镜像中的页面和许可证。该工作流不会发布镜像。

**独立 Node.js 中继服务器（Node.js 22 ESM）**

在仓库根目录运行。

```bash
npm ci
npm run build:docker
cd server && npm ci && node server.js
```

`server/server.js` 使用 `"type": "module"`、`ws@^8` 与 `../shared/relay-crypto-core.js`，默认在 `127.0.0.1:8088` 监听 WebSocket 连接（与 Cloudflare Worker 完整保持 PQ v3 信令及 `clientId` / `selfId` 元数据一致）。请在前方配置 Nginx / Caddy 等反向代理：托管 `dist/` 静态文件并将 WebSocket 升级请求代理至 `127.0.0.1:8088`。

> 注意：非 `localhost` 环境下，浏览器 Web Cryptography API 必须在 **HTTPS / WSS** 安全上下文中运行，自托管部署请务必配置有效 TLS 证书。

### 方式三：多台自建服务器

按[自建指南](docs/private-media.md)先准备私网源站和独立入口，再选择 Worker 或独立 Docker 控制层。`/stats` 的节点面板沿用独立站长密码，只展示匿名编号和聚合指标。接入保护线按网卡估算，供应商硬限额需要另行设置。可在隔离环境运行 `bash scripts/verify-private-media.sh`，验证无需真实密钥。

### 已有部署升级

**VeilRoom** 已迁移到独立仓库，沿用原有 Git 提交历史和版本标签。旧仓库保留迁移前的 PR 和发布记录。在线站点继续使用 [privacy.curvlabs.xyz](https://privacy.curvlabs.xyz/)。仅当 `origin` 原来指向此项目的官方仓库时，才需更新下面的地址。自有 Fork 保持自己的 `origin`，如有指向本仓库的 `upstream`，则更新该远端。

```bash
git remote -v
```

确认要更新的是官方仓库的 HTTPS 地址后，运行以下命令。

```bash
git remote set-url origin https://github.com/Banezzz/VeilRoom.git
git fetch origin
```

- **原站点**　沿用已有 Worker 名称（仓库默认值为 `nodecrypt`）、`CHAT_ROOM` 绑定、迁移历史、域名和 Secrets。更名无需重建资源或清空浏览器存储。使用 Workers Builds 时，检查关联仓库和生产分支是否正确。
- **兼容性**　`client/js/NodeCrypt.js`、密码学协议中的旧标识和已有浏览器存储键保持不变，避免改变密钥派生、邀请解密或用户偏好。更新脚本中引用的仓库地址和[验证指南路径](.agents/skills/verify-veilroom/SKILL.md)。
- **验收**　构建并按原方式部署。Worker 的 `/api/health` 应返回 `{"ok":true}`。用两个独立浏览器窗口入房、互发消息并测试所选通话模式。启用监测时，确认本站 `/stats` 的账期和保护线。重新加载页面前先结束通话，页面中的消息和主持恢复凭证不会随刷新保留。

<a id="verify-build"></a>

## 核验线上版本

1. 在登录页底部点 **核验版本**。已入房的成员可打开 **隐私与安全 → 核验版本**，默认快捷键为 `Alt + P`。先检查仓库是否为 `Banezzz/VeilRoom`，点击 **查看该提交** 可以直接审阅对应源码。此时提交号仍是页面自己的声明。
2. 点 **与 GitHub 比对**。浏览器会向 GitHub 公开 API 查询该提交的构建摘要和当前主线，从本站重新下载约 13 MB 的前端文件。GitHub 能看到 IP、站点来源和公开的仓库与提交号。验证请求不带 Cookie、页面路径、邀请片段或房间数据。仅打开核验框不会查询 GitHub。
3. **前端文件一致** 表示此次取得的清单与 GitHub Actions 发布的 SHA-256 相符，并逐个核对了文件长度、SHA-256 和本页脚本与样式引用。当前主线是否相同会单独显示。可打开 **构建记录** 对照摘要。版本不同可能是已打开的旧页面或部署尚未完成。未找到记录、网络错误和限流都不能确认为一致。出现不一致时先暂停敏感分享，结束会议后再刷新复核。

**独立复核。** 被篡改的网页也可能伪造核验结果。重要会议可从另一台可信设备直接进入 GitHub，审阅代码后使用 Node 22 和干净检出，独立构建并比对公网文件。下面默认核对最新主线。复核旧版时，将 `git switch` 中的 `main` 替换为独立确认的完整提交号。只传站点源地址，切勿粘贴邀请链接。

```bash
git clone https://github.com/Banezzz/VeilRoom.git
cd VeilRoom
git switch --detach main
npm ci
npm run build
node scripts/verify-deployment.mjs https://privacy.curvlabs.xyz
```

核验包括聊天和会议页面、脚本、样式、媒体处理组件、模型及清单所列的其他静态文件。入口脚本和样式表还使用浏览器 SRI 校验。核验依赖可信的仓库、构建环境和 GitHub 记录。它无法证明之前已在内存中运行的所有代码、第三方脚本、对特定访客的差异响应、站长面板、服务器运行逻辑或日志留存行为。会前仍应通过独立渠道与对方核对身份验证码。

房间脚本内包含二维码、SFU 与音视频帧加密 Worker。降噪和虚化资源按内容分组在 `/bundles/<hash>/effects/`。部署请保留构建生成的 `_headers`。版本头只用于识别切换与有限重试，不能替代 GitHub 摘要和文件校验。若提示版本切换，稍后重试，持续不一致时暂停敏感分享并独立复核。

**自托管。** [主线工作流](.github/workflows/main.yml) 复用 [CI](.github/workflows/ci.yml)，通过后单独以 `statuses: write` 发布 `VeilRoom / browser SHA-256` 状态。公开仓库需启用 Actions 和相应权限。Workers Builds 的生产和预览构建变量 `VEILROOM_REPOSITORY` 应设为自己的 `owner/repo`，保持和 GitHub 一致。构建时使用 `WORKERS_CI_COMMIT_SHA`。不要改写构建产物或注入脚本。预览分支、无来源的构建和独立 Docker 镜像可能没有可核验的主线记录。

## 本地开发与验证

在 Node.js 22 环境中安装依赖。启动开发服务前先构建静态资源。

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

可用 `npm run verify:e2e -- --voice --calls` 合并运行语音和视频检查。详见[浏览器验证指南](.agents/skills/verify-veilroom/SKILL.md)，包括本地证据目录、线上 CSP 检查与 SFU 本地验证。

仓库内置 [GitHub Actions 工作流](.github/workflows/ci.yml)（基于 `.nvmrc` 的 Node 22），在 `main` 分支的 `pull_request` 与 `push` 时自动执行 `npm run verify:contract`、`npm run lint`、`shared/` 与单元测试 lint、`npm test`、`npm run build` 及独立 Node.js 中继的语法和隔离启动检查。

构建后可运行 `node scripts/verify-microphone.mjs` 验证麦克风检测。将 `PLAYWRIGHT_MODULE` 指向安装了 WebKit 和 Chromium 的 Playwright 目录，也可通过 `CHROME_BIN` 指定已安装的 Chrome。合成音频测试覆盖延迟授权、中断、静音、重试和释放设备。实体麦克风仍需在 iPhone Safari 上实测。

安装对应浏览器后，可用 `node scripts/verify-microphone.mjs firefox webkit chromium` 覆盖三种引擎。执行 `node scripts/verify-compatibility.mjs Firefox` 验证双端音频能量、视频解码帧和播放时间都在增长。Linux 无界面测试需要可用的音频输出时钟，可使用 PulseAudio 虚拟输出。运行 `node tests/unit/local-effects-browser.js webkit` 或将参数替换为 `firefox` 可单测降噪、静音与释放。

使用 `node scripts/verify-compatibility.mjs --mixed` 、`--upgrade` 和 `--camera-first` 验证 Firefox 双向互拨与仅收听转发言。`--late-upgrade` 仅用于未授权时直连会超时的网络。Firefox 在独立临时配置里使用浏览器内建模拟设备。

WebKit 手机仿真不能替代 iOS Safari 真机。真机验收时让另一端同时观察，先在预检中反复说话、停顿，再通话，切换前后摄像头，等待授权时静音，切后台再返回。确认对端收到动态图像，静音时听不到声音，恢复播放后音画继续，挂断后采集结束。

可选的本地音视频测试可在构建后运行 `node tests/unit/local-effects-browser.js`，使用与 `tests/unit/call-sfu-browser.js` 相同的测试依赖和合成媒体。请勿在证据中保留真实媒体、邀请或凭据。

## 安全建议

- **使用强房间密码**：建议直接使用「随机生成」或足够复杂的房间密码，并通过可信渠道共享。
- **核对 128-bit Safety Number**：对高敏感对话，点击成员列表中的盾牌图标并通过其他独立通道核对双方 8 组 Safety Number，防范主动中间人攻击。
- **使用现代浏览器与 HTTPS**：确保原生 Web Cryptography API 与严格传输安全策略生效。

## 项目与许可

VeilRoom 由 [Banezzz](https://github.com/Banezzz) 维护，源码见 [Banezzz/VeilRoom](https://github.com/Banezzz/VeilRoom)。本项目采用 [ISC 许可证](LICENSE)。分发时请保留原版权和许可声明。随附模型与音视频组件见[第三方声明](client/public/effects/NOTICE.txt)。
