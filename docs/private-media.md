# 多台自建媒体服务器部署指南

[English](private-media.en.md) · [主文档](../README.md)

本指南只提供通用拓扑与虚构参数。可以部署一个或多个媒体节点。每个节点由独立公网入口和私网 SFU 组成。示例域名与文档专用 IP 不能用于实际服务。

## 选择部署方式

| MEDIA_PROVIDER | 控制服务 | 行为 |
|---|---|---|
| 未设置或 `cloudflare` | Worker | 沿用原有配置。没有 Realtime 凭据时仅提供直连。 |
| `direct` | Worker 或默认 Docker | 不签发托管通话凭据。 |
| `self-hosted` | Worker 或下文的独立 Node.js 网关 | 仅选择自建入口。 |
| `hybrid` | Worker | 优先自建，可在用量经过核验后使用 Cloudflare。 |

房主继续选择 P2P、TURN、SFU 或自动。部署策略决定 TURN/SFU 的提供者。一个会议只绑定一个提供者和入口。单进程 Node.js 网关没有跨实例共享房间状态，请勿直接复制多份做随机负载均衡。默认 Docker 镜像不启用媒体池。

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
- SFU 基于 werift，按现有协议转发加密 RTP，保留浏览器的逐轨密钥、成员变化轮换和错误密钥拒绝逻辑。媒体不转码、不录制。入口容器仅持久化月累计、月份及运营策略，不保存聊天、媒体或会话清单。需另行确认宿主机交换空间、崩溃转储、反向代理和供应商日志策略。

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

- 先过滤不可用、停用、排空、达到容量或月保护线的入口。其余按控制探测延迟、私网 UDP 探测失败率和抖动、出口带宽占用、系统负载、月用量打分，权重为 35/25/15/10/5/10。分数除以运营权重，较低者优先。没有向所有参会者下发候选清单，也没有逐人测量全球网络。
- 混合模式下，云端出站低于 600、750、800 GB 时，只有最优自建分数分别超过 45、70、90，或自建均不可用，才考虑云端。800 GB 起仅作为备用，900 GB 起禁用云端；更低的站长阈值优先。纯 Cloudflare 模式仍按原站点设置。Analytics 延迟和在途流量使应用保护线不能保证账单为零。
- `/stats` 只向通过站长认证的操作者显示不含位置的节点编号、测量值和策略。可设接入状态、权重、接入带宽阈值、会话数和月流量上限。数值 0 仅在自建月流量字段表示不限量。入口计数按 UTC 自然月统计网卡出站字节，包含额外开销，属于估算，非供应商账单。会话计数包含 SFU 连接和未到期 TURN 凭据，不等同于人数。
- 选择 `drain` 可避免新会议选用节点，已有会议保留原路径。`off` 阻止新签发，并在下一次健康检查后通知会议结束。控制命令不会强制收回已签发的 TURN 凭据。带宽阈值是接入保护，硬上限须在网关或供应商层设置。避免自动付费扩容。
- 已确认超限或持续故障时退出现有托管会议，原聊天室保持。重新入会时重新选择并协商媒体密钥。无可用中继时只能在明确接受 IP 提示后选择直连。不要在活动会议中悄悄切换。

## 5. 隔离验收与回退

```bash
npm ci
npm test
bash scripts/verify-private-media.sh
```

脚本构建测试镜像后使用 Docker 内部网络，随机生成临时密钥，不映射公网端口。验证站长鉴权、双入口排空与切换、主入口 UDP 转发失效时的备用选路、十人 SFU、限速后的 TURN 和 SFU、共享声音与画面、暂停及离会清理。需要 Docker 支持容器内 netem。使用独立环境，禁止采用真实会议、用户媒体或生产凭据。

上线前从外部网络验证 HTTPS、TURN 回环、UDP 回程、故障排空和额度保护。检查 ICE、SDP、网络响应、控制面板、错误页和日志没有源站标识。缺少独立入口或出现任何泄露都应停止上线。回退时先排空自建节点，确认会议结束，恢复先前控制层配置与版本，再停止专用媒体组件。保留计数卷以防额度被重置。
