#!/usr/bin/env python3
"""Private WSL2 transport for the reviewed local-release operator."""
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile

LIMIT = 512 * 1024 * 1024
PORT = 18770
RELEASE = Path("systems/enterprise-admin/scripts/recovery/local-release.mjs")
ARCHIVE = re.compile(r"pharmacy-rc1-([0-9a-f]{40})-v2\.tar\.gz")


class Refused(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refused(code)


def private_directory(path):
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and
            stat.S_IMODE(info.st_mode) == 0o700 and path.resolve() == path, "PRIVATE_PATH")
    return path


def import_archive(windows_path, digest, root):
    require(re.fullmatch(r"[A-Za-z]:\\[^\x00\r\n]+", windows_path) and
            re.fullmatch(r"[0-9a-f]{64}", digest), "ARCHIVE_INPUT")
    name = re.split(r"\\", windows_path)[-1]
    matched = ARCHIVE.fullmatch(name)
    require(matched is not None, "ARCHIVE_INPUT")
    output = subprocess.check_output(
        ["/usr/bin/wslpath", "-a", "-u", windows_path], stderr=subprocess.DEVNULL, timeout=10)
    source = Path(os.fsdecode(output.rstrip(b"\r\n")))
    require(source.is_absolute(), "ARCHIVE_INPUT")
    prefix = "pharmacy-rc1-" + matched[1]
    with tempfile.TemporaryDirectory(dir=root) as temporary:
        stage = Path(temporary)
        copy = stage / "archive.tar.gz"
        try:
            fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as input_file, copy.open("xb") as target:
                info = os.fstat(input_file.fileno())
                require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= LIMIT, "ARCHIVE_INPUT")
                hashed = hashlib.sha256()
                size = 0
                while chunk := input_file.read(1024 * 1024):
                    size += len(chunk)
                    require(size <= LIMIT, "ARCHIVE_INPUT")
                    hashed.update(chunk)
                    target.write(chunk)
        except OSError as error:
            raise Refused("ARCHIVE_INPUT") from error
        require(hashed.hexdigest() == digest, "ARCHIVE_DIGEST")
        unpacked = stage / "unpacked"
        unpacked.mkdir()
        extract(copy, prefix, unpacked)
        require((unpacked / prefix / RELEASE).is_file(), "ARCHIVE_LAYOUT")
        published = stage / "checkout"
        (unpacked / prefix).rename(published)
        # The marker binds a retry to exactly the same independently supplied archive.
        with (published / ".archive-sha256").open("x", encoding="ascii") as marker:
            marker.write(digest)
        published.rename(root / "checkout")


def extract(archive, prefix, destination):
    seen = set()
    total = 0
    try:
        with tarfile.open(archive, "r|gz") as stream:
            for entry in stream:
                path = PurePosixPath(entry.name)
                require(path.parts and path.parts[0] == prefix and ".." not in path.parts and
                        path not in seen and len(seen) < 40000 and
                        (entry.isdir() or entry.isfile()) and not entry.issparse(), "ARCHIVE_LAYOUT")
                seen.add(path)
                target = destination.joinpath(*path.parts)
                if entry.isdir():
                    target.mkdir(parents=True, exist_ok=True)
                else:
                    total += entry.size
                    require(total <= LIMIT and len(path.parts) > 1, "ARCHIVE_LAYOUT")
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with target.open("xb") as output, stream.extractfile(entry) as data:
                        shutil.copyfileobj(data, output)
                    target.chmod(0o755 if entry.mode & 0o111 else 0o644)
    except (OSError, tarfile.TarError, EOFError) as error:
        raise Refused("ARCHIVE_LAYOUT") from error


def runtime(home):
    require(os.getuid() != 0 and "microsoft-standard-wsl2" in os.uname().release.lower(), "WSL2")
    fs_type = subprocess.check_output(
        ["/usr/bin/stat", "-f", "-c", "%T", str(home)], stderr=subprocess.DEVNULL, timeout=10)
    require(fs_type.strip() == b"ext2/ext3", "PRIVATE_PATH")
    # WSL can inherit Windows executables and environment variables. Use the
    # Linux path only, with a native Node and Docker CLI installed there.
    environment = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": str(home)}
    node = shutil.which("node", path=environment["PATH"])
    docker = shutil.which("docker", path=environment["PATH"])
    require(node is not None, "NODE")
    require(docker is not None, "DOCKER")
    version = subprocess.check_output([node, "--version"], env=environment,
                                      stderr=subprocess.DEVNULL, timeout=10).decode("ascii").strip()
    require(re.fullmatch(r"v22\.(?:1[2-9]|[2-9]\d|\d{3,})\.\d+", version), "NODE")
    try:
        socket = Path("/var/run/docker.sock").resolve(strict=True)
        require(socket.is_socket(), "DOCKER")
        cli = [docker, "--host", "unix://" + str(socket)]
        version = subprocess.check_output(cli + ["compose", "version", "--short"], env=environment,
                                          stderr=subprocess.DEVNULL, timeout=20).decode("ascii").strip()
        matched = re.match(r"v?(\d+)\.(\d+)\.(\d+)", version)
        require(matched is not None and tuple(map(int, matched.groups())) >= (2, 24, 4), "DOCKER")
        subprocess.run(cli + ["version", "--format", "{{.Server.Version}}"], env=environment, check=True,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
    except (OSError, subprocess.SubprocessError) as error:
        raise Refused("DOCKER") from error
    return node, socket, environment


def page_hash(path):
    server = http.client.HTTPConnection("127.0.0.1", PORT, timeout=5)
    try:
        server.request("GET", path)
        response = server.getresponse()
        data = response.read(1024 * 1024 + 1)
        require(response.status == 200 and response.headers.get_content_type() == "text/html" and
                0 < len(data) <= 1024 * 1024, "LOCAL_PAGE")
        return hashlib.sha256(data).hexdigest()
    except (OSError, http.client.HTTPException) as error:
        raise Refused("LOCAL_PAGE") from error
    finally:
        server.close()


def open_setup(checkout, keys, socket, environment):
    launcher = checkout / RELEASE.with_name("trial-launcher.py")
    require(launcher.is_file() and launcher.resolve() == launcher, "ARCHIVE_LAYOUT")
    display = Path("/tmp/.X11-unix/X0")
    wslg_display = Path("/mnt/wslg/.X11-unix/X0")
    require(display.is_socket() and wslg_display.is_socket() and display.samefile(wslg_display), "WSLG")
    program = '''
import os
import runpy
import sys
import tkinter as tk

linux_path = os.environ["PATH"]
ui = runpy.run_path(sys.argv[1])
os.environ["PATH"] = linux_path
root = tk.Tk()
launcher = ui["Launcher"](root)
launcher.keys.set(sys.argv[2])
launcher.socket.set(sys.argv[3])
root.mainloop()
'''
    result = subprocess.run(
        ["/usr/bin/python3", "-I", "-c", program, str(launcher), str(keys), str(socket)],
        cwd=launcher.parent, env={**environment, "DISPLAY": ":0"}, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    require(result.returncode == 0, "WSLG")


def operate(request):
    require(type(request) is dict and request.get("action") in ("install", "resume", "setup"), "REQUEST")
    installation = request["action"] == "install"
    required = {"action", "archive", "digest"} if installation else {"action"}
    require(set(request) == required and all(type(value) is str for value in request.values()), "REQUEST")
    home = Path.home().resolve(strict=True)
    node, socket, environment = runtime(home)
    root = private_directory(home / ".pharmacy-rc1")
    flags = os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(root / "operation.lock", flags, 0o600), "rb+") as lock:
        require(stat.S_ISREG(os.fstat(lock.fileno()).st_mode), "PRIVATE_PATH")
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise Refused("BUSY") from error
        checkout = root / "checkout"
        keys = private_directory(root / "keys") / "keys.json"
        witness = keys.with_suffix(".json.installation")
        if installation:
            require(not witness.exists(), "EXISTS")
            if not checkout.exists():
                import_archive(request["archive"], request["digest"], root)
            require((checkout / ".archive-sha256").read_text("ascii") == request["digest"], "EXISTS")
        else:
            require(witness.is_file() and checkout.is_dir(), "NO_INSTALLATION")
        release = checkout / RELEASE
        require(release.is_file() and release.resolve() == release, "ARCHIVE_LAYOUT")

        def call(action):
            args = [node, str(release), action, str(keys)]
            if action != "init":
                args.append(str(socket))
            result = subprocess.run(args, cwd=checkout, env=environment, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
            require(result.returncode == 0, action.upper())

        if installation:
            if not keys.exists():
                call("init")
            call("check")
            call("start")
        elif request["action"] == "setup":
            call("check")
            open_setup(checkout, keys, socket, environment)
            return ("SETUP",)
        else:
            call("resume")
        return page_hash("/"), page_hash("/pos/")


def main():
    try:
        raw = sys.stdin.buffer.read(16385)
        require(len(raw) <= 16384, "REQUEST")
        hashes = operate(json.loads(raw))
        print("OK", *hashes)
        return 0
    except Refused as error:
        print("REFUSED", error)
    except (OSError, ValueError, subprocess.SubprocessError):
        print("REFUSED", "TRANSPORT")
    return 1


if __name__ == "__main__":
    sys.exit(main())
