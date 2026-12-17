"""Private SSH probe. Timing covers TCP connect only, not the server's own checks."""
import concurrent.futures
import http.client
import ipaddress
import json
import signal
import socket
import ssl
import sys
import time
import urllib.parse

signal.alarm(19)
deadline = time.monotonic() + 17
context = ssl.create_default_context()


def measure(item):
    index, request = item
    if time.monotonic() >= deadline:
        return
    try:
        url = urllib.parse.urlsplit(request["url"])
        if url.scheme != "https" or url.path != "/v1/control" or url.query or url.fragment:
            return
        port = url.port or 443
        # Pin a validated IPv4 address through connect, retaining TLS SNI
        # and certificate verification against the configured hostname.
        addresses = socket.getaddrinfo(url.hostname, port, socket.AF_INET, socket.SOCK_STREAM)
        ips = [ipaddress.IPv4Address(row[4][0]) for row in addresses]
        if not ips or any(not ip.is_global or ip.is_multicast or ip.is_reserved for ip in ips):
            return
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as stream:
            stream.settimeout(2.5)
            started = time.monotonic_ns()
            stream.connect((str(ips[0]), port))
            elapsed = (time.monotonic_ns() - started) / 1e6
            with context.wrap_socket(stream, server_hostname=url.hostname) as tls:
                conn = http.client.HTTPSConnection(url.hostname, port, context=context)
                conn.sock = tls
                conn.request("POST", "/v1/control", request["body"], headers={
                    "Content-Type": "application/json",
                    "X-Veil-Mac": request["signature"],
                    "Connection": "close",
                    "Cache-Control": "no-store",
                })
                with conn.getresponse() as response:
                    if response.status != 200:
                        return
                    body = response.read(16385)
                    if len(body) > 16384:
                        return
                    return [index, elapsed, response.getheader("X-Veil-Response"), body.decode()]
    except (OSError, ValueError, http.client.HTTPException):
        return


jobs = json.load(sys.stdin)
if 0 < len(jobs) <= 27:
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        tasks = [pool.submit(measure, item) for item in enumerate(jobs)]
        for task in concurrent.futures.as_completed(tasks):
            result = task.result()
            if result:
                print(json.dumps(result, separators=(",", ":")), flush=True)
