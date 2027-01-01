#!/usr/bin/env python3
"""Rebuild and redeploy OPNOS to an existing TrueNAS SCALE app and FreeBSD agent."""

import argparse
import asyncio
import base64
import hashlib
import io
import itertools
import json
import os
import re
import secrets
import shlex
import stat
import subprocess
import sys
import tarfile
import time
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
WEB = ROOT / "web/dist"
SERVER = ROOT / "target/x86_64-unknown-linux-musl/release/opnos-server"
AGENT = ROOT / "target/x86_64-unknown-freebsd/release/opnos-agent"
CONFIG_HOME = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
DEFAULT_CONFIG = CONFIG_HOME / "opnos/redeploy.json"


class DeployError(RuntimeError):
    pass


def progress(message):
    print(message, flush=True)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def deploy_path(value, root):
    path = PurePosixPath(value)
    if not path.is_relative_to(root) or ".." in path.parts:
        raise DeployError(f"Expected an absolute path under {root}")
    return str(path)


def config_url(value):
    parsed = urlsplit(value)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password or parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        raise DeployError("Expected a bare HTTPS origin")
    return "https://" + parsed.netloc


def read_config(path, deploy_agent):
    path = path.expanduser().resolve()
    if path.is_relative_to(ROOT) or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise DeployError("Use a private configuration outside the checkout with mode 0600")
    config = json.loads(path.read_text())
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", config["truenas_app"]):
        raise DeployError("Invalid TrueNAS app name")
    if not config["truenas_api_key"].strip():
        raise DeployError("Missing TrueNAS API key")
    config["truenas_url"] = config_url(config["truenas_url"])
    if deploy_agent:
        argv = config["agent_ssh"]
        if not isinstance(argv, list) or not argv or Path(argv[0]).name != "ssh" or not all(isinstance(arg, str) for arg in argv):
            raise DeployError("agent_ssh must be an SSH argument array including its executable and target")
        if not re.fullmatch(r"[a-z][a-z0-9_]*", config["agent_service"]):
            raise DeployError("Invalid FreeBSD service name")
        deploy_path(config.get("agent_binary", "/usr/local/bin/opnos-agent"), "/usr/local/bin")
    return config


def build(server, agent):
    env = dict(os.environ)
    env["PATH"] = os.pathsep.join((str(Path.home() / ".cargo/bin"), "/opt/homebrew/bin", env["PATH"]))
    if server:
        subprocess.run(["pnpm", "install", "--frozen-lockfile"], cwd=ROOT / "web", env=env, check=True)
        subprocess.run(["make", "web", "release-server"], cwd=ROOT, env=env, check=True)
    if agent:
        subprocess.run(["make", "release-agent"], cwd=ROOT, env=env, check=True)


class TrueNAS:
    def __init__(self, connection, connect, origin):
        self.connection = connection
        self.connect = connect
        self.origin = origin.replace("https://", "wss://", 1)
        self.ids = itertools.count(1)

    async def rpc(self, method, args=()):
        number = next(self.ids)
        await self.connection.send(json.dumps({"jsonrpc": "2.0", "id": number, "method": method, "params": list(args)}))
        async with asyncio.timeout(35):
            while True:
                message = json.loads(await self.connection.recv())
                if message.get("id") == number:
                    break
        if "error" in message:
            raise DeployError(f"TrueNAS rejected {method}")
        return message.get("result")

    async def app(self, name):
        rows = await self.rpc("app.query", [[["name", "=", name]], {}])
        return rows[0] if rows else None

    async def job(self, method, *args):
        job_id = await self.rpc(method, args)
        async with asyncio.timeout(120):
            while True:
                rows = await self.rpc("core.get_jobs", [[["id", "=", job_id]], {}])
                if rows:
                    state = rows[0]["state"]
                    if state == "SUCCESS":
                        return
                    if state in ("FAILED", "ABORTED"):
                        raise DeployError(f"TrueNAS {method} job {job_id} {state.lower()}")
                await asyncio.sleep(0.8)

    async def console(self, app, commands):
        choices = await self.rpc("app.container_console_choices", [app])
        if len(choices) != 1:
            raise DeployError("Expected one TrueNAS container")
        options = {"app_name": app, "container_id": next(iter(choices))}
        token = await self.rpc("auth.generate_token", [300, {}, True])
        async with self.connect(self.origin + "/websocket/shell", max_size=None) as terminal:
            await terminal.send(json.dumps({"token": token, "options": options}))
            reply = json.loads(await asyncio.wait_for(terminal.recv(), 10))
            if reply.get("msg") != "connected":
                raise DeployError("TrueNAS denied container console access")
            marker = "OPNOS_" + secrets.token_hex(10)
            await terminal.send(f"stty -echo; printf '\\n%s\\n' {marker}\n".encode())
            await console_result(terminal, rb"(?:\r?\n)" + marker.encode() + rb"\r?\n", prefix=None)
            output = ""
            for command in commands:
                start = marker + "_START"
                end = marker + "_END"
                wrapper = f"printf '%s\\n' {start}; ( {command}\n); rc=$?; printf '\\n%s:%s\\n' {end} \"$rc\"\n"
                await terminal.send(wrapper.encode())
                output = await console_result(terminal, end.encode() + rb":(\d+)\r?\n", prefix=start)
            return output


async def console_result(terminal, pattern, prefix):
    data = bytearray()
    async with asyncio.timeout(120):
        while not (end := re.search(pattern, data)):
            chunk = await terminal.recv()
            data.extend(chunk.encode() if isinstance(chunk, str) else chunk)
    if prefix is None:
        return ""
    if int(end[1]) != 0 or prefix.encode() not in data:
        # Shell output can contain private configuration details.
        raise DeployError("TrueNAS container command failed")
    return bytes(data[:end.start()]).split(prefix.encode(), 1)[1].decode().strip()


def request(origin, path):
    try:
        with urlopen(origin + path, timeout=6) as response:
            if urlsplit(response.url).netloc != urlsplit(origin).netloc:
                raise DeployError("OPNOS redirected to a different origin")
            return response.status, response.read()
    except HTTPError as error:
        return error.code, b""


def https_check(origin, html, session, assets):
    for _ in range(24):
        try:
            if request(origin, "/healthz")[0] == 200 and request(origin, "/") == (200, html):
                break
        except OSError:
            pass
        time.sleep(1)
    else:
        raise DeployError("OPNOS HTTPS health or index check failed")
    if request(origin, "/api/auth/session") != session or request(origin, "/api/healthz")[0] != 401:
        raise DeployError("OPNOS administrator session or anonymous denial check failed")
    for asset in assets:
        if request(origin, "/assets/" + asset.name) != (200, asset.read_bytes()):
            raise DeployError(f"Served asset failed checksum comparison: {asset.name}")


def archive_commands(stage, server):
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w:gz", compresslevel=4) as tar:
        tar.add(SCRIPTS / "redeploy-server.py", arcname="server.py")
        if server:
            tar.add(SERVER, arcname="opnos-server")
            for path in sorted(WEB.rglob("*")):
                if path.is_symlink():
                    raise DeployError("Unexpected symlink in the web build")
                if path.is_file():
                    tar.add(path, arcname="web/" + path.relative_to(WEB).as_posix())
    raw = archive.getvalue()
    payload = base64.b64encode(raw).decode()
    directory = shlex.quote(stage)
    for offset in range(0, len(payload), 48000):
        part = payload[offset:offset + 48000]
        lines = "\n".join(part[i:i + 960] for i in range(0, len(part), 960))
        yield f"cat >> {directory}/upload.b64 <<'OPNOS_ARCHIVE'\n{lines}\nOPNOS_ARCHIVE\n"
    yield (
        f"set -e; umask 077; cd {directory}; base64 -d upload.b64 > upload.tar.gz; "
        f"printf '%s  upload.tar.gz\\n' {sha(raw)} | sha256sum -c; "
        "mkdir files; tar -xzf upload.tar.gz -C files; rm upload.b64 upload.tar.gz"
    )


class AgentRelease:
    def __init__(self, config, run_id):
        argv = config["agent_ssh"]
        self.ssh = [argv[0], "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10", *argv[1:]]
        self.binary = config.get("agent_binary", "/usr/local/bin/opnos-agent")
        self.service = config["agent_service"]
        self.release = str(PurePosixPath(self.binary).parent / (".rollback-opnos-" + run_id))
        self.payload = AGENT.read_bytes()

    def run(self, action):
        wrapper = (SCRIPTS / "redeploy-agent.sh").read_text()
        args = shlex.join([action, self.binary, self.service, self.release, sha(self.payload)])
        if action == "stage":
            payload = base64.encodebytes(self.payload).decode()
            wrapper = wrapper.replace(
                'base64 -d > "$candidate"',
                'base64 -d > "$candidate" <<\'OPNOS_AGENT_ARCHIVE\'\n' + payload + "OPNOS_AGENT_ARCHIVE",
            )
        result = subprocess.run(
            [*self.ssh, "/bin/sh -s"], input=f"set -- {args}\n{wrapper}".encode(),
            capture_output=True, timeout=90,
        )
        if result.returncode != 0:
            raise DeployError(f"FreeBSD agent {action} failed (SSH status {result.returncode})")


async def telemetry(remote_snapshot, before, newest):
    for _ in range(35):
        after = await remote_snapshot()
        if any(after[field] != before[field] for field in ("records", "keys", "setup", "agent")):
            raise DeployError("Persisted setup, server identity, AP inventory or adoption changed")
        if after["timestamp"] > max(newest, before["timestamp"]):
            return
        await asyncio.sleep(2)
    raise DeployError("No fresh persisted telemetry from the same adopted agent")


async def deploy(nas, config, server, agent, run_id):
    app = config["truenas_app"]
    helper = "opnos-redeploy-" + sha(app.encode())[:10]
    live = await nas.app(app)
    if not live or live["state"] != "RUNNING" or not live["custom_app"]:
        raise DeployError("Expected a running custom TrueNAS app")
    if await nas.app(helper):
        raise DeployError(f"Deployment helper {helper} already exists; check the previous run")
    compose = await nas.rpc("app.config", [app])
    service, = compose["services"].values()
    binary, = service["entrypoint"]
    binary = deploy_path(binary, "/app/bin")
    env = service["environment"]
    web = deploy_path(env["WEB_DIR"], "/app/web")
    db = deploy_path(env["DB_PATH"], "/app/data")
    key = deploy_path(env["SERVER_KEY_PATH"], "/app/data")
    origin = config_url(env["WEB_ORIGIN"])
    old_status, old_index = await asyncio.to_thread(request, origin, "/")
    session = await asyncio.to_thread(request, origin, "/api/auth/session")
    if old_status != 200 or session not in ((200, b'"signed_out"'), (200, b'"setup_required"')):
        raise DeployError("Expected direct HTTPS access to the unauthenticated OPNOS UI")
    await asyncio.to_thread(https_check, origin, old_index, session, [])
    old_server = ""
    if server:
        checked = await nas.console(app, [f"test \"$(readlink /proc/1/exe)\" = {shlex.quote(binary)} && sha256sum /proc/1/exe"])
        old_server = checked.split()[0]
        if not re.fullmatch(r"[a-f0-9]{64}", old_server):
            raise DeployError("Could not establish the currently running server checksum")
    image, = live["active_workloads"]["images"]
    binds = {v["destination"]: v["source"] for v in live["active_workloads"]["volumes"] if v["type"] == "bind"}
    mounts = ("/app/bin", "/app/web", "/app/data") if server else ("/app/data",)
    volumes = [{"type": "bind", "source": binds[path], "target": path, "read_only": path == "/app/data",
                "bind": {"create_host_path": False}} for path in mounts]
    release = ("/app/bin/.rollback-opnos-" if server else "/tmp/opnos-") + run_id
    stage = release + "/stage"
    helper_config = {"services": {"release": {
        "image": image, "pull_policy": "never", "network_mode": "none", "restart": "no",
        "command": ["python", "-c", "import time; time.sleep(3600)"],
        "volumes": volumes,
        "environment": {"DEPLOY_DB": db, "DEPLOY_KEY": key, "DEPLOY_WEB": web, "DEPLOY_BIN": binary,
                        "DEPLOY_OLD_BIN_SHA": old_server, "DEPLOY_OLD_INDEX_SHA": sha(old_index)},
    }}}
    async def remote(action):
        return await nas.console(helper, [shlex.join(["python", stage + "/files/server.py", action, release])])

    async def snapshot():
        return json.loads(await remote("snapshot"))

    agent_release = AgentRelease(config, run_id) if agent else None
    await nas.job("app.create", {"app_name": helper, "custom_app": True, "custom_compose_config": helper_config})
    progress("Started isolated TrueNAS deployment helper")
    server_touched = False
    published = False
    agent_touched = False
    clean_helper = True
    try:
        await nas.console(helper, [
            f"umask 077; mkdir -m 700 {shlex.quote(release)} {shlex.quote(stage)}",
            *archive_commands(stage, server),
        ])
        before = await snapshot()
        await telemetry(snapshot, before, before["timestamp"])
        progress("Preflight confirmed the existing adopted agent is sending telemetry")
        if server:
            await remote("stage")
            progress(f"Server smoke test and isolated file rollback rehearsal passed. Backup directory {release}")
        if agent_release:
            await asyncio.to_thread(agent_release.run, "stage")
            progress(f"FreeBSD candidate verified. Backup directory {agent_release.release}")
        if server:
            server_touched = True
            await nas.job("app.stop", app)
            if (await nas.app(app))["state"] != "STOPPED":
                raise DeployError("TrueNAS did not stop OPNOS before backup")
            await remote("backup")
            published = True
            await remote("publish")
            await nas.job("app.start", app)
            await asyncio.to_thread(https_check, origin, (WEB / "index.html").read_bytes(), session, sorted((WEB / "assets").iterdir()))
            expected = sha(SERVER.read_bytes())
            await nas.console(app, [f"printf '%s  /proc/1/exe\\n' {expected} | sha256sum -c"])
            progress("Running server checksum, HTTPS assets and anonymous denial verified")
        if agent_release:
            agent_touched = True
            await asyncio.to_thread(agent_release.run, "publish")
            for attempt in range(6):
                try:
                    await asyncio.to_thread(agent_release.run, "verify")
                    break
                except DeployError:
                    if attempt == 5:
                        raise
                    await asyncio.sleep(2)
            progress("Running FreeBSD agent checksum, service and key/config checks verified")
        latest = await snapshot()
        await telemetry(snapshot, before, latest["timestamp"])
        if await nas.rpc("app.config", [app]) != compose:
            raise DeployError("TrueNAS app configuration changed during deployment")
        progress("Fresh persisted telemetry, prior adoption and setup state verified")
    except (Exception, asyncio.CancelledError):
        if server_touched or agent_touched:
            clean_helper = False
            progress("Verification interrupted or failed; restoring the previous release")
            recovery = []
            if agent_touched:
                try:
                    await asyncio.to_thread(agent_release.run, "rollback")
                except Exception as error:
                    recovery.append(error)
            if server_touched:
                try:
                    if published:
                        if (await nas.app(app))["state"] != "STOPPED":
                            await nas.job("app.stop", app)
                        await remote("rollback")
                    if (await nas.app(app))["state"] != "RUNNING":
                        await nas.job("app.start", app)
                except Exception as error:
                    recovery.append(error)
            if recovery:
                raise DeployError(f"Rollback incomplete; check helper {helper} and the reported backup directories") from None
            await asyncio.to_thread(https_check, origin, old_index, session, [])
            latest = await snapshot()
            await telemetry(snapshot, before, latest["timestamp"])
            progress("Prior release and fresh telemetry verified after rollback")
            clean_helper = True
        raise
    finally:
        if clean_helper:
            if server:
                # Remove the disposable staging payload; the rollback snapshot stays on the bind mount.
                await nas.console(helper, [f"python -c {shlex.quote('import shutil, sys; shutil.rmtree(sys.argv[1], ignore_errors=True)')} {shlex.quote(stage)}"])
            await nas.job("app.delete", helper, {"remove_images": False, "remove_ix_volumes": False})
        else:
            progress(f"Preserved deployment helper {helper} for recovery")


async def connect_and_deploy(config, server, agent, run_id):
    try:
        from websockets.asyncio.client import connect
    except ImportError:
        raise DeployError("Install websockets>=13 in the Python environment used for redeploy.py") from None
    origin = config["truenas_url"]
    async with connect(origin.replace("https://", "wss://", 1) + "/api/current", max_size=None) as connection:
        nas = TrueNAS(connection, connect, origin)
        if not await nas.rpc("auth.login_with_api_key", [config["truenas_api_key"]]):
            raise DeployError("TrueNAS API authentication failed")
        await deploy(nas, config, server, agent, run_id)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=("server", "agent", "both"), help="server includes the web UI")
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG, help="path to the private deployment JSON")
    parser.add_argument("--build-only", action="store_true", help="build locally without contacting either host")
    args = parser.parse_args()
    server = args.target in ("server", "both")
    agent = args.target in ("agent", "both")
    config = None if args.build_only else read_config(args.config, agent)
    build(server, agent)
    if config is None:
        return
    revision = subprocess.check_output(["git", "rev-parse", "--short=12", "HEAD"], cwd=ROOT, text=True).strip()
    dirty = subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT, text=True).strip()
    source = revision + ("-worktree" if dirty else "")
    run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + source + "-" + secrets.token_hex(3)
    progress(f"Deploying {args.target} from {source} ({run_id})")
    asyncio.run(connect_and_deploy(config, server, agent, run_id))
    progress(f"Deployed and verified {source} ({args.target})")


if __name__ == "__main__":
    try:
        main()
    except (DeployError, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        detail = str(error) if isinstance(error, DeployError) else type(error).__name__
        sys.exit(f"Redeploy failed: {detail}")
    except KeyboardInterrupt:
        sys.exit(130)
