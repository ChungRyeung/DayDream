"""Build a Windows x64 portable directory and zip. Developer tools only."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile
import tomllib
from zipfile import ZipFile, ZIP_DEFLATED

repo = Path(__file__).resolve().parents[2]
native = repo / "native"
target = native / "target/native120"
version = tomllib.loads((native / "control/Cargo.toml").read_text("utf8"))["package"]["version"]
name = f"DayDream-{version}-native-windows-x64"
dest = repo / "dist" / name
if "--trial" in __import__("sys").argv:
    dest=repo / ".tmp" / name
home = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo"))
flags = [f"--remap-path-prefix={src}={label}" for src, label in
         [(repo, "DayDream"), (home, "cargo"), (Path.home(), "user")]]
environment = dict(os.environ, CARGO_ENCODED_RUSTFLAGS="\x1f".join(flags))
environment["DAYDREAM_RELEASE"] = version
environment.pop("DD_RELEASE_LIST", None)
environment.pop("DD_RESOURCE_COMPILER", None)


def cargo(*args, capture=False):
    return subprocess.run(["cargo", *args, "--locked", "--offline"],
                          cwd=native, check=True, env=environment, text=True,
                          stdout=subprocess.PIPE if capture else None).stdout


def notices():
    tree = cargo("tree", "--workspace", "--all-features", "--edges", "normal,build",
                 "--prefix", "none", "--format", "{p}", capture=True)
    used = set(re.findall(r"^([\w-]+) v([\d.+\w-]+)", tree, re.MULTILINE))
    lock = tomllib.loads((native / "Cargo.lock").read_text("utf8"))
    out = ["DayDream portable · Windows x64 · Rust dependencies"]
    for p in lock["package"]:
        if "source" not in p or (p["name"], p["version"]) not in used:
            continue
        key = p["name"] + "-" + p["version"]
        folder = next((home / "registry/src").glob("*/" + key))
        package = tomllib.loads((folder / "Cargo.toml").read_text("utf8"))["package"]
        out.append("\n\n" + key + "  " + package.get("license", "") + "\n")
        files = [path for path in folder.iterdir() if path.is_file() and
                 path.name.lower().startswith(("licen", "copyright", "notice", "copying"))]
        if not files:
            raise RuntimeError(f"Missing license for {key}")
        for path in sorted(files):
            out.append(path.read_text("utf8"))
    return "\n".join(out).encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def fingerprint(data):
    part = 2 * 1024 * 1024
    if len(data) <= part:
        return sha(data)
    return sha(("DD9\n" + "".join(sha(data[j:j+part]) for j in range(0, len(data), part))).encode())


def privacy(data, filename):
    for path in (Path.home(), home, repo):
        for codec in ("utf8", "utf-16-le"):
            if any(s.encode(codec).lower() in data.lower() for s in (str(path), path.as_posix())):
                raise ValueError(f"Private build path in {filename}")
    if filename.endswith(".exe") and not data.startswith(b"MZ"):
        raise ValueError(filename)


def signing_args(cert, timestamp):
    if not cert:
        if timestamp:
            raise ValueError("A timestamp requires --sign-thumbprint")
        return []
    if not re.fullmatch(r"[0-9a-fA-F]{40}", cert):
        raise ValueError("Use the 40 hexadecimal characters of the certificate thumbprint")
    kits = Path(os.environ["ProgramFiles(x86)"]) / "Windows Kits/10/bin"
    candidates = [p for p in kits.glob("*/x64/signtool.exe")
                  if re.fullmatch(r"\d+(?:\.\d+){3}", p.parents[1].name)]
    if not candidates:
        raise FileNotFoundError("SignTool is absent. No software will be installed.")
    tool = max(candidates, key=lambda p: tuple(map(int, p.parents[1].name.split("."))))
    args = [str(tool), "sign", "/s", "My", "/sha1", cert, "/fd", "SHA256"]
    if timestamp:
        if not re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::\d{1,5})?(?:/[a-zA-Z0-9._~/-]*)?", timestamp):
            raise ValueError("Timestamp server must be HTTPS with no credentials, query or fragment")
        args.extend(["/tr", timestamp, "/td", "SHA256"])
    return args


def payload(executable, signing):
    data = executable.read_bytes()
    if not signing:
        return data
    privacy(data, executable.name)
    # Never alter the Cargo build cache. Only the public signer certificate
    # and signature belong in the output. Windows keeps the private key.
    with tempfile.TemporaryDirectory(prefix="daydream-sig-", dir=target) as temp:
        signable = Path(temp) / executable.name
        signable.write_bytes(data)
        subprocess.run([*signing, str(signable)], check=True)
        subprocess.run([signing[0], "verify", "/pa", "/all", str(signable)], check=True)
        return signable.read_bytes()


def build(signing=()):
    parts = ["Native", "Job", "Storage", "Pty"]
    common = ["build", "--release", "--target-dir", "target/native120"]
    cargo(*common, *(arg for part in parts for arg in ("--bin", "daydream-" + part.lower())))
    files = {f"dist/DayDream-{part}-windows-x64.exe":
             payload(target / "release" / ("daydream-" + part.lower() + ".exe"), signing)
             for part in parts}
    files.update({n: (repo / n).read_bytes() for n in ("LICENSE", "THIRD_PARTY_NOTICES.md")})
    files["RUST-LICENSES.txt"] = notices()
    # The two host guides are siblings of README in the standalone ZIP.
    files["README.md"] = (Path(__file__).parent / "portable.md").read_bytes().replace(
        b"](../../native/host/", b"]("
    )
    for guide in ("WORKFLOW.md", "REMOTE.md"):
        files[guide] = (native / "host" / guide).read_bytes()
    manifest = target / "portable.txt"
    manifest.write_text(version + "\n" + "".join(f"{fingerprint(data)} {len(data)}  {p}\n"
                        for p, data in sorted(files.items())), encoding="utf8", newline="\n")
    rc = Path(os.environ["ProgramFiles(x86)"]) / "Windows Kits/10/bin"
    environment.update(DD_RELEASE_LIST=str(manifest),
                       DD_RESOURCE_COMPILER=str(sorted(rc.glob("*/x64/rc.exe"))[-1]))
    cargo(*common, "-p", "dd-control", "--features", "native-service")
    files["DayDream.exe"] = payload(target / "release/daydream.exe", signing)
    files["SHA256SUMS.txt"] = "".join(f"{sha(data)}  {p}\n"
                                     for p, data in sorted(files.items())).encode()
    for p, data in files.items():
        privacy(data, p)
    dest.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        stage = Path(tmp) / name
        stage.mkdir()
        archive = Path(tmp) / (name + ".zip")
        with ZipFile(archive, "w", ZIP_DEFLATED, compresslevel=9) as z:
            for p, data in sorted(files.items()):
                f = stage / p
                f.parent.mkdir(exist_ok=True)
                f.write_bytes(data)
                z.writestr(name + "/" + p, data)
        subprocess.run([stage / "DayDream.exe", "doctor"], check=True)
        with ZipFile(archive) as z:
            assert z.testzip() is None
        if dest.exists():
            # Only refresh this build's managed files. Never remove unexpected files.
            if dest.is_junction() or dest.is_symlink() or (dest / "dist").is_junction() or (dest / "dist").is_symlink():
                raise RuntimeError("Unsafe build destination")
            extra = {p.relative_to(dest).as_posix() for p in dest.rglob("*") if p.is_file()} - files.keys()
            if extra:
                raise RuntimeError("Use a clean output directory")
            (dest / "dist").mkdir(exist_ok=True)
            for p in files:
                (stage / p).replace(dest / p)
        else:
            stage.rename(dest)
        output = dest.parent / archive.name
        archive.replace(output)
        checksum = sha(output.read_bytes())
        sidecar = Path(tmp) / (output.name + ".sha256")
        sidecar.write_text(f"{checksum}  {output.name}\n", encoding="ascii")
        sidecar.replace(output.parent / sidecar.name)
        print(output.name, output.stat().st_size, checksum)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trial", action="store_true", help="Use .tmp instead of dist")
    parser.add_argument("--sign-thumbprint", help="Optional signing certificate in CurrentUser/My")
    parser.add_argument("--timestamp-url", help="Optional HTTPS RFC 3161 timestamp endpoint")
    options = parser.parse_args()
    build(signing_args(options.sign_thumbprint, options.timestamp_url))
