#!/usr/bin/env python3
"""Run by redeploy.py inside the temporary TrueNAS helper container."""

import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.request import urlopen


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def atomic_copy(source, target, metadata):
    permissions = metadata.stat()
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix="." + target.name, delete=False) as file:
        temporary = Path(file.name)
        try:
            with source.open("rb") as content:
                shutil.copyfileobj(content, file)
            os.fchown(file.fileno(), permissions.st_uid, permissions.st_gid)
            os.fchmod(file.fileno(), permissions.st_mode & 0o777)
            file.flush()
            os.fsync(file.fileno())
            os.replace(temporary, target)
            directory = os.open(target.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            temporary.unlink(missing_ok=True)


def snapshot(db, key, *, backup=None):
    with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=8) as connection:
        if backup is not None:
            with sqlite3.connect(backup) as saved:
                connection.backup(saved)
                if saved.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                    raise RuntimeError("SQLite backup integrity check failed")
        connection.execute("BEGIN")
        account_count = connection.execute("SELECT count(*) FROM administrator").fetchone()[0]
        bootstrap_count = connection.execute("SELECT count(*) FROM admin_bootstrap").fetchone()[0]
        adopted = connection.execute("SELECT pubkey, fingerprint, adopted_at_ms FROM adopted_agents ORDER BY pubkey").fetchall()
        aps = connection.execute("SELECT id, updated_at FROM openwrt_aps ORDER BY id").fetchall()
        identity = connection.execute("SELECT replacement_pubkey FROM server_identity").fetchall()
        row = connection.execute("SELECT checkpoint_json FROM presence_checkpoint WHERE id = 1").fetchone()
        if row is None:
            raise RuntimeError("No persisted agent checkpoint")
        checkpoint = json.loads(row[0])
        if not any(agent[0] == checkpoint["source"] for agent in adopted):
            raise RuntimeError("The telemetry source is not in the database adoption list")
    replacement = key.with_name(key.name + ".replacement")
    key_digests = [digest(path) if path.exists() else None for path in (key, replacement)]
    if key_digests[0] is None:
        raise RuntimeError("Expected an existing server key")
    return {
        "records": hashlib.sha256(repr((adopted, aps, identity)).encode()).hexdigest(),
        "setup": [account_count, bootstrap_count],
        "keys": key_digests,
        "agent": hashlib.sha256(checkpoint["source"].encode()).hexdigest(),
        "timestamp": checkpoint["timestamp"],
    }


def smoke(binary, web, scratch):
    origin = "http://127.0.0.1:18095"
    environment = dict(
        os.environ,
        LISTEN_ADDR="127.0.0.1:18095",
        WEB_ORIGIN=origin,
        WEB_DIR=str(web),
        DB_PATH=str(scratch / "fixture.sqlite"),
        SERVER_KEY_PATH=str(scratch / "fixture.key"),
        ALLOWED_AGENT_PUBKEYS="",
        AGENT_TOKEN="",
    )
    with (scratch / "smoke.log").open("wb") as log:
        process = subprocess.Popen([binary], env=environment, stdout=log, stderr=log)
        try:
            for _ in range(60):
                if process.poll() is not None:
                    raise RuntimeError("Candidate server exited in isolation")
                try:
                    with urlopen(origin + "/healthz", timeout=1) as response:
                        if response.status == 200:
                            break
                except OSError:
                    time.sleep(0.2)
            else:
                raise RuntimeError("Candidate server did not become healthy in isolation")
            with urlopen(origin, timeout=3) as response:
                if response.read() != (web / "index.html").read_bytes():
                    raise RuntimeError("Candidate did not serve its matching index")
        finally:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def require_digest(path, expected):
    if digest(path) != expected:
        raise RuntimeError(f"Checksum mismatch for {path.name}")


def main():
    os.umask(0o077)
    action, release_path = sys.argv[1:]
    release = Path(release_path)
    db = Path(os.environ["DEPLOY_DB"])
    key = Path(os.environ["DEPLOY_KEY"])
    if action == "snapshot":
        print(json.dumps(snapshot(db, key)))
        return

    stage = release / "stage"
    server = Path(os.environ["DEPLOY_BIN"])
    web = Path(os.environ["DEPLOY_WEB"])
    index = web / "index.html"
    new_binary = stage / "files/opnos-server"
    new_web = stage / "files/web"
    old_binary = release / server.name
    old_index = release / index.name
    manifest_path = release / "manifest.json"

    if action == "stage":
        if server.is_symlink() or index.is_symlink():
            raise RuntimeError("Expected regular live server and index files")
        require_digest(server, os.environ["DEPLOY_OLD_BIN_SHA"])
        require_digest(index, os.environ["DEPLOY_OLD_INDEX_SHA"])
        smoke(new_binary, new_web, stage)
        atomic_copy(server, old_binary, server)
        atomic_copy(index, old_index, index)
        # Exercise replacement and restoration with disposable targets before changing the app.
        for candidate, previous in ((new_binary, old_binary), (new_web / index.name, old_index)):
            rehearsal = stage / "rehearsal"
            atomic_copy(candidate, rehearsal, previous)
            require_digest(rehearsal, digest(candidate))
            atomic_copy(previous, rehearsal, previous)
            require_digest(rehearsal, digest(previous))
        for asset in (new_web / "assets").iterdir():
            destination = web / "assets" / asset.name
            if destination.is_symlink():
                raise RuntimeError("Unexpected symlink in the served assets")
            if destination.exists():
                require_digest(destination, digest(asset))
            else:
                atomic_copy(asset, destination, index)
        return

    if action == "backup":
        # The app is stopped, so the database and any remaining WAL form a consistent pair.
        offline = stage / "offline.sqlite"
        shutil.copyfile(db, offline)
        wal = db.with_name(db.name + "-wal")
        if wal.exists():
            shutil.copyfile(wal, offline.with_name(offline.name + "-wal"))
        # Opening the offline copy writable lets SQLite recover the copied WAL.
        with sqlite3.connect(offline) as recovered:
            recovered.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        state = snapshot(offline, key, backup=release / "database.sqlite")
        for name, path in (("server.key", key), ("server.key.replacement", key.with_name(key.name + ".replacement"))):
            if path.exists():
                shutil.copyfile(path, release / name)
                require_digest(release / name, digest(path))
        manifest_path.write_text(json.dumps({
            "previous": {p.name: digest(p) for p in release.iterdir() if p.is_file()},
            "candidate": {"binary": digest(new_binary), "index": digest(new_web / index.name)},
            "production": state,
        }))
        return

    manifest = json.loads(manifest_path.read_text())
    for name in (old_binary.name, old_index.name):
        require_digest(release / name, manifest["previous"][name])
    if action == "publish":
        require_digest(server, manifest["previous"][old_binary.name])
        require_digest(index, manifest["previous"][old_index.name])
        require_digest(new_binary, manifest["candidate"]["binary"])
        require_digest(new_web / index.name, manifest["candidate"]["index"])
        atomic_copy(new_binary, server, old_binary)
        atomic_copy(new_web / index.name, index, old_index)
    elif action == "rollback":
        atomic_copy(old_binary, server, old_binary)
        atomic_copy(old_index, index, old_index)
    else:
        raise ValueError("Unknown server deployment action")


if __name__ == "__main__":
    main()
