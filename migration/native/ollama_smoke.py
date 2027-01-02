"""Exercise an existing, signed local Ollama installation without installing or pulling models."""
from pathlib import Path
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from smoke import workflow, isolated_env, require, BEFORE, TEST


def test(exe, root):
    name = "gemma4:12b"
    model_root = Path(os.environ.get("OLLAMA_MODELS", Path.home() / ".ollama/models"))
    info = model_root / "manifests/registry.ollama.ai/library/gemma4/12b"
    require(info.is_file(), "test model absent")
    meta = json.loads(info.read_bytes())
    for part in [meta["config"], *meta["layers"]]:
        blob = model_root / "blobs" / part["digest"].replace(":", "-")
        require(blob.is_file() and blob.stat().st_size == part["size"], "incomplete existing model")
    with socket.socket() as probe:
        require(probe.connect_ex(("127.0.0.1", 11434)) != 0, "existing server in use")
    program = shutil.which("ollama.exe")
    require(program is not None, "Ollama not installed")
    env = isolated_env(root, True)
    env["OLLAMA_MODELS"] = str(model_root)
    env["PATH"] += os.pathsep + str(Path(program).parent)
    require(shutil.which("node.exe", path=env["PATH"]) is None, "unexpected runtime")
    project = root / "example"
    project.mkdir()
    original = project / "value.py"
    original.write_bytes(BEFORE)
    (project / "test_value.py").write_bytes(TEST.encode("utf8"))
    graph = json.loads(workflow(project))
    code = graph["nodes"][2]["config"]
    code.update(model=name, instruction="Only change VALUE in value.py to 2. No markdown or other text. Strict JSON.")
    service = model = None
    opts = dict(cwd=project, creationflags=subprocess.CREATE_NO_WINDOW)
    silent = dict(opts, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def cli(*args, payload=""):
        result = subprocess.run([exe, *args], env=env, input=payload.encode(), capture_output=True,
                                timeout=40, **opts)
        if result.returncode:
            raise RuntimeError(args[0] + " " + result.stderr.decode("utf8", "replace")[:140])
        return result.stdout.decode("utf8").rstrip("\r\n")

    def poll(run, active, limit=260):
        stop = time.monotonic() + limit
        last = None
        while time.monotonic() < stop:
            status = cli("status", run).splitlines()
            step = status[3].split("\t")
            if last != step[1]:
                last = step[1]
                print("Local participant", last, flush=True)
            if step[1] == "failed":
                raise RuntimeError("model error " + cli("terminal", run, "code", step[8])[:90])
            if active and step[1] == "running" and step[-1] == "pty":
                return step[8]
            if not active and step[1] in ("waiting", "done"):
                return step[8]
            time.sleep(0.4)
        raise RuntimeError(f"participant timeout ({last})")

    try:
        model = subprocess.Popen([program, "serve"], **dict(silent, cwd=Path(program).parent), env=dict(
            env, OLLAMA_MODELS=str(model_root), OLLAMA_HOST="127.0.0.1:11434", OLLAMA_NO_CLOUD="1",
            OLLAMA_KEEP_ALIVE="0", OLLAMA_CONTEXT_LENGTH="4096", OLLAMA_NUM_PARALLEL="1"))
        for _ in range(60):
            with socket.socket() as s:
                s.settimeout(0.1)
                if s.connect_ex(("127.0.0.1", 11434)) == 0:
                    break
            time.sleep(0.2)
        require(model.poll() is None, "temporary local server stopped")
        service = subprocess.Popen([exe, "serve"], env=env, **silent)
        endpoint = root / "l/ac/.native-v1/endpoint"
        for _ in range(60):
            if endpoint.is_file():
                break
            time.sleep(0.2)
        require(endpoint.is_file(), "no endpoint")
        require(name in cli("models", "ollama").splitlines(), "model not admitted by local policy")
        print("PASS installed Gemma 4 12B verified", flush=True)
        run = cli("run", "-", payload=json.dumps(graph))
        old = cli("status", run).splitlines()[3].split("\t")[8]
        cli("auto", run)
        poll(run, False)
        require(original.read_bytes() == BEFORE, "unapproved change")
        require("VALUE = 2" in cli("read", run, "value.py"), "model output needs review")
        print("PASS real local inference and isolated edit", flush=True)
        cli("rewind", run, "code", cli("status", run).splitlines()[3].split("\t")[8])
        attempt = cli("status", run).splitlines()[3].split("\t")[8]
        require(old != attempt, "attempt not rotated")
        cli("launch", run, "code", attempt)
        live = poll(run, True)
        cli("resize", run, "code", "92", "26", live)
        for _ in range(180):
            if ">>>" in cli("terminal", run, "code", live):
                break
            time.sleep(0.5)
        else:
            raise RuntimeError("Ollama interactive prompt missing")
        cli("input", run, "code", "-", live, payload="/bye\r")
        poll(run, False, 20)
        cli("complete",run,"code","Local proposal reviewed",live)
        verify=cli("status",run).splitlines()[4].split("\t")
        require(verify[1]=="ready","Check not ready")
        value=cli("read",run,"value.py").replace("\r\n","\n")
        require(value in ("VALUE = 2","# before\nVALUE = 2"),"unexpected code")
        require(cli("read",run,"test_value.py")==TEST.rstrip(),"test changed")
        cli("check",run,"verify","python",verify[8])
        deadline=time.monotonic()+30
        while time.monotonic()<deadline:
            state=cli("status",run).split("\t",1)[0]
            if state!="running":
                break
            time.sleep(0.1)
        require(state=="review","Generated code did not pass isolated tests")
        digest,diff=cli("diff",run).split("\n",1)
        require("VALUE = 2" in diff and original.read_bytes()==BEFORE,"unexpected review")
        cli("apply",run,digest)
        require("VALUE = 2" in original.read_text("utf8"),"wrong result")
        cli("undo",run)
        require(original.read_bytes()==BEFORE and (project / "test_value.py").read_bytes()==TEST.encode("utf8"),"undo mismatch")
        print("PASS generated change -> Python unittest -> approval -> apply -> exact Undo")
        print("PASS workflow-linked interactive terminal, resize, input, graceful exit")
    finally:
        if service and service.poll() is None and "run" in locals():
            try:
                cli("cancel", run)
            except (RuntimeError, subprocess.TimeoutExpired):
                pass
        if service and service.poll() is None:
            try:
                cli("down")
                service.wait(timeout=5)
            except (RuntimeError, subprocess.TimeoutExpired):
                pass
            finally:
                if service.poll() is None:
                    service.kill()
                    service.wait()
        if model and model.poll() is None:
            model.terminate()
            model.wait(timeout=8)
            # Allow the runner to release its working directory on Windows.
            time.sleep(3)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="dd-ollama-") as tmp:
        test(Path(sys.argv[1]).resolve(), Path(tmp).resolve())
