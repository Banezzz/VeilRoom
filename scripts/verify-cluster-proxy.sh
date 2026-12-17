#!/usr/bin/env bash
# Real TLS, Caddy routing and signed health, confined to a private loopback namespace.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
base=$(mktemp -d)
cid=""
cleanup(){
  if [ -n "$cid" ]; then docker stop -t 1 "$cid" >/dev/null || true;fi
  rm -rf "$base"
}
trap cleanup EXIT
mkdir -p "$base/node/secrets" "$base/release"
cat > "$base/openssl.cnf" <<'CONF'
[req]
distinguished_name=dn
prompt=no
x509_extensions=v3
[dn]
CN=control.example.com
[v3]
subjectAltName=DNS:control.example.com
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
[leaf]
subjectAltName=DNS:control.example.com
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid,issuer
CONF
openssl req -x509 -newkey rsa:2048 -days 1 -nodes -config "$base/openssl.cnf" \
  -keyout "$base/ca.key" -out "$base/ca.pem" 2>/dev/null
openssl req -new -newkey rsa:2048 -nodes -config "$base/openssl.cnf" -keyout "$base/node/secrets/tls.key" -out "$base/csr.pem" 2>/dev/null
openssl x509 -req -in "$base/csr.pem" -CA "$base/ca.pem" -CAkey "$base/ca.key" -CAcreateserial -days 1 -extfile "$base/openssl.cnf" -extensions leaf -out "$base/node/secrets/tls.crt" 2>/dev/null
chmod 444 "$base/ca.pem"
openssl rand -hex 32 > "$base/release/edge_key"
chmod 444 "$base/release/edge_key"
# Verify the exact Compose rendering, including both legacy and high port modes.
python3 -IB - "$base" <<'PY'
from pathlib import Path
import runpy,sys,ssl
base=Path(sys.argv[1])
default_context=ssl.create_default_context
ssl.create_default_context=lambda:default_context(cafile=str(base/"ca.pem"))
m=runpy.run_path("deploy/cluster/node-manager.py")
env={"CONTROL_HOST":"control.example.com", "HTTPS_MODE":"caddy", "ENTRY_ADDRESS":"1.1.1.1",
     "ORIGIN_PRIVATE_ADDR":"local-sfu","TURN_BPS":"6000000","TURN_MAX_BPS":"300000"}
for port in [None,443,41443,8443]:
    folder=base/("out-"+str(port))
    folder.mkdir()
    settings=dict(env)
    if port:settings["CONTROL_PORT"]=str(port)
    cfg=m["stage"](folder,"veilroom-test",settings,{k:"a"*64 for k in m["KEYS"]},base/"node")
    ports={int(p["published"]) for p in cfg["services"]["edge"]["ports"] if p["protocol"]=="tcp"}
    if port in [None,443]:
        assert ports=={80,443,3478,8090}
    else:
        assert ports=={port,3478,8090}
        proxy=cfg["services"]["https"]
        assert proxy["user"]=="1000:1000" and proxy["cap_drop"]==["ALL"] and not proxy.get("cap_add")
        assert not (folder/"source/tls.key").exists()
m["stage_tls"](base/"release",base/"node",env)
try:
    (base/"mismatch").mkdir()
    m["stage_tls"](base/"mismatch",base/"node",dict(env, CONTROL_HOST="other.example.org"))
except m["ssl"].SSLCertVerificationError:
    pass
else:
    raise AssertionError("Certificate mismatch accepted")
print("PASS Compose 443 compatibility, 41443, 8443 and wrong-host refusal")
PY
for variant in default custom example; do
  port=41443
  case "$variant" in
    default) cp deploy/cluster/node-Caddyfile "$base/Caddyfile";;
    custom) port=8443;cp deploy/cluster/node-Caddyfile "$base/Caddyfile";;
    example)
      {
        printf '{\n admin off\n auto_https disable_redirects\n}\n'
        sed -n '/^https:\/\/control.example.com/,$p' deploy/Caddyfile.example
      } >"$base/Caddyfile"
      ;;
  esac
  chmod 444 "$base/Caddyfile"
  extra=""
  if [ "$variant" = custom ];then extra="$port";fi
  cid=$(docker run --rm -d --network none --user 1000:1000 --read-only \
     --tmpfs /config:uid=1000,gid=1000,mode=0700 --tmpfs /data:uid=1000,gid=1000,mode=0700 \
     --cap-drop ALL --security-opt no-new-privileges:true \
     -v "$base/Caddyfile:/etc/caddy/Caddyfile:ro" \
     -v "$base/release/tls.crt:/run/secrets/tls.crt:ro" -v "$base/release/tls.key:/run/secrets/tls.key:ro" \
     -v "$base/release/tls.crt:/etc/veilroom/tls.crt:ro" -v "$base/release/tls.key:/etc/veilroom/tls.key:ro" \
     -e CONTROL_HOST=control.example.com ${extra:+-e CONTROL_PORT="$extra"} caddy:2-alpine)
  docker run --rm -i --network "container:$cid" --user 1000:1000 --read-only --tmpfs /tmp \
     --cap-drop ALL --security-opt no-new-privileges:true -e SSL_CERT_FILE=/cert.pem \
     -v "$PWD/deploy/cluster/node-manager.py:/app/deploy/cluster/manager.py:ro" -v "$base/ca.pem:/cert.pem:ro" \
     -v "$base/release/edge_key:/edge_key:ro" python:3.13-bookworm python3 -IB - "$port" <<'PY'
from http.server import BaseHTTPRequestHandler,HTTPServer
from pathlib import Path
import http.client,hashlib,hmac,json,runpy,socket,sys,threading,time
m=runpy.run_path('/app/deploy/cluster/manager.py')
port=int(sys.argv[1])
folder=Path("/tmp")
(folder/"settings").write_text(json.dumps(dict(CONTROL_HOST="control.example.com", CONTROL_PORT=str(port), ENTRY_ADDRESS="1.1.1.1")))
(folder/"digest").write_text('sample')
(folder/"edge_key").write_bytes(Path("/edge_key").read_bytes())
def sign(data):
    return hmac.digest((folder/"edge_key").read_bytes().strip(),b"veilroom/media-control/v1\n"+data,"sha256").hex()
class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_GET(self):
        self.send_error(405)
    def do_POST(self):
        data=self.rfile.read(int(self.headers['content-length']))
        if self.headers.get('x-veil-mac')!=sign(data):
            self.send_error(403)
            return
        raw=json.dumps(dict(ingress="1.1.1.1",artifact='sample',originArtifact='sample',turn=True,sfu=True,current={'measured':True},exhausted=False,originExhausted=False)).encode()
        self.send_response(200)
        self.send_header('x-veil-response',sign(b'reply:'+json.loads(data)['nonce'].encode()+b':'+raw))
        self.send_header('Content-Length',str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
server=HTTPServer(('127.0.0.1',8090),Handler)
threading.Thread(target=server.serve_forever,daemon=True).start()
# Keep SNI and certificate checks intact. Resolve only this test name to loopback.
original=socket.getaddrinfo
socket.getaddrinfo=lambda host,*a,**kw:original('127.0.0.1' if host=='control.example.com' else host,*a,**kw)
for i in range(30):
    try:
        assert m['health'](folder, public=True)['turn']
        break
    except ConnectionRefusedError:
        if i==29:raise
        time.sleep(.1)
for method,path,status in [('GET','/v1/control',404),('POST','/other',404),('POST','/v1/control',403)]:
    conn=http.client.HTTPSConnection("control.example.com",port,timeout=3)
    conn.request(method,path,b"{}")
    assert conn.getresponse().status==status
    conn.close()
ports={int(row.split()[1].split(':')[1],16) for name in ['/proc/net/tcp','/proc/net/tcp6'] for row in Path(name).read_text().splitlines()[1:] if row.split()[3]=='0A'}
assert port in ports and not ports.intersection({80,443})
print("PASS non-root signed HTTPS and restricted dispatch",port)
PY
  docker stop -t 1 "$cid" >/dev/null
  cid=""
  rm "$base/Caddyfile"
done
