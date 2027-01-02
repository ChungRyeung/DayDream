//! Offline fixed-image checkers. The PC operator supplies absolute Docker CLI
//! and image IDs. Test inputs travel over stdin only, no bind mounts, shell,
//! credentials, installs, registry pulls or configurable daemon endpoints.
use super::*;
use serde_json::{Value, json};
use std::fs;
const DISABLED: &str = "OFFLINE_IMAGE_REQUIRED";
const INVALID: &str = "OFFLINE_RUNNER_CONFIG";
#[cfg(windows)]
const ENDPOINT: &str = "--host=npipe:////./pipe/docker_engine";
#[cfg(target_os = "linux")]
const ENDPOINT: &str = "--host=unix:///var/run/docker.sock";
const FLAGS: &[&str] = &[
    "--rm",
    "-i",
    "--pull=never",
    "--network=none",
    "--read-only",
    "--no-healthcheck",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--user=65534:65534",
    "--cpus=2",
    "--memory=1024m",
    "--memory-swap=1024m",
    "--pids-limit=96",
    "--ipc=private",
    "--log-driver=none",
    "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=128m,mode=1777",
    "--tmpfs=/suite:rw,noexec,nosuid,nodev,size=32m,mode=1777",
    "--workdir=/suite",
    "--env=HOME=/tmp",
    "--env=CI=1",
    "--env=PYTEST_DISABLE_PLUGIN_AUTOLOAD=1",
    "--env=TMPDIR=/tmp",
    "--env=XDG_CACHE_HOME=/tmp/cache",
    "--entrypoint=/usr/bin/timeout",
];
const PY: &str = r#"import json,pathlib,sys
data=json.load(sys.stdin)
for row in data['files']:
 p=pathlib.Path(row['path'])
 p.parent.mkdir(parents=True,exist_ok=True)
 with p.open('x',encoding='utf-8') as f:f.write(row['content'])
import pytest
sys.path.insert(0,'/suite')
raise SystemExit(pytest.main(['--confcutdir=.','--rootdir=.','-p','no:cacheprovider','--color=no','-v','--tb=short','-o','console_output_style=classic','--']+data['tests']))"#;
const JS: &str = r#"const fs=require('node:fs'),path=require('node:path'),child=require('node:child_process');
const d=JSON.parse(fs.readFileSync(0,'utf8'));
for(const f of d.files){fs.mkdirSync(path.dirname(f.path),{recursive:true});fs.writeFileSync(f.path,f.content,{flag:'wx'});}
const vitest='/opt/daydream/node_modules/vitest/';
const node=d.runner==='node';
if(!node)fs.writeFileSync('dd.config.mjs','export default '+JSON.stringify({resolve:{alias:{vitest:vitest+'dist/index.js'}},test:{include:d.tests.map(file=>file.slice(2)),cache:false,allowOnly:false,globals:true,fileParallelism:false}}),{flag:'wx'});
const args=node?['--permission','--allow-fs-read=.','--test','--test-isolation=none','--test-reporter=tap','--',...d.tests]:[vitest+'vitest.mjs','run','--config','dd.config.mjs','--configLoader=native','--reporter=json','--no-watch','--no-cache'];
const r=child.spawnSync(process.execPath,args,{stdio:['ignore','inherit','inherit']});
process.exit(r.status===0?0:r.status===1?1:2)"#;

pub(crate) fn required() -> bool {
    env::var_os("DAYDREAM_OFFLINE_REQUIRED").is_some()
}
pub(crate) fn configured(kind: &str) -> bool {
    required() || var(kind).is_ok_and(|key| env::var_os(key).is_some())
}
fn var(tool: &str) -> Result<&'static str> {
    match tool {
        "node" => Ok("DAYDREAM_OFFLINE_NODE_IMAGE"),
        "pytest" => Ok("DAYDREAM_OFFLINE_PYTEST_IMAGE"),
        "vitest" => Ok("DAYDREAM_OFFLINE_VITEST_IMAGE"),
        _ => Err(DISABLED.into()),
    }
}
fn valid(image: &str) -> bool {
    image.strip_prefix("sha256:").is_some_and(|id| {
        id.len() == 64
            && id
                .bytes()
                .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
    })
}
pub(crate) fn runner(raw: &str) -> Result<&str> {
    if let Some(name) = raw.strip_prefix("docker-") {
        let key = var(name)?;
        if env::var_os(key).is_none() {
            return Err(DISABLED.into());
        }
        return Ok(name);
    }
    Ok(raw)
}
fn configuration(kind: &str) -> Result<(PathBuf, String)> {
    let image = env::var(var(kind)?).map_err(|_| DISABLED)?;
    if !valid(&image) {
        return Err(INVALID.into());
    }
    let exe = PathBuf::from(env::var_os("DAYDREAM_OFFLINE_DOCKER_EXE").ok_or(INVALID)?);
    let name = if cfg!(windows) {
        "docker.exe"
    } else {
        "docker"
    };
    let file = fs::symlink_metadata(&exe).map_err(|_| INVALID)?;
    let path = exe.canonicalize().map_err(|_| INVALID)?;
    if !exe.is_absolute()
        || !file.is_file()
        || file.len() > 256 * 1024 * 1024
        || exe.file_name() != Some(name.as_ref())
        || crate::canonical_text(&path) != exe.to_str()
    {
        return Err(INVALID.into());
    }
    Ok((exe, image))
}
pub(crate) fn summary() -> String {
    let mut rows = vec![
        if required() {
            "Docker only · no host fallback"
        } else {
            "Docker · --pull=never · --network=none · stdin only"
        }
        .to_string(),
    ];
    for name in ["pytest", "vitest", "node"] {
        let info = match configuration(name) {
            Ok((_, id)) => format!("{id} · local image checked at launch"),
            Err(e) => e,
        };
        rows.push(format!("{name}  {info}"));
    }
    rows.join("\n")
}
fn safe(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 512
        && !path.contains(['\\', ':', '"'])
        && !path.chars().any(char::is_control)
        && path
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.') && part.trim() == part)
}
pub(crate) struct Plan {
    exe: PathBuf,
    image: String,
    runner: String,
    files: Vec<Value>,
    identity: String,
}
fn identity(exe: &Path) -> Result<String> {
    let bytes = fs::read(exe).map_err(|_| INVALID)?;
    dd_owner::ntfs::digest(&bytes).map_err(|_| INVALID.into())
}
pub(crate) fn prepare(kind: &str, cwd: &Path, files: &[String]) -> Result<Option<Plan>> {
    if !configured(kind) {
        return Ok(None);
    }
    let (exe, image) = configuration(kind)?;
    let identity = identity(&exe)?;
    let mut data = vec![];
    let mut size = 0;
    for path in files {
        let path = path.replace('\\', "/");
        if !safe(&path) {
            return Err(INVALID.into());
        }
        let Some(bytes) = dd_effects::transaction::Workspace::policy_image(cwd, &path)? else {
            continue;
        };
        size += bytes.len();
        if size > 8 * 1024 * 1024 {
            return Err("OFFLINE_LIMIT".into());
        }
        let content = String::from_utf8(bytes).map_err(|_| INVALID)?;
        if path == "daydream.check.json" {
            let cfg: Value = serde_json::from_str(&content).map_err(|_| INVALID)?;
            if !cfg.is_object() || cfg.get("install").is_some() || cfg.get("setup").is_some() {
                return Err("OFFLINE_SETUP_NOT_APPROVED".into());
            }
        }
        data.push(json!({"path":path,"content":content}));
    }
    Ok(Some(Plan {
        exe,
        image,
        identity,
        runner: kind.into(),
        files: data,
    }))
}
impl Plan {
    pub(super) fn execute(
        &self,
        helper: &Path,
        cwd: &Path,
        tests: &[String],
        timeout: u64,
        stop: &AtomicBool,
    ) -> Output {
        if tests.is_empty()
            || tests.len() > 8
            || tests
                .iter()
                .any(|t| !safe(t) || !self.files.iter().any(|f| f["path"] == *t))
        {
            return Err("OFFLINE_SUITE_REQUIRED".into());
        }
        let (exe, image) = configuration(&self.runner)?;
        if image != self.image || exe != self.exe || identity(&exe)? != self.identity {
            return Err(INVALID.into());
        }
        let payload = serde_json::to_vec(&json!({"runner":self.runner,"files":self.files,
            "tests":tests.iter().map(|t|format!("./{t}")).collect::<Vec<_>>()}))
        .map_err(|_| INVALID)?;
        if payload.len() > 16 * 1024 * 1024 {
            return Err("OFFLINE_LIMIT".into());
        }
        let mut args = vec![ENDPOINT, "--config=.", "run"];
        args.extend(FLAGS);
        let limit = timeout.clamp(1, 120).to_string();
        let name = format!("--name=daydream-{}", crate::nonce()?);
        args.extend([&name, &self.image, "-k", "2", &limit]);
        if self.runner == "pytest" {
            args.extend(["/usr/local/bin/python", "-I", "-B", "-c", PY])
        } else {
            args.extend(["/usr/local/bin/node", "-e", JS])
        }
        let empty = cwd.join(format!("docker-client-{}", crate::nonce()?));
        fs::create_dir(&empty).map_err(|_| INVALID)?;
        let result = super::packet(
            helper,
            &empty,
            &self.exe,
            Arguments::Vector(&args, &payload),
            timeout.min(125),
            stop,
        );
        if result.is_err() {
            let cleanup = [
                ENDPOINT,
                "--config=.",
                "rm",
                "--force",
                name.trim_start_matches("--name="),
            ];
            let _ = super::packet(
                helper,
                &empty,
                &self.exe,
                Arguments::Vector(&cleanup, &[]),
                4,
                &AtomicBool::new(false),
            );
        }
        let _ = fs::remove_dir_all(&empty);
        result
    }
}
#[test]
fn only_content_addressed_images_and_mount_free_jobs() {
    assert!(valid(&format!("sha256:{}", "a".repeat(64))));
    assert!(!valid("example:latest"));
    assert!(!valid(&format!("sha256:{}", "g".repeat(64))));
    assert!(!safe("../private"));
    for required in [
        "--network=none",
        "--read-only",
        "--pull=never",
        "--cap-drop=ALL",
    ] {
        assert!(FLAGS.contains(&required))
    }
    assert!(
        !FLAGS
            .iter()
            .any(|s| s.starts_with("--mount") || s.starts_with("--volume"))
    );
}
