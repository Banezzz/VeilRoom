# Single-host media node

Use a dedicated Linux host with its own public IPv4 address, Docker Engine, Compose v2, Bash and Python 3.9 or newer at `/usr/bin/python3`. The manager uses a local Unix Docker socket. Unset `DOCKER_HOST` and select the correct local Docker context. Docker access on a rootful daemon is equivalent to host root, even from a user unit. Prefer a dedicated unprivileged account and a rootless daemon where networking, port forwarding and nftables have been tested. Rootless installations may require an external reverse proxy for low ports.

Use a trusted release checkout on each machine. Transfer only that machine's generated node directory over a secure channel. Keep it outside the checkout, at a permanent path, owned by the account running the commands. Use mode 0700 for the directory and `secrets/`, and 0600 for `node.env` and each secret. Keep every parent directory under trusted control. Use the original directory and regular, single-link files. The manager parses literal settings and never sources the file as shell code.

Point the control hostname directly at the host. Allow 3478 TCP/UDP, 51000–51126 UDP and 52000–52127 UDP on the host and upstream firewall. Keep 8090 on loopback and 8091 private. With `HTTPS_MODE=caddy`, reserve TCP 80 and 443 for the included proxy and certificate issuance. With `HTTPS_MODE=external`, configure an existing HTTPS reverse proxy for POST /v1/control on 127.0.0.1:8090. Disable access logging, buffering and caching for this path and block all other paths. The external proxy's public reachability must be verified separately by the controller.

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

All deployed containers have logging disabled, core dumps disabled, and equal Docker memory and combined memory/swap budgets. These settings require kernel support. Check actual swap controls on the host before service, particularly with rootless Docker. The HTTPS proxy persists certificate state. The manager keeps operational configuration, release metadata and aggregate counters; systemd can journal aggregate health and startup errors.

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
