# 多台自建媒体服务器部署指南

[English](private-media.en.md) · [主文档](../README.md)

本指南只提供通用拓扑与虚构参数。可以部署一个或多个媒体节点。每条路径可使用本机 SFU 或独立的私网 SFU。示例域名与文档专用 IP 不能用于实际服务。

## 选择部署方式

| MEDIA_PROVIDER | 控制服务 | 行为 |
|---|---|---|
| 未设置或 `cloudflare` | Worker | 沿用原有配置。没有 Realtime 凭据时仅提供直连。 |
| `direct` | Worker 或默认 Docker | 不签发托管通话凭据。 |
| `self-hosted` | Worker 或下文的独立 Node.js 网关 | 仅选择自建入口。 |
| `hybrid` | Worker | 优先自建，可在用量经过核验后使用 Cloudflare。 |

房主继续选择 P2P、TURN、SFU 或自动。部署策略决定 TURN/SFU 的提供者。同一时刻一个会议使用一套选路方案。单进程 Node.js 网关没有跨实例共享房间状态，请勿直接复制多份做随机负载均衡。默认 Docker 镜像不启用媒体池。

### 受限网络入会

当选中的自建 SFU 同时支持 TURN 时，浏览器首次发布或接收媒体若无法建立连接，会通过同一入口的 TURN TCP 重试一次。其他成员保留原有连接。重试保持媒体加密，不申请 Cloudflare Realtime 资源。Worker 在处理 `POST /api/calls/sfu/sessions/<sessionId>/ice` 时同时校验当前成员租约与会话所有权令牌，沿用每份租约最多签发三次 TURN 凭据的限制。需验证中继能够回连自身对外公布的 SFU 地址。若网络同时阻断 UDP 和 TCP 3478，仍可能无法入会。

隔离测试时先构建客户端，将 `PLAYWRIGHT_MODULE` 指向 Playwright 安装目录，`VEILROOM_TEST_POOL` 指向仓库外的私有测试配置。在 `VEILROOM_TEST_MODE=sfu` 和 `VEILROOM_TEST_TCP=1` 环境下运行 `node scripts/verify-compatibility.mjs iPhone`。该检查使用模拟设备和仅允许中继的来宾。Safari 聚焦缩放、软键盘、实体镜头及双向通话还需真机验证。

## 本机转发与浏览器测速

如果每台服务器的公网 IP 都允许参会者看到，可在每台主机上分别运行 TURN、UDP 入口和本机 SFU。浏览器只接入获选主机的媒体端口。Docker 内部网络把 UDP 送到该主机的 SFU，避免跨地区回送。这样部署的机器本身没有地址隐藏保证。需要隐藏主机地址时采用下文的分离部署。

按步骤 1 的方式在仓库外准备清单。以下为虚构示例。

```json
[
  {"control":"https://one.example.com","ingress":"192.0.2.10","overlay":"local-sfu","probe":true},
  {"control":"https://two.example.com","ingress":"192.0.2.11","overlay":"local-sfu","probe":true}
]
```

用同一工具生成角色配置，每台本机转发服务器只需对应的 edge 文件夹。主机使用 Linux、Docker Compose v2 和 nftables。跳过单独启动私网源站的步骤，各机执行下列命令，再按步骤 2 配置 HTTPS 控制代理、按步骤 3 关联控制层。不要公开 8091 或 Docker 私网。更换服务前先备份配置和计数卷，并排空目标路径。

```bash
cfg=/etc/veilroom/node.env
first=deploy/edge.yml
second=deploy/local-sfu.yml
docker compose --env-file "$cfg" -f "$first" -f "$second" config --quiet
docker compose --env-file "$cfg" -f "$first" -f "$second" up -d --build
```

**测速与隐私**　控制层池中至少有两个节点且全部设置 `probe: true` 才显示测速复选框。启用后入会前可自行取消。聊天、直连、未获准的浏览器以及未启用测速的部署不发测速数据包。新增节点时使用唯一 ID、密钥、控制域名和入口 IP。先在隔离环境确认所有服务支持探测，再更新私有池。

获准后每个席位可按限频策略申请测试通道。浏览器并行向各入口发 8 个短消息，不采集麦克风、摄像头、屏幕或聊天。候选主机能看到连接 IP，浏览器也能看到候选公网地址。测得的是无序、无重传 WebRTC 数据通道的往返时间、到达波动和未响应比例。测试不等同于持续负载下的 RTP 丢包率，TURN 的真实中继质量也可能不同。测试超时或被浏览器阻止时继续使用服务器侧评分。

房间综合各有效席位的成本均值和最差值，再按 65% 参会端、35% 服务端计算路径成本。只有服务器认可的健康节点可被选择。后端跟踪实际参会席位，不需要房主填写预计人数。成员加入或离开后，至少两个席位已测速、最近一次成员变动和报告均已过 10 秒、各席位已领取媒体资源且候选改善达到 15 分，才会协调全员切换。质量切换至少间隔 90 秒，最多使用前三次迁移机会，保留故障恢复空间。人数变化本身不会强制切换。切换会短暂中断媒体并重新协商密钥。关闭测速时仍遵循房间统一策略。只保留通话存续期内的席位分数，原始测速结果不进入统计历史。可按下文配置跨 SFU 级联。

## 网络隔离

```text
浏览器 ── HTTPS / WSS ── 房间控制服务 ── HTTPS 签名请求 ── 独立入口
浏览器 ── WebRTC ──────────────────────────────────── 独立入口
                                                        ├─ coturn
                                                        └─ UDP 转发 ── 加密私网 ── SFU
```

- 公网只发布 Web 应用和独立入口。不要让页面、DNS、TLS 证书、控制 API、备用域名或同机服务指向媒体源站。入口必须使用与源站分离的公网地址和网络边界。普通 HTTP 反向代理不能替代 WebRTC UDP 入口。
- 提前配置独立的加密私网或隧道。SFU 只绑定其专用 IPv4。仅允许对应入口通过私网访问源站 TCP 8091 和 UDP 51000–51127。禁止公网访问这些源站端口，源站不应能向参会者直接发包。模板不负责创建私网、防火墙或供应商侧流量限制。
- 入口需稳定的独立公网 IPv4。开放控制域名 HTTPS 443、TURN 3478 TCP/UDP、转发 UDP 51000–51126 和 TURN 分配 UDP 52000–52127。保持端口号一致，检查防火墙、回程和同一入口内的 TURN 地址回环。UDP 51127 仅用于内部探测。控制程序 TCP 8090 只映射至本机回环。
- 参会浏览器必然可以看到入口 IP，可能据此推测入口所在网络。入口能看到连接 IP 及时间。只有在独立入口、私网和防火墙正确配置的前提下，才能隔离实际源站。此功能不提供全球流量分析抵抗能力。主动选择 P2P 时仍需确认对端可见 IP。
- SFU 基于 werift，按现有协议转发加密 RTP，保留浏览器的逐轨密钥、成员变化轮换和错误密钥拒绝逻辑。媒体不转码、不录制。入口容器仅持久化聚合统计及运营策略，不保存聊天、媒体或会话清单。需另行确认宿主机交换空间、崩溃转储、反向代理和供应商日志策略。

## 1. 在可信管理设备上准备配置

要求 Node 22 和带 Compose v2 的 Linux Docker。以下命令从仓库根目录运行。只在仓库外、权限为 0700 的私有目录中创建 `inventory.json`。每个对象代表一套入口和源站。可以添加多个对象，本版上限为五个，入口地址、控制 URL 和密钥必须各自独立。保持原有顺序，不要在会议中途变更编号。

```json
[
  {
    "control": "https://control.example.com",
    "ingress": "192.0.2.10",
    "overlay": "10.0.0.10"
  }
]
```

`control` 是入口 HTTPS 根地址，不带尾部斜杠。`ingress` 必须是入口的公网 IPv4。`overlay` 是源站私网地址。不要把源站公网 IP 填入任何一个字段。

```bash
base=/secure/veilroom
node deploy/create-secrets.mjs "$base/new" "$base/inventory.json"
```

脚本拒绝覆盖目录，不回显密钥。以安全渠道分别传输每个角色的文件夹内容，目标均为**各自机器**的 `/etc/veilroom`。限制目录为所有者可读写执行。Compose 将单个密钥文件只读挂入非特权容器。不要把整套文件分发给任意节点。

| 私有输出 | 目标 |
|---|---|
| `n1/origin/` | 对应私网源站 |
| `n1/edge/` | 对应独立公网入口 |
| `control/` | 独立控制网关或 Worker 密钥管理端 |

使用新目录生成会创建全新密钥。加入新节点时只导入新增节点密钥及其记录，保留既有票据密钥和原有节点编号。请勿将配置提交 Git、放入前端包或粘贴到工单里。

## 2. 启动媒体节点

先在私网源站运行，再在独立入口运行。两台机器使用同一版本代码，不复制对方的密钥。

```bash
docker compose --env-file /etc/veilroom/node.env -f deploy/origin.yml up -d --build
```

```bash
docker compose --env-file /etc/veilroom/node.env -f deploy/edge.yml up -d --build
```

在入口配置 [Caddy 示例](../deploy/Caddyfile.example) 的控制域名段，使用有效的 HTTPS 证书，禁用请求体及敏感头日志。仅对外提供签名控制路径。每个节点独立设置 `CAPACITY_MBPS`、`MAX_SESSIONS`、`LIMIT_GB` 和 `TURN_BPS`。前三项仅初始化新数据卷，已有卷的策略在面板修改。`TURN_BPS` 按 coturn 的字节每秒配置。默认不提供 TURN TLS，受限网络需要另行规划。不要开放匿名 TURN。

## 3. 连接控制层

**Workers**：沿用 [原部署](../README.md#部署方式)。使用项目 Wrangler 的 `secret put` 从标准输入注入，避免将密钥写进命令行、配置和构建产物。先配置非生产环境。

```bash
d=/secure/veilroom/new/control
npx wrangler secret put MEDIA_NODES < "$d/pool"
npx wrangler secret put MEDIA_TICKET_KEY < "$d/tickets"
npx wrangler secret put CALL_USAGE_CODE < "$d/operator"
npx wrangler secret put CALL_ACCESS_CODE < "$d/calls"
```

已配置站长密码或通话授权时请沿用原值，不要覆盖。用部署变量选择 `MEDIA_PROVIDER=self-hosted` 或 `hybrid`。只有明确接受公开消耗风险时才启用 `CALL_HOST_ACCESS=public`。混合模式还需按主文档配置 Realtime、只读分析和额度保护。只配自建时无需云端媒体密钥。混合模式下若未获得可信用量，不会放行新的云端签发。

**独立 Docker 控制网关**：设置外部 HTTPS 站点并在反向代理上保护 `/stats` 和子路径。网关使用独立密码，自行部署不会继承任何 Access 策略。网关默认只绑定本机 8080，使用 [反代示例](../deploy/Caddyfile.example) 的站点段。设置唯一允许的页面源，不能带路径或尾部斜杠。

```bash
export PUBLIC_ORIGIN=https://room.example.com
docker compose --env-file /etc/veilroom/web.env -f deploy/standalone.yml up -d --build
```

服务器端通过 `control/pool` 读取节点。该文件是由编号、入口控制地址、入口 IPv4、独立签名密钥和 TURN/SFU 功能开关组成的 JSON 数组。公开发现接口仅返回可用能力。独立构建不冒用 GitHub 主线构建证明。

## 4. 调度、费用和故障处理

### 双活与自动切换

每条路径包含一个独立入口和一个 SFU。对第二条路径重复步骤 1–3，使用不同的公网 IPv4、控制域名和密钥，把新增记录以唯一编号加入同一个 `MEDIA_NODES`。保留原有票据密钥、编号和策略。先检查签名健康、TURN 回环、UDP 探测以及真实 ICE，再启用流量。使用单入口时仍有单点故障。

- 多条健康路径一起接收新会议。Worker 或独立网关在首次媒体请求时按控制及内网延迟、丢包、抖动、出口负载、CPU 负载和会话占用打分，权重为 30/20/15/15/10/10。分数除以运营权重。随机会议 ID 参与加权选路，低分更容易被选中。启用上文的测速后还会结合参会端评分。
- 路径测速结果最多参与 180 秒的选路，过期后不再参与质量迁移。没有有效结果时仍可按服务器指标安排新会。多节点桥接失败时，回退单点只计算实际参会席位，不计纯聊天成员。每个 SFU 席位预留两个媒体会话，TURN 每人一个。能承接整场的自建节点优先，按综合评分选择。
- 房内所有成员遵循同一选路方案。排空阻止新会议，已有会议维持原线路。停用、触发硬性策略或连续两次健康检查失败会尝试更换线路。在线会议中的客户端约每 8 秒触发检查。会议控制服务更新会议 ID 和席位凭据，作废旧权限，保留原有效期。浏览器重新协商媒体与密钥，尽量沿用采集、静音和共享。切换期间可能短暂停顿。页面休眠、网络中断或协商失败可能需要重新加入。同一会议最多迁移五次，无法恢复时结束托管通话，聊天保留。直连必须再次确认。
- `hybrid` 模式优先全部自建路径。没有适用路径才查询 Cloudflare 预算。缺失可信用量时不签发云端凭据，云端累计上限为站长阈值、部署上限与 900 GB 的最小值。纯自建模式不会使用云端。TURN 凭据在有效期内无法立即收回，统计延迟可能导致超额。

### 计量与隐私

`/stats` 需要独立站长认证。按业务路径查看自建和本站云端的 TURN、SFU 出站及当前会议数。P2P 仅计发起次数和已结束通话时长。云端账号总量用于保护线，本站用量按配置的应用和密钥过滤。节省额是把自建交付量加入当前账号后产生的额外超额费估算，不含主机成本。页面刷新不会补回历史未观察到的流量。

入口 Compose 的 meter 服务只在入口网络命名空间中使用 NET_ADMIN，依赖 Linux nftables。独立计数表不记录地址、包内容或匹配日志。通过 `deploy/meter.sh` 汇总对外 3478 的 TURN 和 51000–51126 的 SFU 出站字节，含协议开销。入口的服务网卡还统计隧道和内部传输，私有源站单独计量。请勿将各跳相加后当作业务流量。默认接口 eth0，如需调整请同步设置 edge、meter 或 origin 的 `MEDIA_INTERFACE`。计数器失效时显示缺失或部分覆盖。

按 UTC 自然月设置入口和独立源站的限额，0 表示不限。分离部署可单独排空源站，不影响 TURN。速率与会话数用于接入保护，服务商硬上限应另行设置。专用卷保存策略、月累计、24 个小时桶与最多 32 个日桶。可用率仅覆盖实际探测时段。Worker 只持久化聚合的每日直连统计和按小时汇总的切换原因，滚动保留约一个月。短期活跃标记只在运行时使用，超时或重启可能导致暂时少计。独立控制服务的活动统计随进程重启重置。

如果允许公开某台机器的 IP，可以在该机器上隔离部署入口和 SFU。使用独立网络命名空间或将转发器只绑定公网接口、探测只绑定回环、SFU 只绑定私网。设置 `MEDIA_COLOCATED=1` 时入口按媒体端口计量，必须有可用计数器。合设机器只显示一行，其公网地址对参会者可见。需要隐藏地址的源站应使用独立入口。

## 5. 隔离验收与回退

人数测试覆盖先验证 4 人已互通、再加入 2 人、关闭原路径、检查 6 人共同迁移并继续共享。迁移后的旧席位有 30 秒独立恢复窗口，仍受站长限流、云端保护线、席位有效期和会话数约束。

```bash
npm ci
npm test
bash scripts/verify-private-media.sh
```

脚本构建测试镜像后使用 Docker 内部网络，随机生成临时密钥，不映射公网端口。验证站长鉴权、双入口排空与切换、在通话中停用 TURN、切断 SFU 的 UDP 转发，并核对双端新 ICE 路径、音视频、共享与聚合计数、十人 SFU、限速后的 TURN 和 SFU、共享声音与画面、暂停及离会清理。需要 Docker 支持容器内 netem。使用独立环境，禁止采用真实会议、用户媒体或生产凭据。

上线前从外部网络验证 HTTPS、TURN 回环、UDP 回程、故障排空和额度保护。检查 ICE、SDP、网络响应、控制面板、错误页和日志没有源站标识。缺少独立入口或出现任何泄露都应停止上线。回退时先排空自建节点，确认会议结束，恢复先前控制层配置与版本，再停止专用媒体组件。保留计数卷以防额度被重置。

## 跨区级联与平滑迁移

无需预定人数。默认每场会议使用单个节点。若需让不同地区的成员接入附近的 SFU，使用多台独立自建服务器并为每对入口填写实测往返时间。以下是虚构的私有清单示例，编号按数组顺序生成。

```json
[
 {"control":"https://one.example.com","ingress":"192.0.2.10","overlay":"local-sfu","probe":true,"links":{"n2":130,"n3":190}},
 {"control":"https://two.example.com","ingress":"192.0.2.11","overlay":"local-sfu","probe":true,"links":{"n1":130,"n3":160}},
 {"control":"https://three.example.com","ingress":"192.0.2.12","overlay":"local-sfu","probe":true,"links":{"n1":190,"n2":160}}
]
```

先升级所有入口及源站，再将 `links` 加入原有 `MEDIA_NODES`。不要覆盖站长密码或已有节点密钥。只允许控制面配置的 HTTPS 入口之间互访，按需在出站网络策略中增加对应控制域名、端口及 DNS。若反代启用缓冲、响应缓存、请求体日志或短响应超时，先为 `POST /v1/control` 关闭这些选项。保留认证和大小限制。生产环境禁止设置 `MEDIA_LAB`。未测量的线路请不要填写猜测值。线路变化后重新测量并更新矩阵。移除 `links` 会关闭新的级联决策，变更前应排空存量级联。

选择级联至少需要三人、各有效席位近期的探测值、双向链路成本和足够的资源。控制器比较单点及多节点下的平均和最差预计延迟，并计入额外转发开销。预期收益不足 15 毫秒、测量不完整或容量不足时保留原方案。探测开启后可周期性重测，长期劣化时也会触发复测，受节流保护。探测结果只参与选路，不授予媒体权限。

节点间以一次性签名请求按会议、发布者、会话与轨道订阅加密 RTP。每个目的 SFU 复用同一条来源轨道，跨区链路用 HTTPS 流式转发，不在 Worker 中传送媒体。跨区字节单独展示，宿主机账单可能包含更多网络开销。长距离可靠传输会受拥塞影响，桥接失败时尝试退回健康单节点。云端服务不会和私有 SFU 混在同一拓扑。

支持预连接的自建 SFU 会在计划内调整时保留原连接，创建新一代客户端凭据、加密轨道和订阅，等全员确认后切换。准备失败、超时或成员变化时撤销临时席位。硬故障、旧客户端和 TURN 可能需要重新协商。80% 以上占用时提前扩容才能给临时双连接留出空间。席位在约第 46 分钟请求续签。主动离会、移除、过期或不满足策略的席位不能续签。

## 运维与隐私验证

运行文件改动后执行 `node scripts/check-media-release.mjs --write`，把生成的摘要与对应代码一同提交。CI 复算入口和源站共享的运行源码、依赖清单及锁文件摘要。启动时计算同一摘要，签名健康回包包含随机挑战绑定。公开核验端点仅返回期望摘要、数量和时间，可能缓存 30 秒。这是受认证的自报告，无法证明没有运行额外代码，也不覆盖操作系统、容器基础镜像或云端提供方。

站长面板使用最近 7 天及 24 小时数据预测月末用量，样本不足时显示提示。可查看级联入出站、维护状态、异常流量、签名摘要和探测异常。系统通知需允许浏览器通知并保持已登录页面打开。后台限流、休眠或退出会暂停通知。日志检查覆盖仓库的服务端输出和 Compose 模板。对运行容器另用 `node scripts/audit-privacy.mjs --docker` 加容器名检查日志和崩溃转储。验证交换限制、生效的反代日志及宿主机监测配置。不能据此保证浏览器、系统或第三方不会落盘。

```bash
node scripts/check-media-release.mjs
node scripts/audit-privacy.mjs
bash scripts/verify-private-media.sh --layers
bash scripts/verify-private-media.sh --recover
bash scripts/verify-private-media.sh --cascade
bash scripts/verify-private-media.sh --capacity
bash scripts/verify-private-media.sh --maintenance
bash scripts/verify-private-media.sh --soak
```

长测使用真实计时，持续约 57 分钟。浏览器兼容脚本在已构建的干净检出中运行，设置 `PLAYWRIGHT_MODULE` 指向外部 Playwright 安装，然后执行 `node scripts/verify-compatibility.mjs`。使用隔离配置和合成源。需要托管路径时设置 `VEILROOM_TEST_POOL` 指向测试池文件，`VEILROOM_TEST_MODE` 可选 relay 或 sfu。移动端模拟不能代替真机。

**滚动更新**　先备份配置、镜像和计数卷。用安全管理机上的私有脚本按 `MEDIA_NODE_ID` 更新指定节点，保留计数卷及维护状态。示例中的脚本路径由部署者提供。

```bash
pool=/secure/veilroom/current/control/pool
task=/secure/veilroom/update-one
node deploy/roll-media.mjs "$pool" n1 -- "$task"
```

工具只处理一个节点，要求有健康备用节点和可核验的当前版本。自动暂停新入会、尝试迁移 SFU，等会话、桥接及已签发 TURN 凭据排空。随后调用指定部署命令，验证健康、计数和摘要后才恢复原接入策略。不要并行更新整个池。若失败，保持排空并检查原因，恢复旧镜像和配置后使用匹配版本复核。首次从不支持签名回包的版本升级时，用面板排空并独立确认空闲后逐台引入新版本。

## 通话续期与健康提示

自建 TURN 按入口的 TURN 能力、维护状态和额度续期。单独停用 SFU 源站不会中断正常的 TURN 续签。SFU 仍由源站确认会话续期。暂停最后一条媒体轨道时保留空闲连接，清除原发布和订阅，离会时释放连接。新发布轮换密钥。反复开关无需每次领取新会话，现有并发和凭据限制继续生效。

监测面板仅对节点已配置的服务判断探测故障。比较在用线路与候选线路时需要同组有效测量，缺失基准不触发性能优化迁移。已确认故障的切换仍单独处理。P2P 与 TURN 总上行按各连接相加，SFU 发布上行只计一次。
