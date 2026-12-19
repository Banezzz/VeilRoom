# 全球媒体节点部署与旧节点导入

[English](cluster.en.md) · [单机服务管理](../deploy/cluster/NODE.md) · [入口与私有源站分离、混合回退](private-media.md)

新建集群按下列步骤部署，已有定制服务先看文末的旧节点导入。一个控制端承载聊天室、权限、选路和统计，每台 Linux 媒体机独立运行入口、TURN、UDP 转发、计量和本机 SFU。节点通过已经授权的 HTTPS 控制地址按需转发加密媒体。无需共享聊天室密钥、开放匿名 TURN 或手工填写延迟表。单场会议人数上限不随节点数增加。

普通部署默认只用自建媒体。控制端可以放在 Cloudflare Workers，媒体不消耗 Cloudflare Realtime 额度。自备服务器、域名、流量和 Workers 自身的用量仍由部署者承担。已有自定义安装请保留原有策略和密钥，按[升级指南](private-media.md)处理，不要用新生成的密钥覆盖现网。

## 1. 准备一份私有清单

管理机使用 Node.js 22、Git、SSH 客户端及本项目的干净发布版本。每台节点使用同一版本，独立公网 IPv4、DNS 直连的控制域名、Bash、Python 3.9+ 和 Docker Compose v2。私有文件放在 Git 之外。以下示例生成三台，最后的数字可改成 1 到 1000。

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
| mesh | 多节点默认 true，按规模测量双向链路并允许 SFU 级联。false 仍可按会议择优选一台，跳过 SSH 互测 |
| id / host / ingress | 唯一且稳定的编号 n1 到 n9999，单份清单最多 1,000 台，控制域名不含协议，公网 IPv4 需直达对应节点。参会者能看到节点入口地址 |
| ssh | 管理机到该机的可信 SSH 别名或 user@host。预先核对主机密钥，配置免交互认证。测速账号只需运行 Python，无需 Docker 权限 |
| region | 可选，默认 global。使用小写字母开头、最长 24 位的字母、数字或连字符标签 |
| https / controlPort | 默认 external 和 41443，可选 caddy。高位端口使用自备证书，显式设置 443 可用旧自动签发模式 |
| limitGB | UTC 自然月出站保护，默认 500 GB，0 为不限。自建端口计量和供应商账单可能存在差异 |
| uplinkMbps | 可选。填可分配给会议的持续上行预算，单位 Mbps。省略时使用现有保守默认值 |
| capacityMbps / maxSessions | 可选。新接入保护线与会话加凭据数上限，新包后者默认 48，范围 1 到 64。现有配置保持原值 |
| sfuWorkers | 可选。设置 1～4 个转发实例，省略时按可用 CPU 自动决定 |
| turnBps / turnMaxBps | 可选。TURN 带宽池与单分配上限，单位 **字节/秒**，默认 6000000 和 300000 |

指定 uplinkMbps 后，默认接入线取预算的 75% 向下取整，至少 1 Mbps。TURN 池按 80% 换算，最高 60000000 字节/秒。单分配按池除以 96 估算，通常在 300000 到 600000 之间且不超过总池。显式填写的参数优先。例如可给一台节点设置 240 Mbps、60000000 和 600000，并明确设定 180 Mbps 接入线。带宽池是配置上限，不能保证物理吞吐，也不能把分配数当作人数。容量和月限额只在新卷初始化，后续在 /stats 管理。

```bash
npm run cluster -- prepare "$inv" "$cluster"
```

命令生成单独的 n1、n2、n3 和 control 目录。私有目录权限 0700，原始密钥和配置文件 0600。不会覆盖已有输出。安全备份完整目录。只将每台节点自己的目录通过受信通道传到对应主机。不要把 control、其他机器的密钥或整个清单发到媒体节点。请保持目录所属用户正确。

## 2. 每台节点安装和开机常驻

开放 TCP/UDP 3478、UDP 51000–51126 和 52000–52127。新节点默认开放 TCP 41443，使用 DNS 直连的独立控制域名，聊天室域名保持不变。高位端口的内置 Caddy 以非特权用户运行。安装前在每台节点的 secrets 目录放入受信任的完整证书链 tls.crt 与匹配的无口令 PEM 私钥 tls.key，权限均为 0600。可在外部用 DNS-01 续签。只有显式选用旧版 Caddy 443 模式才需开放 TCP 80 和 443。保持 8090 在回环、8091 和 UDP 51127 在私网。外部反代只允许 POST /v1/control 到本机 127.0.0.1:8090，关闭请求日志、缓存、缓冲与短超时，见 [Caddy 示例](../deploy/Caddyfile.example)。确认内核支持 nftables，检查 swap、内存转储和上游日志。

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

plan 只读检查签名、版本、入口、TURN、SFU、计量与接入状态，再通过 SSH 让各节点用一次性签名请求访问其他节点的 HTTPS 控制地址。每个方向测三次 TCP 握手，至少两次有效，取中值。10 台共 90 个方向，最多 270 次握手，不执行满载带宽测试。测速命令不传长效密钥。TLS 与签名验证对端身份，时延数值仍依赖受信主机。CDN 或反代会影响测量。最多 10 台时要求完整双向测量。更大集群只保留双向成功的边，缺边会提示，图不连通时拒绝生成级联计划。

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

控制端输出在 control/release-编号/，包含 pool 和 worker.json。它们含密钥。control/operator 是站长码，control/calls 是受限模式通话授权码。不要把站长码发给参会者。最后核对 /api/calls/release 抽样匹配数、/stats 活跃节点，并用两个独立浏览器验证 TURN、SFU、共享和挂断。签名健康检查不能替代真实媒体测试。

SFU 切换或离会时，控制端会向原节点释放旧席位。首次请求失败且租约仍有效时，控制端会在 18 秒后用新签名重试一次。重试只在内存中进行，不阻塞新线路。若原节点持续不可达或控制端被回收，旧会话可能计入占用直至过期。维护前同时核对活跃参会者、会话、TURN 分配和桥接，不要据此强制清零。

## 扩容与回滚

扩容时在原清单末尾追加新节点，保留已有编号、入口和密钥。以下命令只需要把新增目录交给新增主机。安装后对新目录运行 plan 和审批流程。

```bash
next="$base/expanded"
npm run cluster -- prepare "$inv" "$next" --from "$cluster"
```

重测时直接对已有目录运行 plan。升级节点时每次只处理一台，先查备用容量，再在空闲时运行 upgrade，必要时用 rollback；详见[单节点升级](../deploy/cluster/NODE.md)。保留旧控制端投放记录，Worker 回退至上一已验证版本，Docker 使用原版本和原密钥包重建。不要用旧备份回退月度计数或覆盖运行卷。自定义分离节点和 Cloudflare 混合回退继续使用[高级指南](private-media.md)。

## 大会议容量验收

每位成员通常会打开一个发布会话和一个订阅会话。每条备用线路也需要这两个会话。实际可用人数取决于最忙的转发实例、出站流量、其他会议以及 TURN 凭据。总会话数不能直接换算成稳定参会人数。节点详情显示各实例的会话数、事件循环忙碌率和备用容量估算。

| 空节点上限 | 一场 16 人会议的预留能力 |
|---|---|
| 32 | 主用刚好占满，不能为另一场 16 人会议预留整场备用 |
| 48 | 允许预留首条备用，单场 16 人占用 32 个会话 |
| 64 | 具备第二条备用的空间，仍需两个独立候选节点分别通过检查 |

12 人起第二条备用采用更严格的限制，预留后会话和带宽均不超过 60%，节点负载低于 55%。第一条仍采用 75% 和 70% 的阈值。若第二条也已获原班成员全部确认，且所有客户端均支持保留备用，首次接管后可继续保留。变更成员或撤销授权时仍要释放对应会话。没有符合条件的备用时重新建连。不得根据示例推断保证恢复时间。

以下脚本只使用隔离 Docker 网络、临时卷和合成采集。逐端检查主讲人、全员网格、共享画面及声音、两次真实入口断流、停止共享和退出后的资源回收。每个阶段必须持续达标。运行前确保本机可同时承载 16 个浏览器页面和三套节点。

```bash
args=(--people 16 --workers 4 --rich --failures 2)
bash scripts/verify-capacity.sh "${args[@]}" --sessions 48
bash scripts/verify-capacity.sh "${args[@]}" --sessions 64
```

可用 `--hold-ms 12000` 加长连续达标时间，或用 `--no-standby` 做冷切换对照。每次只升级一个空闲节点。入口保留已有计量和策略。需要调整已安装节点的上限时，在受保护的 `/stats` 节点面板修改，先备份原值。不要直接编辑已安装的 node.env。

## 自建媒体快速切换

浏览器检测到接收中断时，只通过已认证的房间连接报告本次会议标识，不上报地址、轨道或目标节点。服务器核对席位与会议代次，合并同一会议的重复请求。只有同一条线路连续两次检查失败，且备选节点通过签名、版本与余量校验后，才会提前切换。常规巡检继续运行。客户端单独断网时仍走原有的重连和隐私确认流程。

- 自建 SFU 会议至少需要两人。所有参会者均启用测速和快速切换，并对同一备用节点有有效测量后，控制端才尝试预连。按每人两个会话、3 Mbps 的余量估算，备用节点预计占用均不超过各自上限的 75%，负载低于 70%。健康查询超时时，允许 20 秒后再评估一次。无法满足条件时保留原通话。
- 全员允许两条备用线路时，最多预连两个不同的自建节点。优先使用未承载该会议的节点。级联场景也可在非主入口预留整场会议所需的会话。每条线路分别核验容量和签名、发放独立凭据、等待全员就绪。如果一个入口和其中一条备用线路同时失效，控制端可以直接提升另一个已就绪的健康节点。只有一条可用备用线路时仍能使用它，所有备用失效则需重新建连。
- 预连需要 ICE、DTLS、保活和控制请求。每席在每个备用节点最多两个会话，两条备用共最多四个额外会话，不能从备用票据申请 TURN 或续签。不会额外启用 Cloudflare Realtime。备用连接可能出现在节点级房间和会话计数中，不能将跨节点人数直接相加。首次准备、成员变化和续期期间可能没有就绪备用。容量不足、旧版浏览器或有人关闭该选项时，按实际可用线路重新建立连接。
- 首次连接、普通重连和预连都使用原有的端到端媒体加密。预连时发送器不绑定本地媒体源。全员确认就绪后才可提升备用线路，启用时重新读取当前媒体源，保持静音、共享暂停和摄像头开关。成员变化时释放所有预留。单条备用准备失败或超时只撤销该条线路。不要把实测恢复时间当作承诺。

## 全球节点调度与自动调优

超过 10 台时，控制端使用签名目录。给每台节点填写 region，并在清单顶层增加可选映射。以下片段要求清单中存在 ap、na、eu 三个区域。

```json
{
  "defaultRegion": "eu",
  "areas": {
    "colo:SIN": "ap",
    "country:US": "na",
    "continent:AS": "ap"
  }
}
```

- Worker 依次使用运行环境提供的机房、国家或地区、大洲提示。没有对应映射时使用 defaultRegion 或第一台的区域。Docker 使用默认区域。提示只影响候选顺序，忽略浏览器自行声明的位置与节点。浏览器同意测速后最多试 4 台，候选会看到连接 IP。保留会议当前入口，尽可能覆盖其他区域。首次接入最多检查 8 台，结合实测和实时容量决定。候选全部失效时可能拒绝接入，即使别处还有空闲节点。
- 最多 10 台沿用完整测速。更大集群按区域内和跨区域的环形顺序为每台挑选最多 6 个对端。最多同时测 8 台源主机，每台并发 3 个连接。1,000 台最多 3,000 对。图连通只表示测量覆盖，SFU 级联仍需所有参与转发的节点之间有直接双向测量，不通过任意中间节点绕行。
- plan 根据链路、负载及剩余容量建议各区首选和备用节点。估算剩余 SFU 席位取剩余会话数的一半和剩余 Mbps 除以 3 的较小值并向下取整。终端只列出前 20 台和前 24 项链路差异，批准前查看私有 control/plan-编号.json 全文。大集群按会议轮换候选，获批的同区推荐节点各增加一次入选机会，实时健康和用户测速仍能改变结果。刷新建议需重新 plan 并批准。程序不会修改已有节点的带宽、权重或月限额。
- Worker 的 MEDIA_NODES 存放签名描述，MEDIA_POOL_01 起最多 40 个私有分片，每片最多 4,903 字节。超预算时停止生成配置。长域名和大量映射会降低可容纳的节点数。发布时一并提供 worker.json 内所有字段，核对账号剩余绑定额度。Docker 的 pool 文件内含完整签名目录。分片缺失、签名不符或混用不同配置时，控制端禁用该自建池。完整目录只在控制端解析。
- /stats 每页查询 10 台，分清当页和全站数据。大集群的公开版本核验每 30 秒轮换一组 10 台。需要逐台核对时使用 status。部署者可在构建后执行下方隔离验证，使用虚拟目录和本地 workerd。

```bash
npm run build
node scripts/verify-global-directory.mjs --dry-run
```

## 导入旧节点

已有标准安装包时直接使用原目录或 prepare --from。旧 node.env 缺少 CONTROL_PORT 时沿用 443。新增机器默认使用 41443，不改已装节点端口。

定制安装可准备仅所有者可读写的私有 JSON 文件。填入 name、site、controller、MEDIA_PROVIDER（self-hosted 或 hybrid）、原来的 MEDIA_TICKET_KEY 与 MEDIA_NODES。后者使用原数组或它的 JSON 字符串，每项保留 id、control、ingress、key、sfu 和 turn，以及已有的 probe 和双向 links。control 使用规范 HTTPS 源，例如 https://edge.example.org:8443，无端口表示 443。可用 regions 按节点编号标注区域。默认 mesh 为 false，保留原链路。重新测量时设为 true，并在 hosts 中按编号填写独立的 SSH 别名。不要提供站长码或云端 Token。

```bash
old="$base/legacy.json"
view="$base/imported"
chmod 600 "$old"
npm run cluster -- import "$old" "$view"
npm run cluster -- plan "$view"
```

import 仅读写本地私有文件。plan 会访问清单中指定的服务，生成差异供审核。导入目录拒绝 apply 和重新发包。审核后使用 export 仅导出媒体目录字段，保留原票据密钥、授权方式、混合回退与计数器。导出物含入口密钥，须保密。导入不会安装 systemd、迁移主机或替换运行卷。实际切换仍需单独备份和空闲窗口。
