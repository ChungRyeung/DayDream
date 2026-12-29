//! One explicit desktop action. No user-supplied URL, tokens, shell or installer.
#![forbid(unsafe_code)]
use super::ui::Page;
use serde_json::Value;
use std::time::{Duration, Instant};
use ureq::{
    Agent,
    tls::{RootCerts, TlsConfig, TlsProvider},
};
const RELEASE: &str = match option_env!("DAYDREAM_RELEASE") {
    Some(v) => v,
    None => "1.12.0",
};
const REPO: &str = "https://github.com/ChungRyeung/DayDream/releases";
const ENDPOINT: &str = "https://api.github.com/repos/ChungRyeung/DayDream/releases/latest";
fn version(s: &str) -> Option<[u32; 3]> {
    let mut it = s.split('.');
    let mut values = [0; 3];
    for n in &mut values {
        let x = it.next()?;
        if x.len() > 8 || !x.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        *n = x.parse().ok()?;
    }
    it.next().is_none().then_some(values)
}
fn release(data: &Value) -> Option<String> {
    if data["draft"] != false || data["prerelease"] != false {
        return None;
    }
    let tag = data["tag_name"].as_str()?.strip_prefix('v')?;
    let newer = version(tag)? > version(RELEASE)?;
    let zip = if cfg!(target_os = "linux") {
        format!("DayDream-{tag}-linux-preview-x86_64.tar.gz")
    } else {
        format!("DayDream-{tag}-native-windows-x64.zip")
    };
    let found = |file: &str| {
        data["assets"].as_array().is_some_and(|items| {
            items.iter().any(|v| {
                v["name"] == file
                    && v["browser_download_url"] == format!("{REPO}/download/v{tag}/{file}")
            })
        })
    };
    let artifacts = if found(&zip) && found(&format!("{zip}.sha256")) {
        format!("{zip}\n{zip}.sha256")
    } else {
        if cfg!(target_os = "linux") {
            "Linux tar.gz + SHA-256  —"
        } else {
            "Windows ZIP + SHA-256  —"
        }
        .into()
    };
    let note = match (crate::prefs::english(), newer) {
        (true, true) => "New release available",
        (true, false) => "No newer stable release",
        (false, true) => "새 정식 버전이 있습니다.",
        (false, false) => "더 새로운 정식 버전이 없습니다.",
    };
    Some(format!("{note}   v{tag}\n{REPO}/tag/v{tag}\n\n{artifacts}"))
}
fn check_now() -> Option<String> {
    let tls = TlsConfig::builder()
        .provider(if cfg!(target_os = "linux") {
            TlsProvider::Rustls
        } else {
            TlsProvider::NativeTls
        })
        .root_certs(if cfg!(target_os = "linux") {
            RootCerts::WebPki
        } else {
            RootCerts::PlatformVerifier
        })
        .build();
    let config = Agent::config_builder()
        .https_only(true)
        .proxy(None)
        .tls_config(tls)
        .max_redirects(0)
        .max_redirects_will_error(true)
        .max_response_header_size(32768)
        .timeout_global(Some(Duration::from_secs(7)))
        .build();
    let agent: Agent = config.into();
    let mut response = agent
        .get(ENDPOINT)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "DayDream-Desktop")
        .call()
        .ok()?;
    if response.status().as_u16() != 200 {
        return None;
    }
    let data = response
        .body_mut()
        .with_config()
        .limit(512 * 1024)
        .read_json::<Value>()
        .ok()?;
    release(&data)
}
#[derive(Default)]
pub(super) struct Releases {
    latest: Option<(Instant, String)>,
    failed: bool,
}
impl Releases {
    pub(super) fn check(&mut self) {
        if self
            .latest
            .as_ref()
            .is_some_and(|(t, _)| t.elapsed() < Duration::from_secs(600))
        {
            return;
        }
        self.latest = check_now().map(|m| (Instant::now(), m));
        self.failed = self.latest.is_none();
    }
    pub(super) fn page(&self, local: bool) -> Page {
        let en = crate::prefs::english();
        let intro = if local {
            if en {
                "Online checks disabled for local-only work."
            } else {
                "로컬 전용 작업에서는 외부 조회를 사용할 수 없습니다."
            }
        } else if cfg!(target_os = "linux") {
            if en {
                "Check GitHub on request. Use only the Linux x86_64 tar.gz if listed and verify SHA-256."
            } else {
                "요청 시 공개 릴리스를 조회합니다. Linux x86_64 tar.gz가 있는 경우에만 SHA-256을 확인한 뒤 사용하세요."
            }
        } else if en {
            "Check GitHub only on request. Results cached for 10 min. Install the verified ZIP in a new folder. Keep the previous version."
        } else {
            "동의할 때만 GitHub 공개 API로 확인합니다. 결과는 10분간 유지됩니다. ZIP과 SHA-256을 대조하고 서비스 종료 후 새 폴더에 압축을 푸세요. 이전 버전은 보관하세요."
        };
        let latest = if self.failed {
            "조회 실패 · Check network or GitHub rate limit"
        } else {
            self.latest.as_ref().map_or("", |(_, s)| s.as_str())
        };
        let mut p = Page::new(
            "버전 정보",
            format!(
                "DayDream v{RELEASE}  ·  {}  ·  Rust\n\n{intro}\n\n{latest}",
                if cfg!(target_os = "linux") {
                    "Linux x86_64"
                } else {
                    "Windows x64"
                }
            ),
        );
        if !local {
            p.confirm("업데이트 확인","updates.check",if en{"Check the public GitHub release now? GitHub receives standard network information. No files or credentials are sent."}else{"GitHub에서 정식 버전을 조회할까요? IP 등 통신 정보가 전송됩니다. 작업 파일과 인증 정보는 보내지 않습니다."});
        }
        p.btn("캔버스", "home");
        p
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_network_for_local_and_ignore_untrusted_links() {
        assert_eq!(Releases::default().page(true).actions.len(), 1);
        let mut data = serde_json::json!({"tag_name":"v1.12.0","draft":false,"prerelease":false,"assets":[{"name":"z","browser_download_url":"https://unrelated.invalid"}]});
        assert!(!release(&data).unwrap().contains("unrelated"));
        data["tag_name"] = "v1.12.0/../../z".into();
        assert!(release(&data).is_none());
        assert!(version("1.10.0") > version("1.9.0"));
    }
}
