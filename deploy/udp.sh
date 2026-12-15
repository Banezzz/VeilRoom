#!/bin/sh
set -eu
case "$ORIGIN_PRIVATE_ADDR" in
  local-sfu) ;;
  *[!0-9.]*|'') exit 1 ;;
esac
cat >/tmp/nginx.conf <<EOF
pid /tmp/nginx.pid;
error_log /dev/null;
worker_processes 1;
events { worker_connections 2048; }
stream {
  resolver 127.0.0.11 valid=5s ipv6=off;
  server {
    listen 51000-51127 udp reuseport;
    proxy_timeout 90s;
    proxy_pass $ORIGIN_PRIVATE_ADDR:\$server_port;
  }
}
EOF
exec nginx -c /tmp/nginx.conf -g 'daemon off;'
