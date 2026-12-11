"""校验 DBX 安装包及其当前平台的后端握手。"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile


# 实现计划：检查包内文件、元数据和二进制架构，再启动后端校验协议。
def binary_architecture(data: bytes) -> str:
    if data[:2] == b"MZ":
        pe = int.from_bytes(data[60:64], "little")
        if data[pe:pe + 4] == b"PE\0\0":
            machine = int.from_bytes(data[pe + 4:pe + 6], "little")
            return {0x8664: "windows-x64", 0xAA64: "windows-arm64"}.get(machine, "")
    if data[:6] == b"\x7fELF\x02\x01":
        machine = int.from_bytes(data[18:20], "little")
        return {62: "linux-x64", 183: "linux-arm64"}.get(machine, "")
    if data[:4] == b"\xcf\xfa\xed\xfe":
        machine = int.from_bytes(data[4:8], "little")
        return {0x01000007: "darwin-x64", 0x0100000C: "darwin-arm64"}.get(machine, "")
    return ""


def verify(target: str) -> None:
    project = Path(__file__).resolve().parent.parent
    manifest = json.loads((project / "manifest.json").read_text(encoding="utf-8"))
    identity = {field: manifest[field] for field in ("id", "version")}
    stem = f"{identity['id']}-{identity['version']}-{target}"
    package = project / "dist" / f"{stem}.dbxp"
    metadata = json.loads(package.with_suffix(".artifact.json").read_text(encoding="utf-8"))
    with package.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if metadata["target"] != target or metadata["sha256"] != digest or metadata["size"] != package.stat().st_size:
        raise ValueError("安装包与元数据不一致")

    request = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "plugin/initialize",
        "params": {"host": {"protocolVersions": [1]}},
    }
    with TemporaryDirectory(prefix="dbx-hbase-verify-") as tmp, ZipFile(package) as archive:
        damaged = archive.testzip()
        if damaged:
            raise ValueError(f"安装包文件损坏：{damaged}")
        installed = json.loads(archive.read("manifest.json"))
        if any(installed[field] != value for field, value in identity.items()):
            raise ValueError("包内清单与源码版本不一致")
        backend = installed["entrypoints"]["backend"]["executable"]
        if binary_architecture(archive.read(backend)) != target:
            raise ValueError(f"后端二进制与 {target} 不匹配")
        for member in (backend, "lib/hbase-client.jar", "lib/hbase-rpc.jar"):
            archive.extract(member, tmp)
        executable = Path(tmp) / backend
        executable.chmod(0o755)
        env = os.environ.copy()
        if env.get("JAVA_HOME"):
            env["HBASE_JAVA_HOME"] = env["JAVA_HOME"]
        result = subprocess.run(
            [str(executable)],
            input=json.dumps(request) + "\n",
            capture_output=True,
            encoding="utf-8",
            env=env,
            timeout=30,
        )
        if result.returncode:
            raise RuntimeError(result.stderr.strip() or f"后端退出码为 {result.returncode}")
        reply = json.loads(result.stdout)
        if reply["id"] != 1 or reply["result"]["protocolVersion"] != 1 or reply["result"]["plugin"] != identity:
            raise ValueError("后端握手与插件清单不一致")
    print(f"已验证 {package.name}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target")
    verify(parser.parse_args().target)
