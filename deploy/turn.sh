#!/bin/sh
set -eu
umask 077
case "$ENTRY_ADDRESS" in *[!0-9.]*|'') exit 1 ;; esac
TURN_MAX_BPS=${TURN_MAX_BPS:-300000}
for rate in "$TURN_BPS" "$TURN_MAX_BPS"; do
  case "$rate" in *[!0-9]*|''|0*) exit 1 ;; esac
  test "${#rate}" -le 10 && test "$rate" -le 2147483647 || exit 1
done
test "$TURN_MAX_BPS" -le "$TURN_BPS" || exit 1
secret=$(cat /run/secrets/turn_secret)
test "${#secret}" = 64
case "$secret" in *[!a-f0-9]*) exit 1 ;; esac
local_ip=$(hostname -i | awk '{print $1}')
cat >/tmp/turn.conf <<EOF
listening-ip=127.0.0.1
listening-ip=$local_ip
relay-ip=$local_ip
external-ip=$ENTRY_ADDRESS/$local_ip
listening-port=3478
min-port=52000
max-port=52127
pidfile=/tmp/turn.pid
userdb=/tmp/turn.sqlite
realm=veilroom
fingerprint
use-auth-secret
static-auth-secret=$secret
no-cli
no-tls
no-dtls
no-tcp-relay
no-multicast-peers
no-software-attribute
denied-peer-ip=0.0.0.0-255.255.255.255
denied-peer-ip=::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
allowed-peer-ip=$ENTRY_ADDRESS
total-quota=96
user-quota=8
bps-capacity=$TURN_BPS
max-bps=$TURN_MAX_BPS
max-allocate-lifetime=600
relay-threads=2
no-stdout-log
simple-log
log-file=/dev/null
EOF
exec turnserver -c /tmp/turn.conf
