# 从一台到十台自建媒体节点

[English](cluster.en.md) · [单机服务管理](../deploy/cluster/NODE.md) · [入口与私有源站分离、混合回退](private-media.md)

适用于新部署。一个控制端承载聊天室、权限、选路和统计，每台 Linux 媒体机独立运行入口、TURN、UDP 转发、计量和本机 SFU。节点通过已经授权的 HTTPS 控制地址按需转发加密媒体。无需共享聊天室密钥、开放匿名 TURN 或手工填写延迟表。单场会议人数上限不随节点数增加。

普通部署默认只用自建媒体。控制端可以放在 Cloudflare Workers，媒体不消耗 Cloudflare Realtime 额度。自备服务器、域名、流量和 Workers 自身的用量仍由部署者承担。已有自定义安装请保留原有策略和密钥，按[升级指南](private-media.md)处理，不要用新生成的密钥覆盖现网。

## 1. 准备一份私有清单

管理机使用 Node.js 22、Git、SSH 客户端及本项目的干净发布版本。每台节点使用同一版本，独立公网 IPv4、DNS 直连的控制域名、Bash、Python 3.9+ 和 Docker Compose v2。私有文件放在 Git 之外。以下示例生成三台，最后的数字可改成 1 到 10。

```bash
npm ci
umask 077
base="$HOME/veilroom-private"
mkdir -p "$base"
inv="$base/inventory.json"
cluster="$base/first"
npm run cluster -- init "$inv" 3
```

编辑生成的 JSON，示例 IP 是保留地址，必须全部替换。不要在清单中写密码。

| 字段 | 设置 |
| --- | --- |
| controller / name | 选择 worker 或 docker。name 为 Worker 名或 Docker 项目标识，务必核对目标，避免覆盖其他站点 |
| site | 聊天室 HTTPS 源，不含路径、端口和末尾斜线。域名绑定与 DNS 由站长配置 |
| access | restricted 要求站点通话授权码。选择 public 允许无站点码发起通话，会开放资源消耗 |
| mesh | 多节点默认 true，测量所有双向链路并允许 SFU 级联。false 仍可按会议择优选一台，跳过 SSH 互测 |
| id / host / ingress | 按顺序使用 n1 到 n10，控制域名不含协议，公网 IPv4 需直达对应节点。参会者能看到节点入口地址 |
| ssh | 管理机到该机的可信 SSH 别名或 user@host。预先核对主机密钥，配置免交互认证。测速账号只需运行 Python，无需 Docker 权限 |
| https | caddy 自动申请证书，或 external 复用已有反代 |
| limitGB | UTC 自然月出站保护，默认 500 GB，0 为不限。自建端口计量和供应商账单可能存在差异 |
| uplinkMbps | 可选。填可分配给会议的持续上行预算，单位 Mbps。省略时使用现有保守默认值 |
| capacityMbps / maxSessions | 可选。新接入保护线与会话加凭据数上限，后者默认 32，范围 1 到 64 |
| turnBps / turnMaxBps | 可选。TURN 带宽池与单分配上限，单位 **字节/秒**，默认 6000000 和 300000 |

指定 uplinkMbps 后，默认接入线取预算的 75% 向下取整，至少 1 Mbps。TURN 池按 80% 换算，最高 60000000 字节/秒。单分配按池除以 96 估算，通常在 300000 到 600000 之间且不超过总池。显式填写的参数优先。例如可给一台节点设置 240 Mbps、60000000 和 600000，并明确设定 180 Mbps 接入线。带宽池是配置上限，不能保证物理吞吐，也不能把分配数当作人数。容量和月限额只在新卷初始化，后续在 /stats 管理。

```bash
npm run cluster -- prepare "$inv" "$cluster"
```

命令生成单独的 n1、n2、n3 和 control 目录。私有目录权限 0700，原始密钥和配置文件 0600。不会覆盖已有输出。安全备份完整目录。只将每台节点自己的目录通过受信通道传到对应主机。不要把 control、其他机器的密钥或整个清单发到媒体节点。请保持目录所属用户正确。

## 2. 每台节点安装和开机常驻

开放 TCP/UDP 3478、UDP 51000–51126 和 52000–52127。控制服务需要 TCP 443，Caddy 自动证书还要 TCP 80。保持 8090 在回环、8091 和 UDP 51127 在私网。外部反代只允许 POST /v1/control 到本机 127.0.0.1:8090，关闭请求日志、缓存、缓冲与短超时，见 [Caddy 示例](../deploy/Caddyfile.example)。确认内核支持 nftables，检查 swap、内存转储和上游日志。

从对应主机的仓库根目录运行，使用该机的编号。安装后目录作为运行状态和回滚点保留，不能移动。

```bash
n="$HOME/veilroom/n1"
bash deploy/cluster/node.sh check "$n"
bash deploy/cluster/node.sh install "$n"
bash deploy/cluster/node.sh status "$n"
```

选一种 systemd 方式。普通用户应使用已配置的 [rootless Docker](https://docs.docker.com/engine/security/rootless/) 和用户级服务。先确认本机支持 UDP 转发和 nftables，并由管理员按需启用 linger。低端口可交给已有反代。使用 rootful Docker 时，加入 [docker 组](https://docs.docker.com/engine/install/linux-postinstall/) 等同获得宿主机 root 能力。脚本不调用 sudo，不自动改防火墙或赋予额外权限。

```bash
bash deploy/cluster/node.sh unit-user "$n"
systemctl --user status veilroom-n1.service
```

若由系统管理员维护，使用受信的 root 所有源码及根目录，从安装开始就以管理员身份操作，把上面路径换成 /opt/veilroom/n1 等受控目录，并改用 unit-system 和系统级 systemctl。不要把普通用户可写的脚本交给 root。两种单元均由 Docker 监督常驻容器，systemd 负责开机恢复和启动失败重试。active (exited) 表示开机检查完成，实时健康以 status 为准。详见[节点操作手册](../deploy/cluster/NODE.md)。

## 3. 自动测量并审核

回到管理机。选择 Worker 时先用本地 Wrangler 登录、核对账号，并设置 CLOUDFLARE_ACCOUNT_ID。未设置时计划只能导出。Docker 控制端使用本机 Docker context。控制端只发布到审批时指定的目标。

```bash
npm run cluster -- status "$cluster"
npm run cluster -- plan "$cluster"
```

plan 只读检查签名、版本、入口、TURN、SFU、计量与接入状态，再通过 SSH 让各节点用一次性签名请求访问其他节点的 HTTPS 控制地址。每个方向测三次 TCP 握手，至少两次有效，取中值。10 台共 90 个方向，最多 270 次握手，不执行满载带宽测试。测速命令不传长效密钥。TLS 与签名验证对端身份，时延数值仍依赖受信主机。CDN 或反代会影响测量。缺一条方向就拒绝整份级联计划，修复后重测或显式关闭 mesh。

查看终端输出的控制端、权限、容量、负载保护和链路矩阵。默认权重相同。浏览器经参会者同意后还会测到各入口的实际路径，选路结合实时负载、丢包与容量决定。至少三人且预估收益足够时才启用跨节点 SFU。不会从 TCP 延迟推断公网带宽，也不会自动提高费用或流量限制。

将下面的 PLAN_ID 换成本次计划给出的 16 位编号。审批绑定代码版本、私有配置、目标账号或 Docker 引擎及链路结果，30 分钟有效。秘密轮换、代码或策略变化后请重做计划。

```bash
id=PLAN_ID
npm run cluster -- show "$cluster" "$id"
```

## 4. 同意后选择一个动作

先核实没有会议及活跃聊天，保留旧控制端版本、私有配置与镜像。应用会替换目标控制端的媒体池、授权模式、票据和站长凭据。命令不会检查所有直连通话。旧 TURN 凭据可能在离会后继续计数约 55 分钟。

```bash
npm run cluster -- apply "$cluster" --approve "$id"
```

Worker 通过 Wrangler 试部署并以私有 secrets 文件发布，保留无关变量。程序不创建 DNS、域名绑定或 Access 策略。仓库默认禁用 workers.dev，记得绑定站点域名，按主文档保护 /stats 及子路径。Docker 通过 deploy/standalone.yml 在本机 127.0.0.1:8080 发布控制端，需另配 HTTPS 和 WebSocket 反代。容器由 Docker 开机自启，Workers 由 Cloudflare 托管。两种方式都不重启媒体节点。

只想生成文件或使用原有流水线时，改为执行下方命令。两种操作都会消费本次计划，一旦生成 release 目录，失败重试需重新生成计划。

```bash
npm run cluster -- export "$cluster" --approve "$id"
```

控制端输出在 control/release-编号/，包含 pool 和 worker.json。它们含密钥。control/operator 是站长码，control/calls 是受限模式通话授权码。不要把站长码发给参会者。最后核对 /api/calls/release 匹配数、/stats 活跃节点，并用两个独立浏览器验证 TURN、SFU、共享和挂断。签名健康检查不能替代真实媒体测试。

## 扩容与回滚

扩容时在原清单末尾追加新节点，保留已有编号、入口和密钥。以下命令只需要把新增目录交给新增主机。安装后对新目录运行 plan 和审批流程。

```bash
next="$base/expanded"
npm run cluster -- prepare "$inv" "$next" --from "$cluster"
```

重测时直接对已有目录运行 plan。升级节点时每次只处理一台，先查备用容量，再在空闲时运行 upgrade，必要时用 rollback；详见[单节点升级](../deploy/cluster/NODE.md)。保留旧控制端投放记录，Worker 回退至上一已验证版本，Docker 使用原版本和原密钥包重建。不要用旧备份回退月度计数或覆盖运行卷。自定义分离节点和 Cloudflare 混合回退继续使用[高级指南](private-media.md)。
