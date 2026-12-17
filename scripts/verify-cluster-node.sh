#!/usr/bin/env bash
# Test an isolated checkout, local-only control port, synthetic secrets and unique project.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
base=$(mktemp -d)
project="vr-lab-$(openssl rand -hex 8)"
repo="$base/source"
n="$base/node"
mkdir -p "$repo/deploy" "$repo/shared" "$n/secrets"
cp -R deploy/cluster "$repo/deploy/"
cp deploy/{edge.yml,local-sfu.yml,turn.sh,udp.sh,Meter.Dockerfile,meter.sh} "$repo/deploy/"
cp -R media "$repo/"
cp shared/media-{release,gateway}.js "$repo/shared/"
port=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
python3 - "$repo" "$port" "$project" <<'PY'
from pathlib import Path
import sys
repo, port, project = sys.argv[1:]
p = Path(repo) / 'deploy/cluster/node-manager.py'
s = p.read_text().replace('PROJECT = "veilroom-"', 'PROJECT = "' + project + '-"')
s = s.replace('"127.0.0.1", 8090', '"127.0.0.1", '+port)
s = s.replace('service["ulimits"] = {"core": 0}', 'service["ulimits"] = {"core": 0}; service["stop_grace_period"]="1s"')
p.write_text(s)
p = Path(repo) / 'deploy/edge.yml'
s = p.read_text()
s = s[:s.index('    ports:')] + '    ports: ["127.0.0.1:' + port + ':8090"]\n' + s[s.index('    environment:'):]
p.write_text(s)
PY
for k in edge_key origin_key turn_secret; do openssl rand -hex 32 > "$n/secrets/$k";done
cat > "$n/node.env" <<ENV
NODE_ID=n10
CONTROL_HOST=node.example.org
ENTRY_ADDRESS=1.1.1.1
ORIGIN_PRIVATE_ADDR=local-sfu
TURN_BPS=6000000
TURN_MAX_BPS=300000
CAPACITY_MBPS=100
MAX_SESSIONS=32
LIMIT_GB=500
HTTPS_MODE=caddy
ENV
node_action(){ bash "$repo/deploy/cluster/node.sh" "$1" "$n"; }
cleanup(){
  for f in "$n"/.runtime/r*/compose.json; do
    if [ -f "$f" ]; then
      docker compose --env-file /dev/null -p "$project-n10" -f "$f" down -v --remove-orphans --timeout 1 >/dev/null 2>&1 || true
    fi
  done
  while read -r img;do
    if [[ "$img" == "$project-n10-"* ]];then docker image rm "$img" >/dev/null;fi
  done < <(docker image ls --format '{{.Repository}}:{{.Tag}}')
  rm -rf "$base"
}
trap cleanup EXIT
node_action check
test ! -e "$n/.runtime"
ln "$n/secrets/edge_key" "$base/linked-key"
if node_action check;then exit 1;fi
rm "$base/linked-key"
echo 'INJECT=$(false)' >>"$n/node.env"
if node_action check; then exit 1;fi
sed -e '$d' -e 's/HTTPS_MODE=caddy/HTTPS_MODE=external/' "$n/node.env" >"$base/env"
mv "$base/env" "$n/node.env"
node_action check
node_action install
node_action status
current(){ python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["current"])' "$n/.runtime/active.json"; }
first=$(current)
running(){
 docker ps -q --no-trunc --filter "label=com.docker.compose.project=$project-n10" |
   xargs docker inspect --format '{{.Id}} {{.State.StartedAt}}' | sort
}
running >"$base/initial"
test "$(wc -l <"$base/initial")" -eq 5
node_action install
cp "$n/.runtime/daemon" "$base/daemon"
echo wrong-engine > "$n/.runtime/daemon"
if node_action install; then exit 1;fi
mv "$base/daemon" "$n/.runtime/daemon"
cp "$repo/deploy/cluster/node-manager.py" "$n/.runtime/boot.py"
python3 -IB "$n/.runtime/boot.py" boot "$n"
running >"$base/again"
cmp "$base/initial" "$base/again"
test "$(current)" = "$first"
# Exercise a real outstanding credential without exposing it or sending media.
python3 -IB - "$n/.runtime/boot.py" "$n/.runtime/$first" <<'PY'
import runpy,sys,time
from pathlib import Path
app = runpy.run_path(sys.argv[1])
folder = Path(sys.argv[2])
app["health"](folder, {"op":"turn","expires": int(time.time()*1000)+9000})
assert app["health"](folder)["turnLeases"] == 1
app["render_unit"].__globals__["PROJECT"]="veilroom-n10"
for system in [True,False]:
    unit = app["render_unit"](Path("/opt/vr/n10"),system)
    assert "RemainAfterExit=yes" in unit and "Restart=on-failure" in unit
    assert "ExecStart=/usr/bin/python3 -IB /opt/vr/n10/.runtime/boot.py boot /opt/vr/n10" in unit
    assert "EnvironmentFile" not in unit and "ExecStop" not in unit
PY
if node_action upgrade;then echo "Upgrade admitted a non-idle node";exit 1;fi
test "$(current)" = "$first"
sleep 15
node_action upgrade
test "$(current)" != "$first"
node_action rollback
test "$(current)" = "$first"
node_action status
