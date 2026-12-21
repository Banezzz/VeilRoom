#!/usr/bin/env bash
# Real WebRTC clients and three disposable self-hosted gateways. No host ports,
# production addresses, persistent profiles, or existing Docker volumes.
set -euo pipefail
cd "$(dirname "$0")/.."
poolBps=6000000 maxBps=300000 hold=5500 people=16 sessions=48 workers=2 failures=2 standby=1 rich=0 expected= grid=1
usage(){
  echo 'Usage: bash scripts/verify-capacity.sh [--people 3|10|16] [--sessions 32|48|64] [--workers 1..4] [--hold-ms 5500..30000] [--failures 0..2] [--standbys 0..2] [--no-standby] [--rich] [--no-grid] [--turn-bps N] [--turn-max-bps N]'
}
while (($#)); do
  case "$1" in
    --turn-bps) poolBps=$2; shift;;
    --turn-max-bps) maxBps=$2; shift;;
    --people) people=$2; shift;;
    --sessions) sessions=$2; shift;;
    --hold-ms) hold=$2; shift;;
    --workers) workers=$2; shift;;
    --failures) failures=$2; shift;;
    --standbys) expected=$2; shift;;
    --no-standby) standby=0;;
    --rich) rich=1;;
    --no-grid) grid=0;;
    -h|--help) usage; exit 0;;
    *) usage >&2; exit 2;;
  esac
  shift
done
[[ "$people" =~ ^(3|10|16)$ && "$sessions" =~ ^(32|48|64)$ && "$workers" =~ ^[1-4]$ && "$failures" =~ ^[0-2]$ ]] || { usage >&2; exit 2; }
[[ "$hold" =~ ^[1-9][0-9]{3,4}$ ]] && ((hold >= 5500 && hold <= 30000)) || { usage >&2; exit 2; }
for rate in "$poolBps" "$maxBps";do
  [[ "$rate" =~ ^[1-9][0-9]{0,9}$ ]] && ((rate <= 2147483647)) || { usage >&2; exit 2; }
done
((maxBps <= poolBps)) || { usage >&2; exit 2; }
if [[ -z "$expected" ]];then
  expected=2
  if ((people == 16 && sessions == 48));then expected=1;fi
  if ((!standby || 2*people > sessions*3/4));then expected=0;fi
fi
[[ "$expected" =~ ^[0-2]$ ]] && ((standby || !expected)) || { usage >&2; exit 2; }

prefix="veil-capacity-$(openssl rand -hex 8)"
owned(){
  [[ $(docker inspect --format '{{index .Config.Labels "vr.task"}}' "$prefix-$1" 2>/dev/null) == "$prefix" ]]
}
cleanup(){
  trap - EXIT INT TERM
  local id
  for id in qa web udp1 udp2 udp3 turn1 turn2 turn3 meter1 meter2 meter3 origin1 origin2 origin3 edge1 edge2 edge3;do
    if owned "$id";then docker rm -f "$prefix-$id" >/dev/null;fi
  done
  for id in front back1 back2 back3;do
    if [[ $(docker network inspect --format '{{index .Labels "vr.task"}}' "$prefix-$id" 2>/dev/null) == "$prefix" ]];then
      docker network rm "$prefix-$id" >/dev/null
    fi
  done
  for id in 1 2 3;do
    if [[ $(docker volume inspect --format '{{index .Labels "vr.task"}}' "$prefix-count$id" 2>/dev/null) == "$prefix" ]];then
      docker volume rm "$prefix-count$id" >/dev/null
    fi
  done
  for id in browser web media meter;do
    if docker image inspect "$prefix-$id" >/dev/null 2>&1;then docker image rm "$prefix-$id" >/dev/null;fi
  done
}
trap cleanup EXIT
trap 'exit 130' INT TERM
docker build -q -t "$prefix-meter" -f deploy/Meter.Dockerfile .
docker build -q -t "$prefix-media" -f media/Dockerfile .
docker build -q -t "$prefix-web" --build-arg MEDIA_BUILD=managed .
docker build -q -t "$prefix-browser" -f deploy/Browser.Dockerfile .
for net in front back1 back2 back3;do
  docker network create --internal --label "vr.task=$prefix" "$prefix-$net" >/dev/null
done
launch(){
  local id=$1
  shift
  docker run --rm -d --name "$prefix-$id" --label "vr.task=$prefix" --log-driver none \
    --tmpfs /tmp:rw,nosuid,mode=1777 --tmpfs /run/secrets:rw,nosuid,mode=755 \
    --entrypoint sh "$@" -c 'sleep 1200' >/dev/null
}
put(){
  docker exec -i -u 0 "$prefix-$1" sh -c "cat >$2; chmod 444 $2"
}
secret(){ printf %s "$3" |put "$1" "/run/secrets/$2"; }
launch web --network "$prefix-front" "$prefix-web"
launch qa --network "container:$prefix-web" --shm-size=1g "$prefix-browser"
pool=""
for i in 1 2 3;do
  docker volume create --label "vr.task=$prefix" "$prefix-count$i" >/dev/null
  launch "origin$i" --network "$prefix-back$i" "$prefix-media"
  launch "edge$i" -v "$prefix-count$i:/run/veilroom:ro" --network "$prefix-front" --network-alias "media-edge-$i" "$prefix-media"
  docker network connect "$prefix-back$i" "$prefix-edge$i"
  docker run --rm -d --name "$prefix-meter$i" --label "vr.task=$prefix" --network "container:$prefix-edge$i" \
    -v "$prefix-count$i:/run/veilroom" --cap-drop ALL --cap-add NET_ADMIN --security-opt no-new-privileges:true "$prefix-meter" >/dev/null
  launch "turn$i" --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges:true --network "container:$prefix-edge$i" coturn/coturn:4.7.0
  launch "udp$i" --network "container:$prefix-edge$i" nginx:alpine
  front=$(docker inspect "$prefix-edge$i" --format "{{(index .NetworkSettings.Networks \"$prefix-front\").IPAddress}}")
  back=$(docker inspect "$prefix-origin$i" --format "{{(index .NetworkSettings.Networks \"$prefix-back$i\").IPAddress}}")
  entries[$i]=$front
  origins[$i]=$back
  key=$(openssl rand -hex 32)
  turn=$(openssl rand -hex 32)
  edge=$(openssl rand -hex 32)
  secret "origin$i" key "$key"
  secret "edge$i" key "$key"
  secret "edge$i" turn "$turn"
  secret "turn$i" turn_secret "$turn"
  secret "edge$i" edge "$edge"
  pool="${pool}${pool:+,}{\"id\":\"n$i\",\"control\":\"http://media-edge-$i:8090\",\"ingress\":\"$front\",\"key\":\"$edge\",\"probe\":true,\"turn\":true,\"sfu\":true}"
  put "udp$i" /tmp/udp.sh <deploy/udp.sh
  put "turn$i" /tmp/turn.sh <deploy/turn.sh
  docker exec -d -e MEDIA_LAB=1 -e SFU_WORKERS="$workers" -e ENTRY_ADDRESS="$front" -e PRIVATE_BIND="$back" -e ORIGIN_KEY_FILE=/run/secrets/key "$prefix-origin$i" node media/origin.mjs
  docker exec -d -e ORIGIN_PRIVATE_ADDR="$back" "$prefix-udp$i" sh /tmp/udp.sh
  docker exec -d -e ENTRY_ADDRESS="$front" -e TURN_BPS="$poolBps" -e TURN_MAX_BPS="$maxBps" "$prefix-turn$i" sh /tmp/turn.sh
  docker exec -d -e TURN_BPS="$poolBps" -e TURN_MAX_BPS="$maxBps" -e MAX_SESSIONS="$sessions" -e CAPACITY_MBPS=150 -e ENTRY_ADDRESS="$front" -e ORIGIN_CONTROL="http://$back:8091" -e CONTROL_BIND=0.0.0.0 \
    -e ORIGIN_KEY_FILE=/run/secrets/key -e EDGE_KEY_FILE=/run/secrets/edge -e TURN_SECRET_FILE=/run/secrets/turn "$prefix-edge$i" node media/edge.mjs
  put "edge$i" /opt/veilroom/count.mjs < tests/capacity/count.mjs
done
printf '%s\n' "${entries[@]}" |put qa /tmp/lab-net
secret web tickets "$(openssl rand -hex 32)"
secret web operator "$(openssl rand -hex 32)"
secret web pool "[$pool]"
docker exec -d -e MEDIA_PROVIDER=self-hosted -e PUBLIC_ORIGIN=http://localhost -e CALL_HOST_ACCESS=public \
  -e MEDIA_TICKET_KEY_FILE=/run/secrets/tickets -e CALL_USAGE_CODE_FILE=/run/secrets/operator -e MEDIA_NODES_FILE=/run/secrets/pool "$prefix-web" node /app/server/server.js
docker exec "$prefix-web" nginx
for file in tests/capacity/*.cjs;do put qa "/qa/${file##*/}" < "$file";done
sleep 2
echo "Capacity test people=$people sessions=$sessions workers=$workers failures=$failures standbys>=$expected rich=$rich grid=$grid hold=$hold"
docker exec -u nobody -e HOME=/tmp "$prefix-qa" node capacity.cjs "$people" "$failures" "$standby" "$expected" "$rich" "$grid" "$hold" &
pid=$!
# Cut the selected disposable gateway only. Stopping its UDP forwarder
# makes media and its end-to-end health probe fail together. The independent
# signed control channel remains available for teardown.
for ((k=1;k<=failures;k++));do
  while kill -0 "$pid" 2>/dev/null;do
    if target=$(docker exec "$prefix-qa" cat "/tmp/cut-$k" 2>/dev/null);then
      [[ "$target" =~ ^[123]$ ]] && owned "udp$target" || exit 1
      # PID 1 is a placeholder sleep. Terminate the disposable network
      # namespace immediately instead of billing its stop grace to WebRTC.
      docker kill "$prefix-udp$target" >/dev/null
      docker exec "$prefix-qa" touch "/tmp/down-$k"
      break
    fi
    sleep 0.1
  done
done
result=0
wait "$pid" || result=$?
# Query the private origins even when a dead ingress would report zero seats.
for i in 1 2 3;do
  docker exec "$prefix-edge$i" node count.mjs "$i" "${origins[$i]}" "$sessions" || result=1
done
exit "$result"
