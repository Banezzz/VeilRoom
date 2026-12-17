#!/usr/bin/env bash
# Real Caddy dispatch, confined to the test container's loopback interface.
set -euo pipefail
cd "$(dirname "$0")/.."
for file in deploy/Caddyfile.example deploy/cluster/node-Caddyfile; do
  {
    sed -e 's|^control.example.com {|http://127.0.0.1:18090 {|' \
        -e 's|^room.example.com {|http://127.0.0.1:18080 {|' \
        -e 's|^{$CONTROL_HOST} {|http://127.0.0.1:18090 {|' "$file"
    printf '\nhttp://127.0.0.1:8090 {\n respond "gateway" 200\n}\n'
  } | docker run --rm -i --network none --read-only --tmpfs /tmp \
     --tmpfs /data --tmpfs /config --cap-drop ALL \
     --security-opt no-new-privileges:true --entrypoint sh caddy:2-alpine -ec '
      cat >/tmp/test.Caddyfile
      caddy run --adapter caddyfile --config /tmp/test.Caddyfile >/tmp/proxy.log 2>&1 &
      pid=$!
      for i in $(seq 1 30); do
        if wget -qO- http://127.0.0.1:8090/ >/dev/null 2>&1; then break; fi
        sleep 0.1
      done
      base=http://127.0.0.1:18090
      test "$(wget -qO- --post-data=opaque "$base/v1/control")" = gateway
      wget -SO- "$base/v1/control" 2>&1 | grep -q "404"
      wget -SO- --post-data=opaque "$base/other" 2>&1 | grep -q "404"
      kill "$pid"
    '
  echo "PASS $file proxies POST /v1/control only"
done
