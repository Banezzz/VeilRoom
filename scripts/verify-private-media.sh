#!/usr/bin/env bash
set -eo pipefail
cd "$(dirname "$0")/.."
prefix="veil-lab-$(openssl rand -hex 5)"
nodes="1 2"
nets="front back1 back2"
if [ "${1:-}" = --cascade ]; then nodes="1 2 3"; nets="$nets back3 transit";fi
cleanup(){
 for id in qa web meter3 udp3 turn3 edge3 origin3 meter1 meter2 udp1 turn1 edge1 origin1 udp2 turn2 edge2 origin2;do
  docker stop -t 1 "$prefix-$id" >/dev/null 2>&1 || true
 done
 for net in $nets; do docker network rm "$prefix-$net" >/dev/null 2>&1 || true;done
 for i in $nodes;do docker volume rm "$prefix-counters$i" >/dev/null 2>&1 || true;done
 for image in media web browser meter;do docker image rm "$prefix-$image" >/dev/null 2>&1 || true;done
}
trap cleanup EXIT
docker build -q -t "$prefix-meter" -f deploy/Meter.Dockerfile .
docker build -q -t "$prefix-media" -f media/Dockerfile .
docker build -q -t "$prefix-web" --build-arg MEDIA_BUILD=managed .
docker build -q -t "$prefix-browser" -f deploy/Browser.Dockerfile .
for net in $nets;do docker network create --internal --label vr.task=$prefix "$prefix-$net" >/dev/null; done
function launch(){
 n=$1; shift
 docker run --rm -d --name "$prefix-$n" --label vr.task=$prefix --shm-size=256m --tmpfs /tmp:rw,nosuid,mode=1777 --tmpfs /run/secrets:rw,nosuid,mode=755 --entrypoint sh "$@" -c 'sleep 5400' >/dev/null
}
launch web --network "$prefix-front" "$prefix-web"
launch qa --network "container:$prefix-web" --cap-add=NET_ADMIN "$prefix-browser"
function send(){
 printf '%s' "$3" | docker exec -i -u 0 "$prefix-$1" sh -c "cat >/run/secrets/$2;chmod 444 /run/secrets/$2"
}
pool=""
for i in $nodes; do
  launch origin$i --network "$prefix-back$i" "$prefix-media"
  launch edge$i -v "$prefix-counters$i:/run/veilroom:ro" --network "$prefix-front" --network-alias media-edge-$i "$prefix-media"
  docker network connect "$prefix-back$i" "$prefix-edge$i"
  docker run --rm -d --name "$prefix-meter$i" --network "container:$prefix-edge$i" -v "$prefix-counters$i:/run/veilroom" --cap-drop ALL --cap-add NET_ADMIN --security-opt no-new-privileges:true "$prefix-meter" >/dev/null
  launch turn$i --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges:true --network "container:$prefix-edge$i" coturn/coturn:4.7.0
  launch udp$i --network "container:$prefix-edge$i" nginx:alpine
  front=$(docker inspect "$prefix-edge$i" --format "{{(index .NetworkSettings.Networks \"$prefix-front\").IPAddress}}")
  back=$(docker inspect "$prefix-origin$i" --format "{{(index .NetworkSettings.Networks \"$prefix-back$i\").IPAddress}}")
  entries[$i]=$front
  origins[$i]=$back
  key=$(openssl rand -hex 32)
  turnkey=$(openssl rand -hex 32)
  edgekey=$(openssl rand -hex 32)
  send origin$i key "$key"
  send edge$i key "$key"
  send edge$i turn "$turnkey"
  send turn$i turn_secret "$turnkey"
  send edge$i edge "$edgekey"
  links=""
  if [ "${1:-}" = --cascade ];then
   links=',"links":{"n1":90,"n2":120,"n3":130}'
   docker network connect --alias "media-edge-$i" "$prefix-transit" "$prefix-edge$i"
   docker network connect "$prefix-transit" "$prefix-origin$i"
  fi
  pool="${pool}${pool:+,}{\"id\":\"n$i\",\"control\":\"http://media-edge-$i:8090\",\"ingress\":\"$front\",\"key\":\"$edgekey\",\"probe\":true,\"turn\":true,\"sfu\":true$links}"
  docker exec -i "$prefix-udp$i" sh -c 'cat >/tmp/udp.sh' < deploy/udp.sh
  docker exec -i "$prefix-turn$i" sh -c 'cat >/tmp/turn.sh' < deploy/turn.sh
  docker exec -d -e MEDIA_LAB=1 -e ENTRY_ADDRESS="$front" -e PRIVATE_BIND="$back" -e ORIGIN_KEY_FILE=/run/secrets/key "$prefix-origin$i" node media/origin.mjs
  docker exec -d -e ORIGIN_PRIVATE_ADDR="$back" "$prefix-udp$i" sh /tmp/udp.sh
  docker exec -d -e ENTRY_ADDRESS="$front" -e TURN_BPS=6000000 "$prefix-turn$i" sh /tmp/turn.sh
  docker exec -d -e ENTRY_ADDRESS="$front" -e ORIGIN_CONTROL="http://$back:8091" -e CONTROL_BIND=0.0.0.0 -e ORIGIN_KEY_FILE=/run/secrets/key -e EDGE_KEY_FILE=/run/secrets/edge -e TURN_SECRET_FILE=/run/secrets/turn "$prefix-edge$i" node media/edge.mjs
done
printf '%s\n' "${entries[@]}" "${origins[@]}" |docker exec -i "$prefix-qa" sh -c 'cat >/tmp/lab-net'
send web tickets "$(openssl rand -hex 32)"
operator=$(openssl rand -hex 32)
send web operator "$operator"
send web pool "[$pool]"
docker exec -d -e MEDIA_PROVIDER=self-hosted -e PUBLIC_ORIGIN=http://localhost -e CALL_HOST_ACCESS=public -e MEDIA_TICKET_KEY_FILE=/run/secrets/tickets -e CALL_USAGE_CODE_FILE=/run/secrets/operator -e MEDIA_NODES_FILE=/run/secrets/pool $prefix-web sh -c 'node /app/server/server.js >/tmp/events 2>&1'
docker exec $prefix-web nginx

send qa operator "$operator"
sleep 2
check(){ docker exec -e TEST_PROBES=1 -e HOME=/tmp -u nobody "$prefix-qa" node "$@"; }
if [ "${1:-}" = --recover ];then
 check policy.cjs n2 drain
 check browser.cjs sfu 2 recover
 exit 0
fi
if [ "${1:-}" = --layers ];then
 check policy.cjs n2 drain
 check browser.cjs sfu 4 layers
 exit 0
fi
if [ "${1:-}" = --cascade ];then
 check browser.cjs sfu 6 cascade
 exit 0
fi
if [ "${1:-}" = --capacity ];then
 check policy.cjs n2 drain
 check browser.cjs sfu 16
 # Separate the capacity runs by a real rate-limit window.
 sleep 61
 check policy.cjs n2 active
 check policy.cjs n1 drain
 check browser.cjs sfu 5 backup &
 a_pid=$!
 check browser.cjs sfu 5 backup &
 b_pid=$!
 outcome=0
 wait "$a_pid" || outcome=1
 wait "$b_pid" || outcome=1
 exit "$outcome"
fi
if [ "${1:-}" = --soak ];then
 check policy.cjs n2 drain
 check browser.cjs sfu 2 soak &
 sfu_pid=$!
 check browser.cjs relay 2 soak &
 relay_pid=$!
 outcome=0
 wait "$sfu_pid" || outcome=1
 wait "$relay_pid" || outcome=1
 exit "$outcome"
fi
check stats.cjs
check policy.cjs n2 drain
if [ "${1:-}" = --maintenance ];then
 check browser.cjs sfu 2 handover &
 pid=$!
 for i in $(seq 1 50);do
  if docker exec "$prefix-qa" test -f /tmp/ready-sfu2;then break;fi
  kill -0 "$pid" || { wait "$pid";exit 1; }
  sleep 1
 done
 check policy.cjs n2 active
 docker exec "$prefix-edge1" node --input-type=module -e 'import {control} from "./shared/media-gateway.js";import fs from "node:fs";const result=await control({control:"http://127.0.0.1:8090",key:fs.readFileSync("/run/secrets/edge","utf8")},{op:"maintenance",enabled:true});if(!result.maintenance)throw Error("drain failed");'
 wait "$pid"
 docker exec "$prefix-qa" node -e 'fetch("http://localhost/api/calls/release").then(r=>r.json()).then(r=>{if(r.total!==2||r.matching!==2)throw Error("release mismatch");console.log("PASS signed media reports")});'
 exit 0
fi
handover(){
 local size=${2:-2}
 check browser.cjs "$1" "$size" handover &
 pid=$!
 for i in $(seq 1 110); do
  if docker exec "$prefix-qa" test -f "/tmp/ready-$1$size";then break;fi
  kill -0 "$pid" || { wait "$pid";return 1; }
  sleep 1
 done
 check policy.cjs n2 active
 if [ "$1" = relay ] || [ "$size" = 6 ]; then check policy.cjs n1 off; else docker stop -t 1 "$prefix-udp1" >/dev/null; fi
 wait "$pid"
}
handover relay
check policy.cjs n1 active
check policy.cjs n2 drain
handover sfu 6
check policy.cjs n1 active
check policy.cjs n2 drain
check browser.cjs sfu 10
check policy.cjs n2 active
check policy.cjs n1 drain
docker exec "$prefix-qa" tc qdisc add dev eth0 root netem delay 110ms 8ms loss 0.4% rate 2000kbit
check browser.cjs relay 2 backup
check policy.cjs n1 active
# Stop only the disposable primary's UDP forwarder. Its control API is still up.
check policy.cjs n2 drain
handover sfu
check browser.cjs sfu 3 backup
docker exec "$prefix-qa" tc -s qdisc show dev eth0
check stats.cjs results
