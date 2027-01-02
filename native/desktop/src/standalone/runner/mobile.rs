//! Pairing secrets stay in one local, explicitly opened page. Neither the
//! status label, the project draft nor the terminal stream receives them.
use super::bots::Panel;
use super::{INVALID, Reply, Runner, Tab, displayable};
use crate::standalone::ui::Page;
use dd_client::call;

const SCOPES: [(&str, &str); 9] = [
    ("고정 버전 · 로컬 새 실행과 비교", "workflow"),
    ("줄 의견 · 반려와 철회", "decide"),
    ("보기", "view"),
    ("질문 응답", "answer"),
    ("변경 검토", "review"),
    ("승인", "approve"),
    ("Undo", "undo"),
    ("로컬 실행 제어", "control"),
    ("실행 제어 · 검토 · 승인 · Undo", "full"),
];

/// Present only the status response here. The pairing page owns the QR
/// payload and never passes it through this formatter.
fn status_text(status: &str) -> String {
    let mut lines = status.lines();
    let mut header = lines.next().unwrap_or_default().split('\t');
    let en = crate::prefs::english();
    let tr = |ko, en_label| if en { en_label } else { ko };
    let state = match header.next().unwrap_or_default() {
        "off" => tr("원격 제어 꺼짐", "Remote control off"),
        "enabled" => tr("원격 제어 켜짐", "Remote control on"),
        "pending" => tr(
            "휴대폰에서 QR 스캔 대기 중",
            "Waiting for the phone to scan the QR code",
        ),
        "confirm" => tr(
            "PC에서 확인 코드 승인 대기 중",
            "Waiting for confirmation on this PC",
        ),
        "paired" => tr("휴대폰 연결됨", "Phone connected"),
        _ => return status.to_owned(),
    };
    let count = status
        .lines()
        .filter(|line| line.starts_with("device\t"))
        .count();
    let mut out = format!("{state}   ·   {} {count}", tr("등록 기기", "Devices"));
    if let Some(address) = header.next().filter(|s| !s.is_empty()) {
        out.push_str(&format!("\n{address}"));
    }
    if let Some(grant) = header.next().filter(|s| !s.is_empty() && *s != "-") {
        out.push_str(&format!("\n{}  {grant}", tr("실행 공유", "Shared run")));
    }
    for line in lines {
        out.push('\n');
        if let Some(device) = line.strip_prefix("device\t") {
            out.push_str(&device.replace('\t', " · "));
        } else {
            out.push_str(line);
        }
    }
    out
}

#[test]
fn display_status_keeps_device_scope_and_current_origin() {
    let view = status_text(
        "paired\thttps://pc.test\t-\ndevice\t123456abcdef\t12분\t실행 1 · 봇 0\n  실행 · example · view",
    );
    assert!(!view.contains('\t'));
    assert!(
        view.contains("https://pc.test")
            && view.contains("123456abcdef")
            && view.contains("example · view")
    );
    assert!(!status_text("off\t\t-").ends_with('-'));
}

fn device_choices(status: &str) -> Vec<(String, String)> {
    let mut out = status
        .lines()
        .filter_map(|line| {
            let mut fields = line.strip_prefix("device\t")?.split('\t');
            let id = fields.next()?.to_owned();
            let minutes = fields.next()?;
            let scope = fields.next()?;
            (id.len() == 12 && id.bytes().all(|b| b.is_ascii_hexdigit()))
                .then(|| (format!("{id} · {minutes} · {scope}"), id))
        })
        .collect::<Vec<_>>();
    if out.len() > 1 {
        out.insert(0, ("공유 대상 선택".into(), "-".into()));
    }
    out
}

impl Runner {
    pub(super) fn show_sharing(&mut self, status: String) {
        self.view(Tab::Share);
        self.choices = device_choices(&status);
        self.data = status;
    }
    pub(super) fn mobile(&mut self, cmd: &str, args: &[String]) -> Reply<()> {
        let field = || {
            args.first()
                .map(|v| v.trim())
                .filter(|v| !v.is_empty())
                .ok_or("입력값을 확인하세요.")
        };
        let device = |i: usize| {
            args.get(i)
                .filter(|id| id.len() == 12 && self.choices.iter().any(|(_, v)| v == *id))
                .map(String::as_str)
                .ok_or("기기 ID를 선택하세요. 연결 목록을 갱신한 뒤 다시 시도하세요.")
        };
        if cmd == "rt.sharing" && self.tab == Tab::Mobile && !self.snap.run.is_empty() {
            let status = displayable(call("mobile", &["status"])?)?;
            self.show_sharing(status);
            return Ok(());
        }
        if cmd == "rt.pair" && self.tab == Tab::Mobile {
            let body = displayable(call("mobile", &["pair"])?)?;
            self.view(Tab::Pair);
            self.data = body;
            return Ok(());
        }
        if cmd == "rt.mobile" {
            self.view(Tab::Mobile);
            self.data = displayable(call("mobile", &["status"])?)?;
            self.choices = device_choices(&self.data);
            return Ok(());
        }
        if cmd == "rt.mobile_settings" && self.tab == Tab::Mobile {
            let records = displayable(call("mobile", &["legacy"])?)?;
            let status = displayable(call("mobile", &["status"])?)?;
            self.view(Tab::Mobile);
            self.settings_panel = Panel::Device;
            self.choices = device_choices(&status);
            self.data = format!("{status}\n\n{records}");
            return Ok(());
        }
        let text = match (self.tab, cmd) {
            (Tab::Mobile, "rt.manage") => call(
                "mobile",
                &["manage", field()?, args.get(1).ok_or(INVALID)?, device(4)?],
            )?,
            (Tab::Mobile, "rt.unmanage") => call("mobile", &["unmanage", field()?, device(4)?])?,
            (Tab::Mobile, "rt.mobile_restore") => call(
                "mobile",
                &[
                    "enable",
                    args.get(2).ok_or(INVALID)?.trim(),
                    args.get(3).ok_or(INVALID)?.trim(),
                ],
            )?,
            (Tab::Mobile, "rt.enable") => {
                let origin = field()?;
                if !origin.starts_with("https://") || origin.contains(['@', '?', '#']) {
                    return Err("접속에 사용할 HTTPS 원본 주소만 입력하세요.".into());
                }
                call("mobile", &["enable", origin])?
            }
            (Tab::Mobile | Tab::Pair, "rt.confirm") => {
                let code = args
                    .get(usize::from(self.tab == Tab::Mobile))
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .ok_or("휴대폰에 표시된 확인 코드를 입력하세요.")?;
                call("mobile", &["confirm", code])?
            }
            (Tab::Share, "rt.unshare") => call("mobile", &["unshare", &self.snap.run, device(1)?])?,
            (Tab::Mobile, "rt.revoke") => call("mobile", &["revoke", device(2)?])?,
            (Tab::Mobile, "rt.disable") => call("mobile", &["disable"])?,
            (Tab::Share, "rt.share") if !self.snap.run.is_empty() => {
                let scope = field()?;
                if !SCOPES.iter().any(|(_, v)| *v == scope) {
                    return Err(INVALID.into());
                }
                call("mobile", &["share", &self.snap.run, scope, device(1)?])?
            }
            _ => return Err(INVALID.into()),
        };
        self.mobile("rt.mobile", &[])?;
        self.data = format!("{}\n\n{}", displayable(text)?, self.data);
        Ok(())
    }
    pub(in crate::standalone) fn qr(&self, rev: u64) -> Option<String> {
        if self.tab != Tab::Pair {
            return None;
        }
        let mut lines = self.data.lines();
        if !lines.next()?.starts_with("https://") {
            return None;
        }
        // The CLI renders two rows per Unicode block. Decode the same QR for
        // the existing pixel-aligned Direct2D surface without a second key.
        let rows: Vec<_> = lines.collect();
        let n = rows.first()?.chars().count();
        if !(1..=200).contains(&n) || rows.len() != n.div_ceil(2) + 1 {
            return None;
        }
        let mut bits = String::with_capacity(n * n);
        for (i, row) in rows.iter().take(n.div_ceil(2)).enumerate() {
            if row.chars().count() != n {
                return None;
            }
            let mut lower = String::new();
            for ch in row.chars() {
                let (a, b) = match ch {
                    ' ' => ('0', '0'),
                    '▀' => ('1', '0'),
                    '▄' => ('0', '1'),
                    '█' => ('1', '1'),
                    _ => return None,
                };
                bits.push(a);
                lower.push(b);
            }
            if (i * 2 + 1) < n {
                bits.push_str(&lower);
            }
        }
        Some(format!("VIS\t{rev}\tqr\t{n}\t{bits}"))
    }
    pub(super) fn mobile_page(&self) -> Page {
        if self.tab == Tab::Mobile && matches!(self.settings_panel, Panel::Device) {
            let mut q = Page::new(
                "휴대폰 · 봇 공유와 이전 장치",
                format!(
                    "{}\n\n한 기기에 봇을 최대 16개까지 공유할 수 있습니다. 공유하려면 로컬 모델과 수동 실행을 사용하고 개인 기억 및 자료를 비워 두세요. 이전 장치는 HTTPS 주소와 이름만 가져오며 새 QR로 다시 연결해야 합니다.",
                    self.data
                ),
            );
            q.entry("공유할 봇 이름", 'e', &self.bot_name);
            q.choice(
                "봇 권한",
                "view",
                &[
                    ("보기".into(), "view".into()),
                    ("실행 준비".into(), "run".into()),
                    (
                        "실행 준비 · 예약 · 공유 규칙과 질문".into(),
                        "manage".into(),
                    ),
                ],
            );
            q.entry("이전 HTTPS 주소", 'e', "");
            q.entry("이전 기기 ID", 'e', "");
            q.choice("연결 기기", "", &self.choices);
            if !self.choices.is_empty() {
                q.confirm(
                    "봇 공유",
                    "rt.manage",
                    "입력한 봇의 선택된 권한을 연결한 기기에 부여할까요?",
                );
                q.confirm(
                    "봇 공유 해제",
                    "rt.unmanage",
                    "선택한 기기에서 입력한 봇의 접근만 해제할까요?",
                );
            }
            q.confirm(
                "이전 연결 설정",
                "rt.mobile_restore",
                "입력한 이전 HTTPS 원본과 기기 이름을 사용하여 새 연결을 켤까요?",
            );
            q.btn("휴대폰 설정", "rt.mobile");
            return q;
        }
        if self.tab == Tab::Pair {
            let mut q = Page::new(
                "이 PC에서만 표시 · 휴대폰 연결",
                format!(
                    "{}\n\n내 휴대폰에서 주소를 열고 확인 코드를 대조하세요. 연결 정보가 포함된 화면을 공유하지 마세요. F10으로 확대할 수 있습니다.",
                    if self.qr(1).is_some() {
                        self.data.lines().next().unwrap_or("")
                    } else {
                        &self.data
                    }
                ),
            );
            q.entry("확인 코드", 'e', "");
            q.confirm(
                "장치 승인",
                "rt.confirm",
                "직접 연결하려는 휴대폰에 표시된 코드와 일치합니까?",
            );
            q.btn("연결 정보 닫기", "rt.mobile");
            q
        } else if self.tab == Tab::Share {
            let mut q = Page::new(
                "실행 공유",
                format!(
                    "{}\n{}\n\n연결한 장치에 이 실행에 대한 권한을 부여합니다. 승인과 Undo는 원본 파일을 변경할 수 있습니다. 필요한 최소 권한을 고르세요.",
                    self.snap.run,
                    status_text(&self.data)
                ),
            );
            if !self.choices.is_empty() {
                let scopes = SCOPES
                    .iter()
                    .map(|(a, b)| (a.to_string(), b.to_string()))
                    .collect::<Vec<_>>();
                q.choice("허용 범위", "view", &scopes);
                q.choice("연결 기기", "", &self.choices);
                q.confirm(
                    "공유 시작",
                    "rt.share",
                    "현재 실행을 연결된 장치에 선택한 권한으로 공유할까요?",
                );
                q.confirm(
                    "공유 해제",
                    "rt.unshare",
                    "선택한 기기에서 이 실행의 접근만 해제할까요?",
                );
            }
            q.btn("취소", "rt.mobile");
            q
        } else {
            let mut q = Page::new(
                "휴대폰 · 원격 제어",
                format!(
                    "{}\n\n신뢰하는 HTTPS 주소를 직접 구성한 경우에만 원격 연결을 켜세요. 휴대폰 연결을 승인한 뒤 공유할 실행을 열어 권한을 지정하세요.",
                    status_text(&self.data)
                ),
            );
            q.entry("HTTPS 주소", 'e', "");
            q.entry("확인 코드", 'e', "");
            q.choice("연결 기기", "", &self.choices);
            if self.data.lines().any(|s| s.starts_with("off\t")) {
                q.confirm(
                    "연결 켜기",
                    "rt.enable",
                    "입력한 HTTPS 원본을 통해 휴대폰 연결을 허용할까요?",
                );
            } else {
                q.btn("기기 목록 갱신", "rt.mobile");
            }
            q.confirm(
                "연결 정보 표시",
                "rt.pair",
                "기존 기기는 유지하고 새 기기용 QR을 표시할까요? 이전 미승인 QR은 폐기됩니다. 주변 사람과 화면 공유 여부를 확인하세요.",
            );
            q.confirm(
                "장치 승인",
                "rt.confirm",
                "직접 연결하려는 휴대폰에 표시된 코드와 일치합니까?",
            );
            if !self.snap.run.is_empty() {
                q.btn("실행 공유", "rt.sharing");
            }
            q.btn("봇 · 이전 장치", "rt.mobile_settings");
            if !self.choices.is_empty() {
                q.confirm(
                    "권한 해제",
                    "rt.revoke",
                    "선택한 기기의 연결과 공유 권한을 해제할까요?",
                );
            }
            q.confirm(
                "연결 끄기",
                "rt.disable",
                "모든 기기와 공유 권한을 해제하고 원격 연결을 끌까요?",
            );
            q.btn("현황 · 기록", "rt.reports");
            q
        }
    }
}
