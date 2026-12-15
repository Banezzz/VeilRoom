#!/bin/sh
# Counter-only hooks in a dedicated table. No verdicts, addresses or packet logs.
set -eu
iface=${MEDIA_INTERFACE:-eth0}
case "$iface" in ''|*[!a-zA-Z0-9_.-]*) exit 1;; esac
path=${COUNTER_DIR:-/run/veilroom}
mkdir -p "$path"
if ! nft list table inet veilroom_egress >/dev/null 2>&1; then
nft -f - <<EOF
table inet veilroom_egress {
 counter turn { }
 counter sfu { }
 counter incoming { }
 chain outgoing {
  type filter hook output priority 20; policy accept;
  oifname "$iface" udp sport 3478 counter name turn
  oifname "$iface" tcp sport 3478 counter name turn
  oifname "$iface" udp sport 51000-51126 counter name sfu
 }
 chain incoming_media {
  type filter hook input priority 20; policy accept;
  iifname "$iface" udp dport 3478 counter name incoming
  iifname "$iface" tcp dport 3478 counter name incoming
  iifname "$iface" udp dport 51000-51126 counter name incoming
 }
}
EOF
fi
while :; do
 nft list table inet veilroom_egress | awk '
 $1=="counter" && $3=="{" {key=$2}
 $1=="packets" && $3=="bytes" {data[key]=$4}
 END {if (length(data)!=3) exit 1;print data["turn"],data["sfu"],data["incoming"]}' > "$path/count.tmp"
 chmod 444 "$path/count.tmp"
 mv "$path/count.tmp" "$path/bytes"
 sleep 3
done
