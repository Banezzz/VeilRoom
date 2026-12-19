"""Local, single-host Compose lifecycle. Only signed aggregate health leaves the gateway."""
import fcntl
import hashlib
import hmac
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import ssl
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
KEYS = {"edge_key": "EDGE_KEY_FILE", "origin_key": "ORIGIN_KEY_FILE", "turn_secret": "TURN_SECRET_FILE"}


class Refused(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Refused(reason)


def private(path, directory=False):
    info = path.lstat()
    require(not path.is_symlink() and (path.is_dir() if directory else path.is_file() and info.st_nlink == 1)
            and not info.st_mode & 0o077 and info.st_uid == os.geteuid(),
            f"Expected private, owner-only {path.name}")


def read_package(folder):
    private(folder, True)
    private(folder / "secrets", True)
    private(folder / "node.env")
    env = {}
    for line in (folder / "node.env").read_text().splitlines():
        if not line or line.startswith("#"):
            continue
        k, sep, v = line.partition("=")
        require(sep and k not in env, "Invalid node.env field")
        env[k] = v
    env.setdefault("TURN_MAX_BPS", "300000")
    env.setdefault("HTTPS_MODE", "caddy")
    ranges = {"TURN_BPS": (1, 2147483647), "TURN_MAX_BPS": (1, 2147483647),
              "CAPACITY_MBPS": (1, 100000), "MAX_SESSIONS": (1, 64), "LIMIT_GB": (0, 1000000)}
    # Omit the key on legacy bundles so their existing snapshots still compare equal.
    if "SFU_WORKERS" in env:
        ranges["SFU_WORKERS"] = (1, 4)
    if "CONTROL_PORT" in env:
        ranges["CONTROL_PORT"] = (1, 65535)
    require(set(env) == set(ranges) | {"NODE_ID", "CONTROL_HOST", "ENTRY_ADDRESS",
            "ORIGIN_PRIVATE_ADDR", "HTTPS_MODE"}, "Unexpected or missing node.env fields")
    require(re.fullmatch(r"n[1-9][0-9]{0,3}", env["NODE_ID"]), "Invalid node ID")
    require(env["ORIGIN_PRIVATE_ADDR"] == "local-sfu", "Expected local SFU")
    require(env["HTTPS_MODE"] in ("external", "caddy"), "Unknown HTTPS mode")
    host = env["CONTROL_HOST"]
    require(len(host) <= 253 and "." in host and not host.split(".")[-1].isdigit()
            and all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", part)
                    for part in host.split(".")), "Invalid control hostname")
    ip = ipaddress.IPv4Address(env["ENTRY_ADDRESS"])
    require(ip.is_global and not ip.is_multicast, "Expected a publicly routable IPv4 address")
    for k, (low, high) in ranges.items():
        require(re.fullmatch(r"0|[1-9][0-9]{0,9}", env[k]) and low <= int(env[k]) <= high,
                f"Invalid {k}")
    require(int(env["TURN_BPS"]) >= int(env["TURN_MAX_BPS"]), "Allocation exceeds bandwidth pool")
    port = int(env.get("CONTROL_PORT", 443))
    require(port == 443 or (port >= 1024 and port not in {3478, 8090, 8091}
            and not 51000 <= port <= 51127 and not 52000 <= port <= 52127),
            "Reserved or privileged control port")
    keys = {}
    for name in KEYS:
        path = folder / "secrets" / name
        private(path)
        key = path.read_text().strip()
        require(re.fullmatch("[0-9a-f]{64}", key), f"Invalid {name}")
        keys[name] = key
    require(len(set(keys.values())) == len(KEYS), "Reuse of node secrets")
    return env, keys


def docker(*args, env=None):
    # Never allow an inherited Compose project, remote host or env file to redirect an operation.
    variables = {k: v for k, v in os.environ.items() if not k.startswith("COMPOSE_")}
    variables.update(env or {})
    result = subprocess.run(["docker", *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, env=variables, text=True)
    require(not result.returncode, "Docker operation failed: " + args[0])
    return result.stdout.strip()


def stage_tls(folder, package, settings):
    # Same projection as Compose secrets. The container is not privileged to read
    # owner-only files. Keep both release copies outside the Docker build context.
    for name, var in [("tls.crt", "CONTROL_TLS_CERT"), ("tls.key", "CONTROL_TLS_KEY")]:
        source = package / "secrets" / name
        require(source.is_file(), f"Missing secrets/{name} for high-port Caddy")
        private(source)
        require(0 < source.stat().st_size <= 131072, "Invalid TLS material")
        copy = folder / name
        shutil.copyfile(source, copy)
        copy.chmod(0o444)
        settings[var] = str(copy)
    # Fail before draining an existing service if the replacement certificate
    # is expired, doesn't cover the control hostname or has the wrong key.
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(folder / "tls.crt", folder / "tls.key", password=b"")
    inbound, outbound = ssl.MemoryBIO(), ssl.MemoryBIO()
    peer = server.wrap_bio(inbound, outbound, server_side=True)
    send, receive = ssl.MemoryBIO(), ssl.MemoryBIO()
    client = ssl.create_default_context().wrap_bio(receive, send, server_hostname=settings["CONTROL_HOST"])
    for _ in range(8):
        try:
            client.do_handshake()
            return
        except ssl.SSLWantReadError:
            inbound.write(send.read())
        try:
            peer.do_handshake()
        except ssl.SSLWantReadError:
            pass
        receive.write(outbound.read())
    raise Refused("TLS certificate preflight failed")


def stage(folder, project, env, keys, package):
    # This allowlist is the entire Docker build context, even when the checkout is dirty.
    src = folder / "source"
    for name in ["deploy/edge.yml", "deploy/local-sfu.yml", "deploy/Meter.Dockerfile",
                 "deploy/turn.sh", "deploy/udp.sh", "deploy/meter.sh", "media/Dockerfile",
                 "media/package.json", "media/package-lock.json", "shared/media-gateway.js",
                 *["media/" + f.name for f in (ROOT / "media").glob("*.mjs")]]:
        dst = src / name
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / name, dst)
        dst.chmod(0o644)
    legacy = env.get("CONTROL_PORT", "443") == "443"
    prefix = "node-legacy" if legacy else "node"
    for name in [prefix + "-https.yml", prefix + "-Caddyfile"]:
        dst = src / "deploy" / name
        shutil.copyfile(ROOT / "deploy" / "cluster" / name, dst)
        dst.chmod(0o644)
    settings = env.copy()
    settings.setdefault("SFU_WORKERS", "auto")
    for name, var in KEYS.items():
        # Bind mounts preserve host mode. The release directory is accessible only to the owner.
        path = folder / name
        path.write_text(keys[name] + "\n")
        path.chmod(0o444)
        settings[var] = str(path)
    files = ["edge.yml", "local-sfu.yml"]
    if env["HTTPS_MODE"] == "caddy":
        if not legacy:
            try:
                stage_tls(folder, package, settings)
            except ssl.SSLError as exc:
                raise Refused("Check the certificate hostname, chain, expiry and matching PEM key") from exc
        files.append(prefix + "-https.yml")
    flags = [arg for f in files for arg in ("-f", str(src / "deploy" / f))]
    cfg = json.loads(docker("compose", "--env-file", "/dev/null", "-p", project, *flags,
                            "config", "--format", "json", env=settings))
    digest = re.search(r"MEDIA_DIGEST = '([a-f0-9]{64})'", (ROOT / "shared/media-release.js").read_text())
    require(digest, "Missing media release digest")
    (folder / "digest").write_text(digest[1])
    (folder / "settings").write_text(json.dumps(env))
    return cfg


def build(folder, project, cfg):
    for name, service in cfg["services"].items():
        # Keep immutable local tags for rollback, including mutable upstream image names.
        target = f"{project}-{name}:{folder.name}"
        # Compose can serialize ulimits.core=0 as an empty object. Keep the explicit zero.
        service["ulimits"] = {"core": 0}
        if "build" in service:
            build = service.pop("build")
            docker("build", "-t", target, "-f", str(folder / "source" / build["dockerfile"]),
                   str(folder / "source"))
        else:
            image = service["image"]
            if not docker("image", "ls", "-q", image):
                docker("pull", image)
            docker("tag", image, target)
        service["image"] = target
    (folder / "compose.json").write_text(json.dumps(cfg))
    compose(folder, "config", "--quiet")


def compose(folder, *args):
    return docker("compose", "--env-file", "/dev/null", "-p", PROJECT,
                  "-f", str(folder / "compose.json"), *args)


def health(folder, payload=None, public=False):
    env = json.loads((folder / "settings").read_text())
    nonce = secrets.token_hex(16)
    message = json.dumps({"ts": int(time.time() * 1000), "nonce": nonce,
                          "payload": payload or {"op": "health"}}, separators=(",", ":"))
    key = (folder / "edge_key").read_bytes().strip()

    def sign(data):
        return hmac.digest(key, b"veilroom/media-control/v1\n" + data, "sha256").hex()

    conn = (http.client.HTTPSConnection(env["CONTROL_HOST"], int(env.get("CONTROL_PORT", 443)), timeout=6) if public else
            http.client.HTTPConnection("127.0.0.1", 8090, timeout=5))
    try:
        conn.request("POST", "/v1/control", message,
                     {"Content-Type": "application/json", "x-veil-mac": sign(message.encode())})
        response = conn.getresponse()
        require(response.status == 200, "Control request failed")
        body = response.read(1048577)
        require(len(body) <= 1048576, "Oversized response")
        if payload:
            return
        expected = sign(b"reply:" + nonce.encode() + b":" + body)
        require(hmac.compare_digest(expected, response.getheader("x-veil-response", "")),
                "Unsigned control response")
        report = json.loads(body)
        digest = (folder / "digest").read_text()
        require(report["ingress"] == env["ENTRY_ADDRESS"] and report["artifact"] == digest
                and report["originArtifact"] == digest, "Address or media release mismatch")
        require(report["turn"] and report["sfu"] and report["current"]["measured"]
                and not report["exhausted"] and not report["originExhausted"], "Node not ready")
        return report
    finally:
        conn.close()


def ready(folder):
    public = json.loads((folder / "settings").read_text())["HTTPS_MODE"] == "caddy"
    for attempt in range(25 if public else 12):
        try:
            local = health(folder)
            return health(folder, public=True) if public else local
        except (Refused, OSError, http.client.HTTPException):
            time.sleep(2)
    raise Refused("Health check failed. Check DNS, TLS, networking, counters and release digest")


def report(folder, status):
    print(f"{PROJECT}: state={status['state']} TURN=ok SFU=ok metering=ok "
          f"capacity={status['capacity']}Mbps sessions={status['sessions']} "
          f"release={folder.name} digest={status['artifact']}")


def idle(folder, drained=False):
    r = health(folder)
    require(r["state"] != "off" and not any((r["people"], r["sessions"], r["turnLeases"],
            r["rooms"], r["bridge"]["incoming"], r["bridge"]["outgoing"])),
            "Active media, outstanding leases or disabled node. Try again when idle")
    if drained:
        require(r["maintenance"] and r["state"] == "drain", "Maintenance not confirmed")
    sockets = compose(folder, "exec", "-T", "edge", "cat", "/proc/net/udp", "/proc/net/udp6")
    require(sockets.count("local_address") == 2, "Cannot inspect active relay allocations")
    for row in sockets.splitlines():
        if "local_address" in row:
            continue
        port = int(row.split()[1].rsplit(":", 1)[1], 16)
        require(not 52000 <= port <= 52127, "TURN allocation present")
    return r


def maintenance(folder, enabled):
    health(folder, {"op": "maintenance", "enabled": enabled})


def start(folder, replace):
    # The meter, UDP forwarder, TURN and Caddy share the edge network namespace.
    compose(folder, "up", "-d", "--pull", "never", "--no-build",
            "--force-recreate" if replace else "--no-recreate")
    status = ready(folder)
    if replace:
        require(status["maintenance"] and status["state"] == "drain", "Lost persisted policy")
    return status


def select(runtime, current, previous=None):
    data = {"current": current.name, "previous": previous.name if previous else None}
    tmp = runtime / "active.tmp"
    tmp.write_text(json.dumps(data))
    tmp.replace(runtime / "active.json")


def switch(runtime, current, target):
    prior = idle(current)
    changed = not prior["maintenance"]
    if changed:
        maintenance(current, True)
    try:
        for _ in range(3):
            time.sleep(2)
            idle(current, True)
        # For manual disaster recovery only. Never rewind usage counters on a normal rollback.
        state = compose(current, "exec", "-T", "edge", "cat", "/var/lib/veilroom/state.json")
        require(json.loads(state)["maintenance"], "Cannot back up drained state")
        (current / ("state-" + secrets.token_hex(6) + ".json")).write_text(state)
    except Exception:
        if changed:
            maintenance(current, False)
        raise
    try:
        start(target, True)
        select(runtime, target, current)
    except Exception:
        print("Switch failed. Restoring previous release.", file=sys.stderr)
        start(current, True)
        if changed:
            maintenance(current, False)
        raise
    if changed:
        maintenance(target, False)
    final = ready(target)
    require(final["maintenance"] == prior["maintenance"] and final["state"] == prior["state"],
            "Check admission state")
    report(target, final)


def release(runtime, name):
    require(isinstance(name, str) and re.fullmatch(r"r[0-9a-f]{16}", name), "No matching release")
    location = runtime / name
    private(location, True)
    return location


def render_unit(folder, system):
    require(re.fullmatch(r"/[a-zA-Z0-9._/-]+", str(folder)), "Use a simple absolute service path")
    dependency = "Requires=docker.service\nAfter=docker.service network-online.target" if system else "After=docker.service"
    target = "multi-user.target" if system else "default.target"
    hardening = "ProtectSystem=strict\nProtectHome=read-only\nPrivateTmp=yes" if system else ""
    return f"""# VeilRoom managed node
[Unit]
Description=VeilRoom {PROJECT} local media services
{dependency}

[Service]
Type=oneshot
RemainAfterExit=yes
Restart=on-failure
RestartSec=30
TimeoutStartSec=300
UMask=0077
NoNewPrivileges=yes
LimitCORE=0
{hardening}
ExecStart=/usr/bin/python3 -IB {folder}/.runtime/boot.py boot {folder}

[Install]
WantedBy={target}
"""


def register(folder, system):
    require(sys.platform == "linux" and Path("/usr/bin/python3").is_file(), "Linux systemd required")
    if system:
        for p in folder.parents:
            require(p.stat().st_uid == 0 and not p.stat().st_mode & 0o022, "Unsafe system unit parent")
        unit_dir = Path("/etc/systemd/system")
    else:
        import pwd
        user = pwd.getpwuid(os.getuid())
        linger = subprocess.check_output(["loginctl", "show-user", user.pw_name, "-p", "Linger", "--value"])
        require(linger.strip() == b"yes", "Ask the host administrator to enable linger for this user")
        unit_dir = Path(user.pw_dir) / ".config/systemd/user"
    unit = render_unit(folder, system)
    unit_dir.mkdir(parents=True, exist_ok=True)
    path = unit_dir / (PROJECT + ".service")
    require(not path.is_symlink() and (not path.exists() or path.read_text() == unit),
            "Existing systemd unit differs. Review and back it up manually")
    runtime = folder / ".runtime"
    startup = runtime / "boot.py"
    if startup.exists():
        private(startup)
        shutil.copyfile(startup, runtime / ("boot-" + secrets.token_hex(6) + ".py"))
    with tempfile.NamedTemporaryFile(dir=runtime, delete=False) as tmp:
        tmp.write(Path(__file__).read_bytes())
    Path(tmp.name).replace(startup)
    if not path.exists():
        with path.open("x") as out:
            out.write(unit)
        path.chmod(0o644)
    cmd = ["systemctl"] + ([] if system else ["--user"])
    # The compose restart policy supervises individual containers. No ExecStop
    # tears down live meetings on daemon-reload or unit disable.
    subprocess.run(cmd + ["daemon-reload"], check=True)
    subprocess.run(cmd + ["enable", "--now", path.name], check=True)
    print(f"Enabled {path.name}. Access to a rootful Docker socket is root-equivalent.")


def main():
    global PROJECT
    require(len(sys.argv) == 3 and sys.argv[1] in ("check", "status", "install", "upgrade", "rollback", "unit-user", "unit-system", "boot"),
            "Usage: node.sh check|status|install|upgrade|rollback|unit-user|unit-system /path/to/n1")
    action = sys.argv[1]
    if action.startswith("unit-"):
        require((action == "unit-system") == (os.geteuid() == 0),
                "System units require root; user units require a non-root owner")
    requested = Path(sys.argv[2])
    require(not requested.is_symlink(), "Node package cannot be a symlink")
    folder = requested.resolve(strict=True)
    if action == "boot":
        require(Path(__file__).resolve() == folder / ".runtime/boot.py", "Not a managed boot script")
    else:
        require(ROOT != folder and ROOT not in folder.parents, "Keep node secrets outside the source tree")
    require(not re.search(r"[:$\\\n\r]", str(folder)), "Unsupported path")
    env, keys = read_package(folder)
    PROJECT = "veilroom-" + env["NODE_ID"]
    require(not os.environ.get("DOCKER_HOST") and
            docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}").startswith("unix://"),
            "Select a local Docker context and unset DOCKER_HOST")
    require(docker("info", "--format", "{{.OSType}}") == "linux", "Linux containers required")
    if action == "check":
        with tempfile.TemporaryDirectory(prefix="vr-check-") as temp:
            stage(Path(temp), PROJECT, env, keys, folder)
        print(f"{PROJECT}: package and Compose validation passed (no deployment)")
        return
    runtime = folder / ".runtime"
    if action == "install":
        runtime.mkdir(exist_ok=True)
    private(runtime, True)
    daemon = docker("info", "--format", "{{.ID}}")
    require(re.fullmatch(r"[A-Za-z0-9:-]{16,128}", daemon), "Cannot identify local Docker engine")
    with (runtime / "lock").open("r" if action == "boot" else "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        active = runtime / "active.json"
        if active.exists() or active.is_symlink():
            private(active)
            private(runtime / "daemon")
            require((runtime / "daemon").read_text() == daemon,
                    "Different Docker engine. Select the original local context")
        selected = json.loads(active.read_text()) if active.exists() else {}
        current = release(runtime, selected["current"]) if selected else None
        if current:
            require(json.loads((current / "settings").read_text()) == env and
                    all((current / k).read_text().strip() == v for k, v in keys.items()),
                    "Package changed. Restore the original node bundle before managing this release")
            spec = json.loads((current / "compose.json").read_text())
            require(spec["name"] == PROJECT and Path(spec["secrets"]["edge_key"]["file"]) == current / "edge_key",
                    "Node package moved or project identity changed")
        if action == "boot":
            require(current, "Missing installed release")
            report(current, start(current, False))
            return
        if action.startswith("unit-"):
            require(current, "Run install first")
            ready(current)
            fcntl.flock(lock, fcntl.LOCK_UN)
            register(folder, action == "unit-system")
            return
        if action == "install":
            if current:
                report(current, start(current, False))
                return
            selector = "label=com.docker.compose.project=" + PROJECT
            require(not docker("ps", "-aq", "--filter", selector) and
                    not docker("volume", "ls", "-q", "--filter", selector),
                    "Existing Compose project detected. Use its original node package")
        else:
            require(current, "No installed release")
            if action == "status":
                report(current, ready(current))
                return
            idle(current)
        if action == "rollback":
            target = release(runtime, selected.get("previous"))
        else:
            target = runtime / ("r" + secrets.token_hex(8))
            target.mkdir()
            cfg = stage(target, PROJECT, env, keys, folder)
            build(target, PROJECT, cfg)
        if current:
            switch(runtime, current, target)
        else:
            if not (runtime / "daemon").exists():
                with (runtime / "daemon").open("x") as output:
                    output.write(daemon)
            private(runtime / "daemon")
            require((runtime / "daemon").read_text() == daemon, "Docker engine changed during installation")
            select(runtime, target)
            report(target, start(target, False))


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except Refused as error:
        sys.exit(str(error))
    except (OSError, ValueError, KeyError, IndexError, TypeError, subprocess.CalledProcessError, http.client.HTTPException) as error:
        sys.exit("Node operation failed (" + type(error).__name__ + "). Check bundle, lock and Docker access")
