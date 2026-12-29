//! Plan snapshots are process-local. Only an explicit request starts a probe.
//! No account metadata is used to infer which subscriber owns older snapshots.
use super::{Core, Result, epoch};
use chrono::{Datelike, Local, TimeZone};
use serde_json::Value;
use std::{
    fs,
    path::Path,
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};
const SETUP: &str = "CLAUDE_USAGE_SETUP";
const NONE: &str = "PLAN_READ_UNAVAILABLE";
#[derive(Clone, Debug)]
pub(super) struct Limit {
    pub provider: String,
    pub at: u64,
    pub window: u64,
    pub percent: f64,
    pub reset: Option<u64>,
}
impl Limit {
    pub fn parse(p: &str, at: u64, v: &Value) -> Option<Self> {
        let w = v["window"]
            .as_u64()
            .filter(|w| (1..=366 * 1440).contains(w))?;
        let used = v["percent"]
            .as_f64()
            .or_else(|| (v["reached"] == true).then_some(100.))?
            .to_owned();
        if !(0.0..=100.0).contains(&used) || at == 0 || at > epoch() + 60 {
            return None;
        }
        Some(Self {
            provider: p.into(),
            at,
            window: w,
            percent: used,
            reset: v["reset"]
                .as_u64()
                .map(|r| r / 1000)
                .filter(|r| *r > 0 && *r <= at + w * 60 + 60),
        })
    }
    pub fn expired(&self, now: u64) -> bool {
        self.reset.unwrap_or(self.at + self.window * 60) <= now
    }
}
#[derive(Default)]
struct Cache {
    busy: bool,
    history: Vec<Limit>,
    status: [String; 3],
    last: [u64; 3],
}
static CACHE: Mutex<Cache> = Mutex::new(Cache {
    busy: false,
    history: vec![],
    status: [String::new(), String::new(), String::new()],
    last: [0; 3],
});
const TARGETS: [&str; 3] = ["codex", "claude", "ollama"];
pub(super) fn snapshot() -> Result<(Vec<Limit>, String)> {
    let data = CACHE.lock().map_err(|_| NONE)?;
    let status = TARGETS
        .iter()
        .zip(&data.status)
        .map(|(p, s)| format!("{p}  {}", if s.is_empty() { "조회 전" } else { s }))
        .collect::<Vec<_>>()
        .join("\n");
    Ok((data.history.clone(), status))
}
pub(super) fn start(core: &Core, target: &str) -> Result<String> {
    let i = TARGETS.iter().position(|p| *p == target).ok_or(NONE)?;
    let mut state = CACHE.lock().map_err(|_| NONE)?;
    if state.busy {
        return Err("한도 조회 중입니다. 잠시 후 새로고침하세요.".into());
    }
    if epoch().saturating_sub(state.last[i]) < 30 {
        return Err("같은 제공사는 30초 후에 다시 조회할 수 있습니다.".into());
    }
    let helper = core.root.join(r"dist\DayDream-Pty-windows-x64.exe");
    let dir = core.dir.clone();
    state.busy = true;
    state.last[i] = epoch();
    state.status[i] = "조회 중 · 잠시 후 새로고침".into();
    if thread::Builder::new()
        .name("plan-usage".into())
        .spawn(move || {
            let result = std::panic::catch_unwind(|| probe(TARGETS[i], &helper, &dir))
                .unwrap_or_else(|_| Err(NONE.into()));
            if let Ok(mut data) = CACHE.lock() {
                data.busy = false;
                let stamp = Local::now().format("%m/%d %H:%M:%S").to_string();
                let status = match result {
                    Ok((limits, status)) => {
                        data.history.extend(limits);
                        let skip = data.history.len().saturating_sub(512);
                        data.history.drain(..skip);
                        status
                    }
                    Err(reason) => match reason.as_str() {
                        SETUP | "EMPTY_PRIVATE_DIRECTORY_REQUIRED" => {
                            "전용 빈 폴더에서 직접 신뢰·설정 확인 필요"
                        }
                        "CODEX_LOGIN_REQUIRED" | "CLAUDE_LOGIN_REQUIRED" => "공식 CLI 로그인 필요",
                        "PLAN_CONFIG_UNSAFE" | "PROFILE_AUTH_CONFLICT" => {
                            "로그인·권한 설정 확인 필요"
                        }
                        _ => "공식 수치를 받지 못함 · 기존 관측값만 표시",
                    }
                    .to_owned(),
                };
                data.status[i] = format!("{stamp} · {status}");
            }
        })
        .is_err()
    {
        state.busy = false;
        state.status[i].clear();
        return Err(NONE.into());
    }
    Ok("조회 시작 · 잠시 후 새로고침".into())
}
fn probe(target: &str, helper: &Path, base: &Path) -> Result<(Vec<Limit>, String)> {
    match target {
        "ollama" => Ok((
            vec![],
            format!(
                "로컬 모델 {}개 · 구독 한도 해당 없음",
                crate::inference::models("ollama")?.len()
            ),
        )),
        "codex" => {
            let dir = base.join(format!("quota-{}", crate::nonce()?));
            fs::create_dir(&dir).map_err(|_| NONE)?;
            let response = dd_pty::quota::codex(helper, &dir);
            let _ = fs::remove_dir(dir);
            let v = response?;
            let now = epoch();
            let items = v["limits"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|q| Limit::parse("codex", now, q))
                .collect::<Vec<_>>();
            let lifetime = v["lifetime"]
                .as_u64()
                .map(|n| format!(" · 계정 누적 {n} 토큰"))
                .unwrap_or_default();
            Ok((items, format!("공식 CLI{lifetime}")))
        }
        "claude" => {
            let dir = dd_client::home()?.join("claude-usage");
            if !dir.exists() {
                fs::create_dir(&dir).map_err(|_| SETUP)?;
            }
            Ok((claude(helper, &dir)?, "Claude Code /usage".into()))
        }
        _ => Err(NONE.into()),
    }
}
fn reset(text: &str, at: u64, window: u64) -> Option<u64> {
    let (clock, zone) = text.strip_prefix("Resets")?.split_once('(')?;
    let tz = zone.split_once(')')?.0.parse::<chrono_tz::Tz>().ok()?;
    let stamp = tz.timestamp_opt(at as i64, 0).single()?;
    let (day, clock) = if let Some((date, c)) = clock.split_once(',') {
        let (month, d) = date.split_at_checked(3)?;
        let m = [
            "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
        ]
        .iter()
        .position(|a| *a == month)? as u32
            + 1;
        (Some((m, d.parse::<u32>().ok()?)), c)
    } else {
        (None, clock)
    };
    let am = clock.ends_with("am");
    let pm = clock.ends_with("pm");
    let h = clock.trim_end_matches("am").trim_end_matches("pm");
    let (hh, mm) = h.split_once(':').unwrap_or((h, "00"));
    let mut hour = hh.parse::<u32>().ok()?;
    if am || pm {
        if !(1..=12).contains(&hour) {
            return None;
        }
        hour = hour % 12 + 12 * pm as u32;
    }
    let minute = mm.parse::<u32>().ok()?;
    let mut matches = vec![];
    for offset in 0..=window.div_ceil(1440) {
        let d = stamp
            .date_naive()
            .checked_add_days(chrono::Days::new(offset))?;
        if day.is_some_and(|md| md != (d.month(), d.day())) {
            continue;
        }
        let Some(t) = tz
            .from_local_datetime(&d.and_hms_opt(hour, minute, 0)?)
            .single()
        else {
            continue;
        };
        let ts = t.timestamp() as u64;
        if ts > at && ts <= at + window * 60 {
            matches.push(ts);
        }
    }
    if matches.len() == 1 {
        matches.pop()
    } else {
        None
    }
}
fn plan(text: &str, at: u64) -> Vec<Limit> {
    if !text.contains("Usage") || text.to_ascii_lowercase().contains("failedtoloadusagedata") {
        return vec![];
    }
    [("Currentsession", 300), ("Currentweek(allmodels)", 10080)]
        .into_iter()
        .filter_map(|(label, window)| {
            let after = text.rsplit_once(label)?.1;
            let tokens = after.trim_start_matches(|c: char| {
                ('\u{2580}'..='\u{259f}').contains(&c) || "X·.─-".contains(c)
            });
            if after.len() - tokens.len() > 390 {
                return None;
            }
            let (digits, remaining) = tokens.split_once("%used")?;
            if digits.len() > 9 || !digits.chars().all(|c| c.is_ascii_digit() || c == '.') {
                return None;
            }
            let percent = digits.parse::<f64>().ok()?;
            if !(0.0..=100.0).contains(&percent) {
                return None;
            }
            Some(Limit {
                provider: "claude".into(),
                at,
                window,
                percent,
                reset: reset(remaining, at, window),
            })
        })
        .collect()
}
fn blocked(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "trustthisfolder",
        "safetycheck",
        "entertoconfirm",
        "login",
        "logout",
        "signin",
        "signout",
        "bypasspermissions",
        "trustthefiles",
        "pressentertocontinue",
    ]
    .iter()
    .any(|s| lower.contains(s))
}
fn claude(helper: &Path, dir: &Path) -> Result<Vec<Limit>> {
    let mut terminal = dd_pty::quota::claude(helper, dir)?;
    terminal.resize(120, 52)?;
    let mut screen = dd_terminal::Terminal::new(120, 52);
    let start = Instant::now();
    let mut bytes = 0;
    let mut typed: Option<Instant> = None;
    let mut entered = false;
    while start.elapsed() < Duration::from_secs(23) {
        thread::sleep(Duration::from_millis(200));
        let (chunk, exit) = terminal.poll()?;
        bytes += chunk.len();
        if bytes > 524288 || exit.is_some() {
            return Err(NONE.into());
        }
        screen.feed(chunk.as_bytes());
        let text = screen
            .lines()
            .join("")
            .split_whitespace()
            .collect::<String>();
        if blocked(&text) {
            return Err(SETUP.into());
        }
        if entered {
            let values = plan(&text, epoch());
            if values.len() == 2 || (!values.is_empty() && text.contains("Esctocancel")) {
                return Ok(values);
            }
            if text.to_ascii_lowercase().contains("failedtoloadusagedata") {
                return Err(NONE.into());
            }
        } else if let Some(since) = typed {
            if since.elapsed() < Duration::from_secs(1) {
                continue;
            }
            if !text.contains("/usage") || !text.contains(['>', '❯']) {
                return Err(SETUP.into());
            }
            dd_pty::quota::check_empty(dir)?;
            terminal.input("\r")?;
            entered = true;
        } else if text.contains("ClaudeCode")
            && text.contains("safe-mode")
            && text.contains(['>', '❯'])
            && text.contains("shortcuts")
        {
            dd_pty::quota::check_empty(dir)?;
            terminal.input("/usage")?;
            typed = Some(Instant::now());
        }
    }
    Err(NONE.into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn claude_only_plan_rows() {
        let rows = plan(
            "UsageCurrentsession▉▉░30.5%usedResets3am(UTC)Currentweek(allmodels)85%usedCurrentweek(Sonnet)12%used",
            3600,
        );
        assert_eq!(rows.len(), 2);
        assert_eq!((rows[0].percent, rows[0].reset), (30.5, Some(10800)));
        assert!(plan("UsageCurrentsession110%usedCurrentweek(Sonnet)20%used", 0).is_empty());
        assert!(blocked("Trustthisfolder"));
        assert!(blocked("Signin"));
    }
    #[test]
    fn expired_observation() {
        let mut q = Limit {
            provider: "codex".into(),
            at: 60,
            window: 300,
            percent: 83.,
            reset: None,
        };
        assert!(q.expired(18100));
        q.reset = Some(100);
        assert!(q.expired(100));
    }
}
