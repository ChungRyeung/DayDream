"""Build or package DayDream Linux x86-64. Python >=3.11 and a populated Cargo cache."""
from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import os
from pathlib import Path
import re
import struct
import subprocess
import tarfile
import tempfile
import tomllib


HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
NATIVE = REPO / "native"
CARGO_HOME = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")).resolve()
VERSION = tomllib.loads((NATIVE / "control/Cargo.toml").read_text("utf8"))["package"]["version"]
TARGET = "x86_64-unknown-linux-gnu"
NAME = f"DayDream-{VERSION}-linux-preview-x86_64"
PACKAGES = ["dd-control", "daydream-preview", "dd-pty", "dd-job", "dd-storage"]
COMMON = [
    "--locked", "--offline", "--target", TARGET, "--features", "dd-control/native-service",
    *(arg for name in PACKAGES for arg in ("-p", name)),
]
# No globbing in the output directory. Never include .git, profiles, symbols,
# sessions, local configuration or other files from a developer's checkout.
BINARIES = {
    "daydream": "daydream",
    "daydream-ui": "daydream-preview",
    "daydream-job": "daydream-job",
    "daydream-pty": "daydream-pty",
    "daydream-storage": "daydream-storage",
}
DOCS = {
    "LICENSE": REPO / "LICENSE",
    "README.md": HERE / "README.md",
    "smoke.py": HERE / "smoke.py",
    "THIRD_PARTY_NOTICES.md": REPO / "THIRD_PARTY_NOTICES.md",
    "third_party/playwright-LICENSE.txt": REPO / "third_party/playwright-LICENSE.txt",
    "third_party/playwright-NOTICE.txt": REPO / "third_party/playwright-NOTICE.txt",
}


def cargo(*args: str, capture: bool = False) -> str:
    env = dict(os.environ, DAYDREAM_RELEASE=VERSION)
    env.pop("DD_RESOURCE_COMPILER", None)
    env.pop("DD_RELEASE_LIST", None)
    if not capture:
        flags = env.get("CARGO_ENCODED_RUSTFLAGS", "").split("\x1f")
        if env.get("RUSTFLAGS") and not env.get("CARGO_ENCODED_RUSTFLAGS"):
            flags = env["RUSTFLAGS"].split()
        private = [(REPO, "DayDream"), (CARGO_HOME, "cargo"), (Path.home(), "user")]
        flags += [f"--remap-path-prefix={path}={label}" for path, label in private]
        env["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join(filter(None, flags))
        cflags = "CFLAGS_x86_64_unknown_linux_gnu"
        if os.name == "posix":
            env[cflags] = env.get(cflags, env.get("CFLAGS", "")) + " " + " ".join(
                f"-ffile-prefix-map={path}={label}" for path, label in private if " " not in str(path)
            )
    result = subprocess.run(
        ["cargo", *args, *COMMON], env=env, cwd=NATIVE, check=True, encoding="utf8",
        stdout=subprocess.PIPE if capture else None,
    )
    return result.stdout or ""


def build() -> Path:
    target = NATIVE / "target/linux-preview"
    cargo("build", "--release", "--target-dir", str(target))
    return target / TARGET / "release"


def source(path: Path) -> bytes:
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 384 * 1024 * 1024:
        raise ValueError(f"Expected a bounded regular file: {path.name}")
    return path.read_bytes()


def text(path: Path) -> str:
    return source(path).decode("utf-8-sig").replace("\r\n", "\n")


def notices() -> bytes:
    """Collect notices for the locked graph used on this target, including font licenses."""
    tree = cargo("tree", "--edges", "normal,build", "--prefix", "none", "--format", "{p}", capture=True)
    used = set(re.findall(r"^([\w-]+) v([\d.+\w-]+)", tree, re.MULTILINE))
    if not all(any(n == package for n, _ in used) for package in PACKAGES):
        raise RuntimeError("Incomplete Linux dependency graph")
    locked = tomllib.loads((NATIVE / "Cargo.lock").read_text("utf8"))["package"]
    result = [f"DayDream {VERSION} · Linux x86-64 · Rust dependencies"]
    for entry in sorted(locked, key=lambda p: (p["name"], p["version"])):
        name, version = entry["name"], entry["version"]
        if "source" not in entry or (name, version) not in used:
            continue
        key = f"{name}-{version}"
        crate = next(iter(sorted((CARGO_HOME / "registry/src").glob("*/" + key))), None)
        if not crate or crate.is_symlink():
            raise ValueError(f"Missing local Cargo source for {key}")
        pkg = tomllib.loads(text(crate / "Cargo.toml"))["package"]
        if (name, version) != (pkg["name"], pkg["version"]):
            raise ValueError(f"Inconsistent registry entry for {key}")
        license_id = pkg.get("license", "")
        result.append("\n" + key + " · " + license_id)
        notices = [p for p in crate.iterdir() if p.is_file()
                   and p.name.lower().startswith(("licen", "copyright", "notice", "copying", "unlicense"))]
        if not notices:
            if "Apache-2.0" not in license_id:
                raise ValueError(f"License review required for {key}")
            # egui and some dual-licensed crates omit their top-level files
            # from the crate archive. Include the complete Apache terms.
            result.append("Apache License 2.0 · see third_party/playwright-LICENSE.txt")
        if name == "epaint_default_fonts":
            notices += [crate / "fonts" / file for file in
                        ("Hack-Regular.txt", "OFL.txt", "UFL.txt", "emoji-icon-font-mit-license.txt")]
        for file in sorted(notices):
            result.extend((file.relative_to(crate).as_posix(), text(file)))
    return "\n".join(result).encode("utf8")


def check_elf(data: bytes, name: str) -> None:
    """Require 64-bit little-endian x86-64 ELF with a loadable entry point."""
    if len(data) < 64 or data[:7] != b"\x7fELF\x02\x01\x01":
        raise ValueError(f"Not ELF64: {name}")
    kind, machine, version, entry, table = struct.unpack_from("<HHIQQ", data, 16)
    stride, count = struct.unpack_from("<HH", data, 54)
    if (kind not in (2, 3) or machine != 62 or version != 1 or entry == 0 or stride != 56
            or count > 256 or table < 64 or table + stride * count > len(data)):
        raise ValueError(f"Invalid Linux x86-64 executable: {name}")
    executable = False
    for i in range(count):
        segment, flags, offset, address, _, length, memory, _ = struct.unpack_from(
            "<IIQQQQQQ", data, table + i * stride)
        if offset + length > len(data) or (segment == 1 and length > memory):
            raise ValueError(f"Truncated ELF: {name}")
        if segment == 1 and flags & 1 and address <= entry < address + length:
            executable = True
    if not executable:
        raise ValueError(f"Missing executable segment: {name}")


CREDENTIAL = re.compile(
    rb"(?:github_pat_[\w]{40,}|gh[pousr]_[A-Za-z0-9]{35,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{40,}"
    rb"|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{34,}|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----\s+[A-Za-z0-9+/]{30,}"
    rb"|https?://[^/:\s@]{1,96}:[^/\s@]{4,96}@)"
)


# Rust can store unrelated string slices back to back without NUL separators.
# Only these exact combinations of CLI flags and secret detector vocabulary
# from dd-pty qualify. Any extra byte in a token still fails the scan.
JOINED_LITERALS = {
    b"sk-" + b"-disable-slash-commands--tools--no-daemon--sandboxread-only--ask-for-approvalnever"
    b"hookspluginsshell_toolshell_snapshotcomputer_usebrowser_useview_imagecode_modemulti_agent"
    b"multi_agent_v2skill_mcp_dependency_installworkspace_dependencies-cmcp_servers",
    b"sk-" + b"--modelMODEL_NOT_AVAILABLErun--hidethinking--think",
    b"sk-" + b"github_pat_hf_bearerapi_keyapi-keyapikeyaccess_tokenaccess-tokenaccesstokensecret",
}


def privacy(data: bytes, name: str) -> None:
    lower = data.lower()
    for path in (REPO, CARGO_HOME, Path.home()):
        for root in {str(path), path.as_posix()}:
            if len(root) < 3:
                continue
            if any(root.encode(codec).lower() in lower for codec in ("utf8", "utf-16-le")):
                raise ValueError(f"Local build path in {name}. Remap compiler paths before packaging.")
    binary = name in BINARIES and data.startswith(b"\x7fELF")
    sensitive = any(not binary or m[0] not in JOINED_LITERALS for m in CREDENTIAL.finditer(data))
    if sensitive or re.search(rb"(?i)(?:[a-z]:[/\\]users[/\\]|/home/)[a-z0-9_.-]+[/\\]\.(?:cargo|rustup|codex|ssh)[/\\]", data):
        raise ValueError(f"Review potential credentials or home paths in {name}")


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def payload(directory: Path) -> dict[str, bytes]:
    files = {name: text(path).encode("utf8") for name, path in DOCS.items()}
    files["RUST-LICENSES.txt"] = notices()
    for name, src in BINARIES.items():
        files[name] = source(directory / src)
        check_elf(files[name], name)
    for name, data in files.items():
        privacy(data, name)
    files["SHA256SUMS"] = "".join(f"{sha(data)}  {name}\n" for name, data in sorted(files.items())).encode()
    return files


def archive(path: Path, files: dict[str, bytes]) -> None:
    # Declare directories explicitly. An implicit parent under umask 0002
    # would be group-writable, which makes the native loader reject it.
    folders = sorted({NAME, *(NAME + "/" + f.rsplit("/", 1)[0] for f in files if "/" in f)})
    with path.open("xb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", filename="", mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.USTAR_FORMAT) as tar:
            for folder in folders:
                info = tarfile.TarInfo(folder)
                info.type = tarfile.DIRTYPE
                info.mode = 0o755
                tar.addfile(info)
            for name, data in sorted(files.items()):
                info = tarfile.TarInfo(NAME + "/" + name)
                info.mode = 0o755 if name in BINARIES else 0o644
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
    with tarfile.open(path, "r:gz") as tar:
        entries = tar.getmembers()
        if [e.name for e in entries] != folders + [NAME + "/" + name for name in sorted(files)]:
            raise ValueError("Archive inventory differs")
        if any(not e.isdir() or e.mode != 0o755 for e in entries[:len(folders)]):
            raise ValueError("Incorrect package directory permissions")
        for entry, name in zip(entries[len(folders):], sorted(files)):
            mode = 0o755 if name in BINARIES else 0o644
            if (not entry.isfile() or entry.mode != mode or entry.uid or entry.gid or entry.mtime
                    or tar.extractfile(entry).read() != files[name]):
                raise ValueError(f"Archive verification failed for {name}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin-dir", type=Path, help="Use existing Linux release binaries from this directory.")
    parser.add_argument("--trial", action="store_true", help="Write under .tmp instead of dist.")
    options = parser.parse_args()
    files = payload(options.bin_dir or build())
    out = REPO / (".tmp" if options.trial else "dist")
    out.mkdir(exist_ok=True)
    if out.is_symlink() or out.resolve() != out:
        raise ValueError("Output folder is a link")
    with tempfile.TemporaryDirectory(prefix="daydream-linux-", dir=out) as tmp:
        target = Path(tmp) / (NAME + ".tar.gz")
        archive(target, files)
        digest = sha(source(target))
        sidecar = target.with_suffix(".gz.sha256")
        sidecar.write_bytes(f"{digest}  {target.name}\n".encode("ascii"))
        for item in (target, sidecar):
            if (out / item.name).is_symlink():
                raise ValueError(f"Output is a link: {item.name}")
        target.replace(out / target.name)
        sidecar.replace(out / sidecar.name)
        print(target.name, (out / target.name).stat().st_size, digest)


if __name__ == "__main__":
    main()
