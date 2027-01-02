//! Only sizes, pane order, tile arrangement and a short display name.
//! No coordinates, node IDs, folders, terminal content or access grants.
use serde_json::{Value, json};
use std::sync::{
    LazyLock,
    atomic::{AtomicU32, Ordering},
};
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Layout {
    pub split: u8,
    pub panel: u8,
    pub mode: u8,
    pub reversed: bool,
}
impl Default for Layout {
    fn default() -> Self {
        Self {
            split: 48,
            panel: 26,
            mode: 0,
            reversed: false,
        }
    }
}
impl Layout {
    fn decode(bits: u32) -> Option<Self> {
        let [split, panel, mode, rev] = bits.to_le_bytes();
        ((30..=70).contains(&split) && (20..=48).contains(&panel) && mode <= 2 && rev <= 1)
            .then_some(Self {
                split,
                panel,
                mode,
                reversed: rev == 1,
            })
    }
    pub fn bits(self) -> u32 {
        u32::from_le_bytes([self.split, self.panel, self.mode, self.reversed as u8])
    }
    pub fn parse(s: &str) -> Option<Self> {
        Self::decode(s.parse().ok()?)
    }
    pub fn value(self) -> String {
        self.bits().to_string()
    }
    pub fn description(self) -> String {
        format!(
            "{}  {}% · {} · {}%",
            if self.reversed {
                "CLI  │  캔버스"
            } else {
                "캔버스  │  CLI"
            },
            self.split,
            ["자동", "세로", "가로"][self.mode as usize],
            self.panel
        )
    }
}
fn valid(s: &str) -> bool {
    !s.trim().is_empty()
        && s.trim() == s
        && s.chars().count() <= 32
        && s.chars().all(|c| c.is_alphanumeric() || " -_".contains(c))
        && !["sk-", "ghp_", "github_pat_", "bearer ", "glpat-"]
            .iter()
            .any(|p| s.to_lowercase().contains(p))
}
fn read() -> Value {
    if cfg!(test) {
        return Value::Null;
    }
    crate::prefs::load("layouts")
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}
fn saved(v: &Value) -> Option<Layout> {
    Layout::decode(v.as_u64()?.try_into().ok()?)
}
pub fn list() -> Vec<(String, Layout)> {
    read()["items"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(k, _)| valid(k))
        .filter_map(|(k, v)| Some((k.clone(), saved(v)?)))
        .take(9)
        .collect()
}
static SELECTED: LazyLock<AtomicU32> =
    LazyLock::new(|| AtomicU32::new(saved(&read()["active"]).map_or(0, Layout::bits)));
static LAST: AtomicU32 = AtomicU32::new(0);
static CHANGE: AtomicU32 = AtomicU32::new(0);
pub fn active() -> Option<Layout> {
    Layout::decode(SELECTED.load(Ordering::Acquire))
}
pub fn current() -> Layout {
    Layout::decode(LAST.load(Ordering::Acquire))
        .or_else(active)
        .unwrap_or_default()
}
pub fn changed() -> Option<Layout> {
    Layout::decode(CHANGE.swap(0, Ordering::AcqRel))
}
pub fn remember(split: u8, mode: u8, panel: u8) {
    let mut l = current();
    l.split = split.clamp(30, 70);
    l.mode = mode.min(2);
    l.panel = panel.clamp(20, 48);
    LAST.store(l.bits(), Ordering::Release);
}
/// Persist only a completed resize or explicit preset change. A saved
/// layout remains a snapshot and never changes as the divider moves.
pub fn resized(split: u8, mode: u8) {
    if cfg!(test) || CHANGE.load(Ordering::Acquire) != 0 {
        return;
    }
    remember(split, mode, current().panel);
    let value = current();
    if active() != Some(value) {
        let _ = update("resize", "", value);
    }
}
pub fn update(op: &str, name: &str, mut layout: Layout) -> Result<(), &'static str> {
    let mut entries = list()
        .into_iter()
        .map(|(k, l)| (k, json!(l.bits())))
        .collect::<serde_json::Map<_, _>>();
    match op {
        "save" => {
            if !valid(name) {
                return Err("배치 이름은 문자·숫자·공백·-·_ 조합으로 32자 이내입니다.");
            }
            if entries.len() >= 9 && !entries.contains_key(name) {
                return Err("배치는 9개까지 저장할 수 있습니다.");
            }
            entries.insert(name.into(), json!(layout.bits()));
        }
        "remove" => {
            entries.remove(name).ok_or("저장한 배치를 선택하세요.")?;
        }
        "load" => {
            layout = entries
                .get(name)
                .and_then(saved)
                .ok_or("저장한 배치를 선택하세요.")?
        }
        "flip" => layout.reversed = !layout.reversed,
        "apply" | "resize" => {}
        _ => return Err("알 수 없는 배치입니다."),
    }
    let payload = json!({"active":layout.bits(),"items":entries}).to_string();
    crate::prefs::save("layouts", &payload);
    if crate::prefs::load("layouts").as_deref() != Some(&payload) {
        return Err("배치를 저장하지 못했습니다.");
    }
    SELECTED.store(layout.bits(), Ordering::Release);
    LAST.store(layout.bits(), Ordering::Release);
    if op != "resize" {
        CHANGE.store(layout.bits(), Ordering::Release);
    }
    Ok(())
}
#[test]
fn only_numeric_layout_fields_and_bounded_names() {
    let l = Layout {
        split: 44,
        panel: 37,
        mode: 1,
        reversed: true,
    };
    assert_eq!(Layout::parse(&l.value()), Some(l));
    assert!(Layout::parse("4294967295").is_none());
    assert!(valid("리뷰 1"));
    assert!(!valid("C:/Users/me"));
    assert!(!valid("a\nb"));
}
