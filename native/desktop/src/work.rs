//! Strict V3 form decoder and event encoder. The server keeps all action
//! identifiers, run bindings and permissions. Control values are data only.
#![forbid(unsafe_code)]
use dd_observer::stream::decode;
use std::fmt::Write;
use std::str::Split;

/// Desktop management pages share the same sheet on both renderers.
pub(crate) fn manager(name: &str) -> bool {
    // The caller excludes live bindings and overlays. All other detail
    // forms are sheets unless their controls operate on the visible graph.
    !matches!(
        name,
        "" | "새 실행"
            | "로컬 작업실"
            | "노드 편집"
            | "노드 추가"
            | "노드 작업 범위"
            | "포트 연결"
            | "포트 선택"
            | "병렬 팀원"
            | "실행 · 참여 CLI"
            | "참여 CLI · 직접 입력"
            | "독립 CLI"
            | "독립 CLI · 직접 입력"
            | "독립 CLI · 전달"
            | "독립 CLI · 전송 전 확인"
            | "사용량 대시보드"
            | "이 PC에서만 표시 · 휴대폰 연결"
    )
}

pub(crate) fn section(title: &str) -> (&'static str, &'static str) {
    let has = |names: &[&str]| names.iter().any(|key| title.contains(key));
    if has(&["휴대폰", "원격", "실행 공유", "기기 연결"]) {
        ("원격 제어", "Remote access")
    } else if has(&["개인 봇", "봇 ·", "자동화", "봇 가져오기", "예약"]) {
        ("봇과 일정", "Bots & schedules")
    } else if has(&["자료", "스킬", "플러그인", "훅", "컨텍스트", "기억"]) {
        ("스킬과 컨텍스트", "Skills & context")
    } else if has(&["비용", "예산", "사용량", "한도", "모델 비교"]) {
        ("사용량과 예산", "Usage & budget")
    } else if has(&["백업", "복원", "검토", "원본", "경로", "승인", "수정 요청"]) {
        ("변경 관리", "Changes")
    } else if has(&["작업 폴더", "파일", "프로젝트", "Git", "폴더 이동", "사본"]) {
        ("프로젝트", "Projects")
    } else if has(&[
        "실행 목록",
        "실행 연결",
        "세션",
        "기록",
        "중단",
        "작업 이어가기",
        "실행 준비",
        "현황",
        "스웜",
        "팀 협업",
    ]) {
        ("라이브 스튜디오", "Live studio")
    } else if has(&["설정", "버전 정보", "명령 팔레트", "DayDream"]) {
        ("작업실", "Workspace")
    } else {
        ("워크플로우", "Workflow")
    }
}

/// Shortcuts point back to a real form value. Picking a list entry never
/// sends a request or bypasses the revision or action confirmation.
pub(crate) struct Collection {
    pub field: usize,
    pub items: Vec<(String, String)>,
}

pub const NAV_LIMIT: usize = 46;
pub const ALT_NAV: [usize; 7] = [37, 7, 25, 18, 26, 27, 14];
impl Form {
    pub fn collection(&self) -> Option<Collection> {
        let name = self.title.as_str();
        if !manager(name) || name == "명령 팔레트" {
            return None;
        }
        if matches!(name, "개인 봇 · 일정" | "봇 · 자동화 설정") {
            let field = self
                .fields
                .iter()
                .position(|f| f.kind == 'e' && f.label == "봇 이름")?;
            let items: Vec<_> = self
                .text
                .lines()
                .filter_map(|line| {
                    let mut parts = line.split(" · ");
                    let key = parts.next()?;
                    if key.is_empty()
                        || key.chars().count() > 64
                        || !key.chars().all(|c| c.is_alphanumeric() || "-_".contains(c))
                    {
                        return None;
                    }
                    let state = parts.next()?;
                    if !matches!(state, "활성" | "중지") {
                        return None;
                    }
                    let mode = parts.next()?;
                    if !matches!(mode, "준비" | "로컬 자동") {
                        return None;
                    }
                    Some((format!("{key} · {state} · {mode}"), key.to_string()))
                })
                .take(500)
                .collect();
            return (!items.is_empty()).then_some(Collection { field, items });
        }
        let (field, f) = self
            .fields
            .iter()
            .enumerate()
            .filter(|(_, f)| f.kind == 'c' && !f.choices.is_empty())
            .find(|(_, f)| {
                matches!(
                    f.label.as_str(),
                    "실행"
                        | "저장본"
                        | "기억한 폴더"
                        | "대상 파일"
                        | "등록 자료"
                        | "시작 템플릿"
                        | "연결 기기"
                        | "이름 · 고정 버전"
                        | "버전"
                        | "후보"
                        | "저장 지점"
                ) || matches!(
                    name,
                    "설치된 자료 찾기"
                        | "플러그인 관리"
                        | "중단 지점 복구"
                        | "개인 봇 · 이전 자료"
                        | "현황 · 기록"
                        | "저장 버전 · 이전 실행"
                        | "백업 보관 관리"
                        | "하위 워크플로우"
                )
            })?;
        Some(Collection {
            field,
            items: f.choices.clone(),
        })
    }
}

#[derive(Default)]
pub(crate) struct Form {
    pub revision: u64,
    pub title: String,
    pub text: String,
    pub fields: Vec<Field>,
    pub actions: Vec<(String, String)>,
}
pub(crate) struct Field {
    pub label: String,
    pub kind: char,
    pub value: String,
    pub choices: Vec<(String, String)>,
}
pub(crate) fn decode_string(raw: &str) -> Option<String> {
    let value = String::from_utf8(decode(raw, 1_000_000).ok()?).ok()?;
    (!value.contains('\0')).then_some(value)
}
pub(crate) fn encode(s: &str) -> String {
    if s.is_empty() {
        return "-".into();
    }
    let mut result = String::with_capacity(s.len() * 2);
    for byte in s.bytes() {
        let _ = write!(&mut result, "{byte:02x}");
    }
    result
}
fn count(parts: &mut Split<'_, char>, max: usize) -> Option<usize> {
    parts.next()?.parse().ok().filter(|n| *n <= max)
}
fn value(parts: &mut Split<'_, char>) -> Option<String> {
    decode_string(parts.next()?)
}
impl Form {
    pub fn parse(frame: &str) -> Option<Self> {
        let mut parts = frame.split('\t');
        let revision = parts.next()?.parse::<u64>().ok().filter(|v| *v > 0)?;
        let title = value(&mut parts)?;
        let text = value(&mut parts)?;
        let mut fields = Vec::new();
        for _ in 0..count(&mut parts, 10)? {
            let label = value(&mut parts)?;
            let kind = match parts.next()? {
                "f" => 'f',
                "m" => 'm',
                "r" => 'r',
                "c" => 'c',
                "e" => 'e',
                "t" => 't',
                _ => return None,
            };
            let initial = value(&mut parts)?;
            let mut choices = Vec::new();
            for _ in 0..count(&mut parts, 500)? {
                choices.push((value(&mut parts)?, value(&mut parts)?));
            }
            if (kind == 'c') == choices.is_empty() || (kind == 't' && !initial.is_empty()) {
                return None;
            }
            fields.push(Field {
                label,
                kind,
                value: initial,
                choices,
            });
        }
        let mut actions = Vec::new();
        // The canvas exposes thirteen actions including selection comparison.
        // Both renderers allocate controls from this same bounded list.
        for _ in 0..count(&mut parts, 16)? {
            actions.push((value(&mut parts)?, value(&mut parts)?))
        }
        parts.next().is_none().then_some(Self {
            revision,
            title,
            text,
            fields,
            actions,
        })
    }
    pub fn request(&self, nav: bool, index: usize, values: &[String]) -> Option<String> {
        if self.revision == 0 {
            return None;
        }
        let mut frame = format!("ACT\t{}\t", self.revision);
        if nav {
            if index >= NAV_LIMIT {
                return None;
            }
            if values.is_empty() {
                return Some(format!("{frame}n{index}"));
            }
            if self.title != "새 실행" || self.fields.len() != 10 {
                return None;
            }
            frame.push('n');
        }
        if (!nav && index >= self.actions.len()) || values.len() != self.fields.len() {
            return None;
        }
        write!(frame, "{index}").ok()?;
        for (f, s) in self.fields.iter().zip(values) {
            let raw = if matches!(f.kind, 'r' | 't') {
                ""
            } else {
                s.as_str()
            };
            if raw.len() > 65536 || raw.contains('\0') {
                return None;
            }
            if f.kind == 'c' && !f.choices.iter().any(|(_, v)| v == raw) {
                return None;
            }
            frame.push('\t');
            frame.push_str(&encode(raw));
        }
        Some(frame)
    }
}
#[derive(Default)]
pub(crate) struct Keyboard {
    sent: u64,
    ack: u64,
}
impl Keyboard {
    pub fn key(&mut self, revision: u64, data: &str) -> Option<String> {
        if data.is_empty() || data.encode_utf16().count() > 8192 || self.sent - self.ack >= 96 {
            return None;
        }
        self.sent += 1;
        Some(format!("KEY\t{revision}\t{}\t{}", self.sent, encode(data)))
    }
    pub fn accept(&mut self, seq: u64) -> bool {
        if seq > self.sent || seq != self.ack + 1 {
            return false;
        }
        self.ack = seq;
        true
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn choice_and_confirmation_are_bound_to_the_visible_revision() {
        let f = Form::parse("13\t61\t62\t1\t63\tc\t64\t1\t65\t64\t1\t66\t67").unwrap();
        assert_eq!(f.actions[0].1, "g");
        assert_eq!(
            f.request(false, 0, &["d".to_string()]).unwrap(),
            "ACT\t13\t0\t64"
        );
        assert!(f.request(false, 0, &["x".to_string()]).is_none());
        assert_eq!(f.request(true, 1, &[]).unwrap(), "ACT\t13\tn1");
        assert!(f.request(true, 1, &["private".into()]).is_none());
        assert!(Form::parse("1\t61\t62\t11").is_none());
        assert!(Form::parse("1\t61\t62\t0\t0\t0").is_none());
        assert!(Form::parse("1\t61\tff\t0\t0").is_none());
    }
    #[test]
    fn keys_require_ordered_acknowledgements() {
        let mut k = Keyboard::default();
        assert_eq!(k.key(3, "한").unwrap(), "KEY\t3\t1\ted959c");
        assert!(!k.accept(2));
        assert!(k.accept(1));
        assert!(!k.accept(1));
        assert_eq!(k.key(3, "\r").unwrap(), "KEY\t3\t2\t0d");
        for _ in 0..95 {
            assert!(k.key(3, "a").is_some());
        }
        assert!(k.key(3, "b").is_none());
    }
}
