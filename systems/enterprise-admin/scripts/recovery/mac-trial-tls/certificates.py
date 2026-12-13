"""Manage a dedicated Bonjour TLS identity for the local synthetic pharmacy trial."""
import fcntl
import hashlib
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import tempfile


OPENSSL = "/usr/bin/openssl"
STATE = Path.home() / "Library/Application Support/Pharmacy-RC2-TLS"


def run(args, data=None):
    return subprocess.run([str(a) for a in args], input=data, check=True, timeout=20,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}).stdout


def ssl(*args, data=None):
    return run((OPENSSL, *args), data)


def private_dir(path):
    if path != path.resolve() or not path.is_dir() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077:
        raise ValueError("憑證目錄的位置或持有人權限有異常，請主機管理者檢查。")


def hostname():
    label = run(("/usr/sbin/scutil", "--get", "LocalHostName")).decode().strip().lower()
    if not re.fullmatch("[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?", label):
        raise ValueError("無法取得本機的 Bonjour 名稱。")
    return label + ".local"


def private_key():
    return ssl("ecparam", "-genkey", "-noout", "-name", "prime256v1", "-param_enc", "named_curve")


def serial():
    return "0x" + secrets.token_hex(16)


def issue(csr, signer, signer_key, out, days, ext, data=None):
    ssl("x509", "-req", "-in", csr, "-CA", signer, "-CAkey", signer_key,
        "-set_serial", serial(), "-sha256", "-days", str(days), "-extfile", ext,
        "-extensions", "ext", "-out", out, data=data)


def create_authority(stage, name):
    (stage / "public").mkdir()
    private = stage / "signer"
    private.mkdir()
    (stage / "hostname").write_text(name)
    root = stage / "public" / "Pharmacy-Trial-Root.cer"
    pem = private / "root.pem"
    issuer = private / "issuer.pem"
    issuer_key = private / "issuer-key.pem"
    issuer_key.write_bytes(private_key())
    # The unrestricted root key is never written to disk. Only the name-constrained
    # intermediate can sign renewals after enrollment.
    root_key = private_key()
    with tempfile.TemporaryDirectory(dir=stage) as tmp:
        tmp = Path(tmp)
        config = tmp / "root.cnf"
        config.write_text("[req]\ndistinguished_name=dn\n[dn]\n[ext]\n"
                          "basicConstraints=critical,CA:TRUE,pathlen:1\n"
                          "keyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n")
        ssl("req", "-new", "-x509", "-key", "/dev/stdin", "-sha256", "-days", "1095",
            "-set_serial", serial(), "-config", config, "-extensions", "ext", "-subj",
            "/CN=Pharmacy Trial Root " + secrets.token_hex(5), "-out", pem, data=root_key)
        ext = tmp / "issuer.cnf"
        ext.write_text("[ext]\nbasicConstraints=critical,CA:TRUE,pathlen:0\n"
                       "keyUsage=critical,keyCertSign,cRLSign\nextendedKeyUsage=critical,serverAuth\n"
                       "subjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n"
                       f"nameConstraints=critical,permitted;DNS:{name},excluded;DNS:.{name},"
                       "excluded;IP:0.0.0.0/0.0.0.0,excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0\n")
        csr = tmp / "issuer.csr"
        ssl("req", "-new", "-key", issuer_key, "-sha256", "-subj", "/CN=Pharmacy TLS " + name, "-out", csr)
        issue(csr, pem, "/dev/stdin", issuer, 1094, ext, root_key)
    ssl("x509", "-in", pem, "-outform", "DER", "-out", root)


def new_leaf(stage, authority, name):
    signer = authority / "signer"
    issuer = signer / "issuer.pem"
    # Refuse a leaf whose issuer will expire first.
    try:
        ssl("x509", "-in", issuer, "-noout", "-checkend", str(91 * 86400))
    except subprocess.CalledProcessError:
        raise ValueError("簽發憑證剩餘期限不足 91 天。請安排更換試用根憑證並重新核對終端。") from None
    key = stage / "host-key.pem"
    key.write_bytes(private_key())
    leaf = stage / "host.pem"
    with tempfile.TemporaryDirectory(dir=stage) as tmp:
        tmp = Path(tmp)
        csr = tmp / "host.csr"
        ext = tmp / "host.cnf"
        ext.write_text("[ext]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n"
                       "extendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n"
                       f"subjectAltName=DNS:{name}\n")
        ssl("req", "-new", "-key", key, "-sha256", "-subj", "/CN=" + name, "-out", csr)
        issue(csr, issuer, signer / "issuer-key.pem", leaf, 90, ext)
    (stage / "host-chain.pem").write_bytes(leaf.read_bytes() + issuer.read_bytes())
    if ssl("x509", "-in", leaf, "-pubkey", "-noout") != ssl("pkey", "-in", key, "-pubout"):
        raise ValueError("主機金鑰核對失敗。")
    # Apple evaluates expiry, TLS name, EKU and the intermediate constraints
    # with this one explicit trust anchor, without enrolling it in any keychain.
    run(("/usr/bin/security", "verify-cert", "-L", "-N", "-p", "ssl", "-n", name,
         "-c", leaf, "-c", issuer, "-r", signer / "root.pem"))


def current_dir(state):
    generation = checked_file(state / "current").read_text().strip()
    if not re.fullmatch("leaf-[0-9a-f]{16}", generation):
        raise ValueError("無法確認使用中的主機憑證組。")
    current = state / generation
    private_dir(current)
    return current


def checked_file(path):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid()
            or info.st_mode & 0o077 or info.st_size > 65536):
        raise ValueError("憑證檔案或私鑰權限異常。請暫停開放入口並核對原檔。")
    return path


def check_current(current, authority, name):
    # Check what the operator will actually load, including the exported chain.
    leaf = checked_file(current / "host.pem")
    key = checked_file(current / "host-key.pem")
    issuer = checked_file(authority / "signer/issuer.pem")
    root = checked_file(authority / "signer/root.pem")
    chain = checked_file(current / "host-chain.pem")
    if chain.read_bytes() != leaf.read_bytes() + issuer.read_bytes():
        raise ValueError("主機憑證鏈不完整或已變更。請關閉私有入口並核對憑證組。")
    if ssl("x509", "-in", leaf, "-pubkey", "-noout") != ssl("pkey", "-in", key, "-pubout", "-passin", "pass:"):
        raise ValueError("主機憑證與私鑰不配對。請停用私有入口後重新續發。")
    try:
        run(("/usr/bin/security", "verify-cert", "-L", "-N", "-p", "ssl", "-n", name,
             "-c", leaf, "-c", issuer, "-r", root))
    except subprocess.CalledProcessError:
        raise ValueError("主機憑證未通過名稱、期限或簽發鏈驗證。請先關閉私有入口並檢查續期。") from None
    try:
        ssl("x509", "-in", leaf, "-noout", "-checkend", str(14 * 86400))
    except subprocess.CalledProcessError:
        return "主機憑證將於 14 天內到期，請安排續發。"
    return "主機名稱、簽發鏈與私鑰已核對。終端信任另驗。"


def summary(state, authority, name):
    root = authority / "public" / "Pharmacy-Trial-Root.cer"
    current = current_dir(state)
    health = check_current(current, authority, name)
    fp = hashlib.sha256(root.read_bytes()).hexdigest().upper()
    leaf = ssl("x509", "-in", current / "host.pem", "-noout", "-enddate").decode().strip().split("=", 1)[1]
    return (f"{health}\n固定名稱　{name}\n主機憑證到期　{leaf}\n根憑證 SHA-256\n{fp}\n\n"
            f"主機管理 App 選用的憑證鏈與私鑰在\n{current}\n\n"
            f"指定終端只接收這個公開憑證\n{root}")


def manage(action, state, name):
    if action not in ("status", "issue", "public", "host"):
        raise ValueError("操作無效。")
    if action == "issue":
        state.mkdir(mode=0o700, exist_ok=True)
    if not state.exists():
        raise ValueError("請先選擇「建立／續發主機憑證」。")
    private_dir(state)
    with (state / "operations.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        authority = state / "authority"
        if not authority.exists():
            if action != "issue":
                raise ValueError("尚未建立此主機的專用憑證。")
            with tempfile.TemporaryDirectory(dir=state) as tmp:
                stage = Path(tmp) / "new"
                stage.mkdir()
                create_authority(stage, name)
                stage.rename(authority)
        private_dir(authority)
        private_dir(authority / "signer")
        private_dir(authority / "public")
        checked_file(authority / "signer/root.pem")
        checked_file(authority / "signer/issuer.pem")
        checked_file(authority / "signer/issuer-key.pem")
        exported = checked_file(authority / "public" / "Pharmacy-Trial-Root.cer").read_bytes()
        if exported != ssl("x509", "-in", authority / "signer" / "root.pem", "-outform", "DER"):
            raise ValueError("公開根憑證與主機簽發資料不一致，請暫停註冊。")
        if (authority / "hostname").read_text() != name:
            raise ValueError("Bonjour 名稱已變更。請先恢復原名稱，或安排更換根憑證與重新註冊終端。")
        if action == "issue":
            with tempfile.TemporaryDirectory(dir=state) as tmp:
                tmp = Path(tmp)
                stage = tmp / "new"
                stage.mkdir()
                new_leaf(stage, authority, name)
                check_current(stage, authority, name)
                generation = "leaf-" + secrets.token_hex(8)
                stage.rename(state / generation)
                pointer = tmp / "current"
                pointer.write_text(generation)
                pointer.replace(state / "current")
        if action == "public":
            return str(authority / "public")
        if action == "host":
            current = current_dir(state)
            check_current(current, authority, name)
            return str(current)
        return summary(state, authority, name)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(manage(sys.argv[1], STATE, hostname()))
    except (IndexError, ValueError, OSError, subprocess.SubprocessError) as error:
        # OpenSSL diagnostics, arguments and key bytes do not belong in GUI errors.
        print(str(error) if isinstance(error, ValueError) else "憑證處理未完成。請核對主機、目錄與目前的憑證狀態。", file=sys.stderr)
        sys.exit(1)
