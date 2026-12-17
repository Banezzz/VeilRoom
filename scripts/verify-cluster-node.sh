#!/usr/bin/env bash
# Test an isolated checkout, local-only control port, synthetic secrets and unique project.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
base=$(mktemp -d)
project="vr-lab-$(openssl rand -hex 8)"
repo="$base/source"
n="$base/site/n10"
mkdir -p "$repo/deploy" "$repo/shared" "$repo/media"
cp -R deploy/cluster "$repo/deploy/"
cp deploy/{edge.yml,local-sfu.yml,turn.sh,udp.sh,Meter.Dockerfile,meter.sh} "$repo/deploy/"
cp media/{*.mjs,Dockerfile,package*.json} "$repo/media/"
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
# Generate the same role package an operator transfers to the tenth host.
node deploy/cluster.mjs init "$base/lab.json" 10 >/dev/null
node - "$base/lab.json" <<'JS'
const fs = require('fs');
const file = process.argv[2];
const data = JSON.parse(fs.readFileSync(file));
for (const [i, n] of data.nodes.entries()) n.ingress = '1.1.1.' + (10-i);
data.nodes[9].turnBps = 60000000;
data.nodes[9].turnMaxBps = 600000;
fs.writeFileSync(file, JSON.stringify(data));
JS
node deploy/cluster.mjs prepare "$base/lab.json" "$base/site" >/dev/null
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
# Check an unchanged 3.4.0 bundle and retain the current external port across boots.
sed -e '/^CONTROL_PORT=/d' -e 's/^HTTPS_MODE=.*/HTTPS_MODE=caddy/' "$n/node.env" >"$base/old"
cp "$base/old" "$n/node.env"
node_action check
for p in 0 80 3478 8090 8091 51037 52127 65536;do
  { cat "$base/old";echo "CONTROL_PORT=$p"; } > "$n/node.env"
  if node_action check; then exit 1;fi
done
{ cat "$base/old";echo CONTROL_PORT=41443; } > "$n/node.env"
# High-port Caddy requires a matching, trusted certificate.
if node_action check;then exit 1;fi
grep -v '^CONTROL_PORT=' "$base/old" | sed 's/^HTTPS_MODE=.*/HTTPS_MODE=external/' >"$n/node.env"
echo CONTROL_PORT=8443 >>"$n/node.env"
node_action check
test ! -e "$n/.runtime"
ln "$n/secrets/edge_key" "$base/linked-key"
if node_action check;then exit 1;fi
rm "$base/linked-key"
echo 'INJECT=$(false)' >>"$n/node.env"
if node_action check; then exit 1;fi
sed -e '$d' "$n/node.env" >"$base/env"
mv "$base/env" "$n/node.env"
node_action check
node_action install
node_action status
docker exec "$(docker compose -p "$project-n10" -f "$(find "$n/.runtime" -name compose.json -print -quit)" ps -q turn)" grep -q '^max-bps=600000$' /tmp/turn.conf
current(){ python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["current"])' "$n/.runtime/active.json"; }
first=$(current)
grep -q '"CONTROL_PORT": "8443"' "$n/.runtime/$first/settings"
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
