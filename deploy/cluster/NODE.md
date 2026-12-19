# Single-host media node

Use a dedicated Linux host with its own public IPv4 address, Docker Engine, Compose v2, Bash and Python 3.9 or newer at `/usr/bin/python3`. The manager uses a local Unix Docker socket. Unset `DOCKER_HOST` and select the correct local Docker context. Docker access on a rootful daemon is equivalent to host root, even from a user unit. Prefer a dedicated unprivileged account and a rootless daemon where networking, port forwarding and nftables have been tested. Rootless installations may require an external reverse proxy for low ports.

Use a trusted release checkout on each machine. Transfer only that machine's generated node directory over a secure channel. Keep it outside the checkout, at a permanent path, owned by the account running the commands. Use mode 0700 for the directory and `secrets/`, and 0600 for `node.env` and each secret. Keep every parent directory under trusted control. Use the original directory and regular, single-link files. The manager parses literal settings and never sources the file as shell code.

## SFU capacity

New packages default to 48 slots. Set inventory `sfuWorkers` to 1–4 or omit it to select by CPU. The Compose ceiling is four cores and 2 GiB. Each active and standby video seat usually takes two slots, and issued TURN credentials also consume capacity. An existing policy survives upgrades and rollbacks. Preserve the installed package, record the previous live limit and adjust it separately in the operator panel. Test both 48 and 64 slots under sustained media load before selecting a larger limit.

## Control port and TLS

Point the control hostname directly at the host. Allow TCP on the configured control port, TCP/UDP 3478, UDP 51000–51126 and UDP 52000–52127. Keep 8090 on loopback and 8091 and UDP 51127 private. Check for conflicts with existing listeners, firewall rules and the host's ephemeral port allocator. The manager leaves firewall rules and kernel settings unchanged.

New packages explicitly set `CONTROL_PORT=41443`. Choose a port from 1024–65535 excluding 3478, 8090, 8091, 51000–51127 and 52000–52127. The control URL in the controller inventory must include this port. Use a DNS-only hostname with direct HTTPS reachability from the controller and peer nodes. The end-user chat site keeps its existing URL.

- **External proxy.** For `HTTPS_MODE=external`, serve HTTPS on the selected public port and forward only POST /v1/control to 127.0.0.1:8090. Disable request logging, buffering and caching for this endpoint. Allow long streams and reject other requests. See [the Caddy example](../Caddyfile.example). Local status checks the signed loopback service. Verify public TLS separately from the controller.
- **Bundled Caddy on a high port.** For `HTTPS_MODE=caddy`, provision a trusted certificate chain in `secrets/tls.crt` and matching unencrypted PEM private key in `secrets/tls.key` on that host. Use regular files, mode 0600, under the node owner's private directory. A DNS-01 certificate can be issued elsewhere without granting DNS administration to the node. The manager checks the certificate and hostname before switching. The proxy runs without bind capabilities as UID 1000, with read-only certificate mounts, no automatic issuance, and no HTTP redirect listener. Only the selected HTTPS port is published for control. It must be reachable from the node itself as well as peers. For renewal replace both source files securely, run check, then upgrade while idle. Installed releases keep their own certificate copies. Verify the previous certificate remains valid before rollback.
- **Legacy compatibility.** Packages without `CONTROL_PORT` retain 443, including old boot and rollback snapshots. Explicit 443 also uses this legacy path. Bundled Caddy in this mode still needs TCP 80 and 443 for automatic certificates. Keep the same port and HTTPS mode for an installed node. Coordinate changes with the controller separately and avoid overwriting installed node settings.

## Installation

From the release root, replace the example path with the private node directory.

```bash
node_dir="$HOME/veilroom/n1"
bash deploy/cluster/node.sh check "$node_dir"
bash deploy/cluster/node.sh install "$node_dir"
bash deploy/cluster/node.sh status "$node_dir"
```

Check validates local Docker access and the Compose configuration without launching services. Install builds an allowlisted source tree without credentials. Each release keeps dedicated image tags, Compose configuration and secret mounts under the owner-only `.runtime/` directory. Never publish, move or commit this directory. Bind-mounted copies must be readable by non-root processes inside the containers. Their enclosing directories restrict host access. Repeating install starts missing services without replacing existing containers. Status verifies signed gateway and SFU fingerprints, TURN and metering. For built-in HTTPS it also verifies the public certificate and signed endpoint. Verify actual relay and media reachability from another network before admitting users.

## Boot registration

The containers use `restart: unless-stopped`. For additional boot reconciliation choose exactly one of the following after installation. Each generated service runs a local bootstrap copy using the selected release. It uses `Type=oneshot`, `RemainAfterExit=yes` and retries failed starts. Docker supervises the running containers. Stopping the unit alone does not tear down calls. The manager never invokes sudo or grants privileges.

An `active (exited)` unit means that startup reconciliation and its signed health check succeeded. To check current health, use `bash deploy/cluster/node.sh status "$node_dir"`. The manager refuses to start a package on a different Docker engine. Choose the same local context for interactive and systemd sessions. Keep the Docker engine and its state through reboots. A new engine requires a new installation and a deliberate state migration.

All deployed containers have logging disabled, core dumps disabled, and equal Docker memory and combined memory/swap budgets. These settings require kernel support. Check actual swap controls on the host before service, particularly with rootless Docker. Legacy Caddy persists certificate state. High-port Caddy reads the certificate from the selected release. The manager keeps operational configuration, release metadata and aggregate counters; systemd can journal aggregate health and startup errors.

For a non-root account with an existing user manager, Docker access and lingering enabled by the host administrator, use:

```bash
bash deploy/cluster/node.sh unit-user "$node_dir"
systemctl --user status veilroom-n1.service
```

For a system unit an administrator must run the installation and registration as root from a trusted, administrator-controlled checkout. The node package must be root-owned with root-owned parents that others cannot write. Use a permanent path such as `/opt/veilroom/n1`. Only root can register in `/etc/systemd/system`.

```bash
node_dir=/opt/veilroom/n1
bash deploy/cluster/node.sh unit-system "$node_dir"
systemctl status veilroom-n1.service
```

Both commands register and enable the unit immediately. A differing existing unit is left untouched. Repeat registration after upgrading the management script. For removal disable the corresponding unit with the same systemctl scope. Do not delete the runtime directory or named volumes.

## Upgrade or rollback

Schedule one node at a time. Verify spare capacity on another node. For a single host schedule a maintenance window. Use an independent trusted checkout of the new release, keeping the same package and Docker context. Save a private backup of the package and volumes before upgrades.

```bash
bash deploy/cluster/node.sh upgrade "$node_dir"
bash deploy/cluster/node.sh status "$node_dir"
```

The manager refuses updates with active calls, relay allocations, outstanding TURN credentials or active bridges. It rechecks after draining, saves a state snapshot and switches services sharing the same network namespace together. Existing counter and certificate volumes stay in place. Initial limits in `node.env` apply only to a fresh state volume. Change live admission settings via the authenticated operator panel. Do not edit the installed package to rotate keys or migrate hosts.

On a failed switch it attempts to reinstall the previous local release. If recovery fails, leave the node drained and inspect the local Docker state, health and saved configuration before intervention. When the active release is healthy and idle, this command switches back to the saved previous release:

```bash
bash deploy/cluster/node.sh rollback "$node_dir"
bash deploy/cluster/node.sh status "$node_dir"
```

Keep previous images and release directories until rollback is no longer needed. A normal rollback never rewinds the monthly usage counter. Relay credentials can remain outstanding for up to 55 minutes after the last participant leaves.
