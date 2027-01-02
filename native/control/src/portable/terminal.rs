//! Native keyboard navigator. Stable run/node IDs drive the selection.
//! A draft stays bound to one particular question, including across refresh.
use super::{Result, VERSION};
use std::io::{self, Read, Write};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

fn plain(s: &str, width: usize) -> String {
    s.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(width)
        .collect()
}
pub(super) fn watch(run: Option<&str>, context: bool) -> Result<i32> {
    let mut previous = None;
    loop {
        let response = if let Some(id) = run {
            dd_client::call("status", &[id])
        } else {
            dd_client::call("list", &[])
        };
        let Ok(text) = response else {
            eprintln!("{}", response.unwrap_err());
            return Ok(1);
        };
        let state = text.split('\t').next().unwrap_or("");
        if previous.as_ref() != Some(&text) {
            for line in text.lines() {
                println!("{}", plain(line, 1024))
            }
            if let Some(id) = run
                && context
            {
                match dd_client::call("session", &["show", id]) {
                    Ok(s) => println!("{}", plain(&s, 8192)),
                    Err(e) => eprintln!("{e}"),
                }
            }
        }
        if run.is_some() && !matches!(state, "running" | "queued" | "reject_pending") {
            return Ok(i32::from(state == "failed"));
        }
        previous = Some(text);
        std::thread::sleep(Duration::from_secs(1));
    }
}

#[derive(Default, Clone, PartialEq, Eq, Debug)]
struct Row {
    id: String,
    state: String,
    label: String,
    attempt: String,
    kind: String,
    detail: String,
}
#[derive(Default)]
struct List {
    rows: Vec<Row>,
    index: usize,
}
impl List {
    fn selected(&self) -> Option<&Row> {
        self.rows.get(self.index)
    }
    fn update(&mut self, text: &str, steps: bool) {
        let old = self.selected().map(|r| &r.id);
        let rows = text
            .lines()
            .skip(usize::from(steps))
            .filter_map(|line| {
                let parts: Vec<_> = line.split('\t').collect();
                if parts.len() < if steps { 15 } else { 3 } {
                    return None;
                }
                Some(if steps {
                    Row {
                        id: parts[0].into(),
                        state: parts[1].into(),
                        label: parts[3].into(),
                        attempt: parts[8].into(),
                        kind: parts[13].into(),
                        detail: parts[14].into(),
                    }
                } else {
                    Row {
                        id: parts[0].into(),
                        state: parts[1].into(),
                        label: parts[2].into(),
                        ..Row::default()
                    }
                })
            })
            .collect::<Vec<_>>();
        self.index = rows.iter().position(|r| Some(&r.id) == old).unwrap_or(0);
        self.rows = rows;
    }
    fn shift(&mut self, d: isize) {
        self.index = self
            .index
            .saturating_add_signed(d)
            .min(self.rows.len().saturating_sub(1));
    }
    fn draw(&self, title: &str, active: bool, lines: &mut Vec<String>) {
        lines.push(format!(
            "{} {title} · {} / {}",
            if active { "▶" } else { " " },
            usize::from(!self.rows.is_empty()) + self.index,
            self.rows.len()
        ));
        let start = self
            .index
            .saturating_sub(2)
            .min(self.rows.len().saturating_sub(5));
        for (i, row) in self.rows.iter().enumerate().skip(start).take(5) {
            let line = format!(
                " {}  {:<11} {:<10} {}",
                plain(&row.id, 9),
                plain(&row.state, 11),
                plain(&row.kind, 10),
                plain(&row.label, 34)
            );
            lines.push(if i == self.index {
                format!("\x1b[{}m{line}\x1b[0m", if active { "7" } else { "36" })
            } else {
                line
            })
        }
    }
}
const CHECKS: [&str; 5] = ["cargo", "python", "pytest", "node", "vitest"];
#[derive(Clone, PartialEq, Eq, Debug)]
struct Selection {
    run: String,
    node: Row,
}
struct Edit {
    target: Selection,
    value: String,
    tool: Option<usize>,
    confirm: bool,
}
#[derive(Default)]
struct App {
    runs: List,
    nodes: List,
    right: bool,
    edit: Option<Edit>,
    hint: String,
    online: bool,
    report: Vec<String>,
    page: usize,
}
impl App {
    fn select(&self) -> Option<Selection> {
        Some(Selection {
            run: self.runs.selected()?.id.clone(),
            node: self.nodes.selected()?.clone(),
        })
    }
    fn refresh(&mut self) {
        let previous = self.runs.selected().map(|row| row.id.clone());
        self.online = false;
        let rows = match dd_client::call("list", &[]) {
            Ok(v) => v,
            Err(e) => {
                self.hint = e;
                return;
            }
        };
        self.runs.update(&rows, false);
        if previous.as_ref() != self.runs.selected().map(|r| &r.id) {
            self.nodes = List::default()
        }
        self.fetch();
    }
    fn fetch(&mut self) {
        self.online = false;
        if let Some(run) = self.runs.selected() {
            match dd_client::call("status", &[&run.id, "tui"]) {
                Ok(rows) => self.nodes.update(&rows, true),
                Err(e) => {
                    self.hint = e;
                    return;
                }
            }
        } else {
            self.nodes = List::default()
        }
        self.online = true;
    }
    fn valid(&self) -> bool {
        self.online
            && self
                .edit
                .as_ref()
                .is_some_and(|d| self.select().as_ref() == Some(&d.target))
    }
    fn draw(&self) -> Result<()> {
        let mut lines = vec![format!(
            "DayDream {VERSION}  ·  {}  ·  ↑↓ 이동   Tab 전환   R 갱신   Q 종료",
            if self.online { "PC" } else { "재연결 중" }
        )];
        if !self.report.is_empty() {
            lines.push("검사 근거 · ↑↓ 스크롤 · Esc 돌아가기".into());
            lines.extend(self.report.iter().skip(self.page).take(16).cloned());
        } else {
            self.runs.draw("실행", !self.right, &mut lines);
            self.nodes
                .draw("역할 · 질문 · 검사", self.right, &mut lines);
            if let Some(node) = self.nodes.selected() {
                lines.push(plain(&node.detail, 75));
            }
            if let Some(d) = &self.edit {
                lines.push(format!(
                    "{} / {} · {}",
                    plain(&d.target.run, 10),
                    plain(&d.target.node.id, 22),
                    if !self.valid() {
                        "대상 변경 · 전송 차단 · Esc 취소"
                    } else if d.confirm {
                        "Y 확인 · Esc 수정"
                    } else {
                        "Enter로 검토 · Esc 취소"
                    }
                ));
                if let Some(i) = d.tool {
                    lines.push(format!(
                        "← → 검사 선택   {}   작업 사본에서 프로젝트 코드를 실행합니다.",
                        CHECKS[i]
                    ));
                } else {
                    let n = d.value.chars().count();
                    let value = d
                        .value
                        .chars()
                        .skip(n.saturating_sub(65))
                        .collect::<String>();
                    lines.push(format!("답변 ({n}) > {}_", plain(&value, 65)));
                }
            } else {
                lines.push("A 질문 답변   C 검사 실행   T 검사 근거   Enter 역할 선택".into())
            }
        }
        lines.push(plain(&self.hint, 90));
        write!(io::stdout().lock(), "\x1b[H\x1b[2J{}", lines.join("\r\n"))
            .and_then(|_| io::stdout().flush())
            .map_err(|_| "OUTPUT_FAILED")
    }
    fn submit(&mut self) {
        self.refresh();
        if !self.valid() {
            self.hint = "STALE_ATTEMPT".into();
            return;
        }
        let Some(d) = self.edit.take() else { return };
        let t = &d.target;
        let (cmd, text) = match d.tool {
            Some(i) => ("check", CHECKS[i]),
            None => ("answer", d.value.as_str()),
        };
        self.hint = match dd_client::call(cmd, &[&t.run, &t.node.id, text, &t.node.attempt]) {
            Ok(_) => format!("{} · 접수", t.node.id),
            Err(e) => {
                if !e.contains("UNKNOWN") {
                    self.edit = Some(Edit {
                        confirm: false,
                        ..d
                    })
                }
                e
            }
        };
        self.refresh()
    }
    fn key(&mut self, c: char) -> bool {
        if c == '\x03' {
            return false;
        }
        if !self.report.is_empty() {
            match c {
                '↑' => self.page = self.page.saturating_sub(1),
                '↓' => self.page = (self.page + 1).min(self.report.len().saturating_sub(1)),
                '\x1b' | 'q' | '\r' | '\n' => self.report.clear(),
                _ => {}
            }
        } else if let Some(d) = &mut self.edit {
            if d.confirm {
                match c {
                    'y' | 'Y' => self.submit(),
                    '\x1b' => d.confirm = false,
                    _ => {}
                }
            } else {
                match c {
                    '\x1b' => self.edit = None,
                    '\r' | '\n' => d.confirm = d.tool.is_some() || !d.value.trim().is_empty(),
                    '\x08' | '\x7f' => {
                        d.value.pop();
                    }
                    '↑' | '↓' | '←' | '→' => {
                        if let Some(i) = &mut d.tool {
                            *i =
                                (*i + if matches!(c, '↑' | '←') {
                                    CHECKS.len() - 1
                                } else {
                                    1
                                }) % CHECKS.len()
                        }
                    }
                    _ if d.tool.is_none()
                        && !c.is_control()
                        && d.value.len() + c.len_utf8() <= 4096 =>
                    {
                        d.value.push(c)
                    }
                    _ => {}
                }
            }
        } else {
            match c {
                'q' | 'Q' | '\x1b' => return false,
                '\t' => self.right = !self.right,
                '→' | '\r' | '\n' => self.right = true,
                '←' => self.right = false,
                '↑' | '↓' => {
                    let delta = if c == '↑' { -1 } else { 1 };
                    if self.right {
                        self.nodes.shift(delta)
                    } else {
                        self.runs.shift(delta);
                        self.nodes = List::default();
                        self.fetch()
                    }
                }
                'r' | 'R' => self.refresh(),
                'a' | 'A' | 'c' | 'C' if self.online && self.right => {
                    if let Some(t) = self.select() {
                        let check = matches!(c, 'c' | 'C');
                        if (check && t.node.kind == "Check" && t.node.state == "ready")
                            || (!check && t.node.state == "question")
                        {
                            self.edit = Some(Edit {
                                target: t,
                                value: String::new(),
                                tool: check.then_some(0),
                                confirm: false,
                            });
                            self.hint.clear()
                        } else {
                            self.hint = "해당 상태에서 사용할 수 없는 작업입니다.".into()
                        }
                    }
                }
                't' | 'T' => {
                    if let Some(r) = self.runs.selected() {
                        let report = dd_client::call("targets", &[&r.id]).unwrap_or_else(|e| e);
                        self.report = plain(&report, 65536)
                            .chars()
                            .collect::<Vec<_>>()
                            .chunks(68)
                            .map(|v| v.iter().collect())
                            .collect();
                        self.page = 0
                    }
                }
                _ => {}
            }
        }
        true
    }
}
// Pasted text must not activate keyboard shortcuts or submit an answer.
fn read_paste(input: &Receiver<u8>, app: &mut App) -> Result<()> {
    const END: &[u8] = b"\x1b[201~";
    let mut data = Vec::new();
    while !data.ends_with(END) {
        let b = input
            .recv_timeout(Duration::from_secs(2))
            .map_err(|_| "INCOMPLETE_PASTE")?;
        data.push(b);
        if data.len() > 65536 {
            return Err("PASTE_TOO_LARGE");
        }
    }
    if let Some(d) = &mut app.edit
        && d.tool.is_none()
        && !d.confirm
    {
        data.truncate(data.len() - END.len());
        let text = plain(&String::from_utf8_lossy(&data), 4096);
        if d.value.len() + text.len() <= 4096 {
            d.value.push_str(&text)
        } else {
            app.hint = "PASTE_TOO_LARGE".into()
        }
    }
    Ok(())
}
fn decode(first: u8, input: &Receiver<u8>) -> Option<char> {
    let next = || input.recv_timeout(Duration::from_millis(80)).ok();
    if first == 27 {
        return match next() {
            None => Some('\x1b'),
            Some(b'[' | b'O') => match next()? {
                b'2' if [next()?, next()?, next()?] == *b"00~" => Some('\u{1a}'),
                b'A' => Some('↑'),
                b'B' => Some('↓'),
                b'C' => Some('→'),
                b'D' => Some('←'),
                _ => None,
            },
            _ => None,
        };
    }
    let mut bytes = vec![first];
    while bytes.len() < 4 && std::str::from_utf8(&bytes).is_err() {
        bytes.push(next()?)
    }
    std::str::from_utf8(&bytes).ok()?.chars().next()
}
pub(super) fn run() -> Result<i32> {
    let (tx, rx) = mpsc::sync_channel(512);
    std::thread::spawn(move || {
        let stdin = io::stdin();
        for b in stdin.lock().bytes().map_while(std::result::Result::ok) {
            if tx.send(b).is_err() {
                break;
            }
        }
    });
    print!("\x1b[?1049h\x1b[?25l\x1b[?2004h");
    let mut app = App::default();
    let mut at = Instant::now();
    loop {
        if Instant::now() >= at {
            app.refresh();
            at = Instant::now() + Duration::from_secs(2)
        }
        app.draw()?;
        match rx.recv_timeout(at.saturating_duration_since(Instant::now())) {
            Ok(b) => {
                if let Some(c) = decode(b, &rx) {
                    if b == 27 && c == '\u{1a}' {
                        read_paste(&rx, &mut app)?;
                    } else if !app.key(c) {
                        break;
                    }
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refresh_retains_the_draft_but_does_not_retarget_a_new_question() {
        let mut app = App {
            right: true,
            online: true,
            ..App::default()
        };
        app.runs.update("r\tquestion\twork", false);
        let rows = "question\nx\tquestion\tcli\trole\ta\t0\t0\t\tone\t\t0\t0\t\tHuman\tWhy?";
        app.nodes.update(rows, true);
        for c in "a그대로".chars() {
            assert!(app.key(c))
        }
        app.runs
            .update("z\tcompleted\tother\nr\tquestion\twork", false);
        app.nodes.update(rows, true);
        assert_eq!(app.runs.index, 1);
        assert!(app.valid());
        app.nodes.update(&rows.replace("one", "two"), true);
        assert!(!app.valid());
        assert_eq!(app.edit.unwrap().value, "그대로");
        assert_eq!(plain("\x1b[2J", 4), " [2J")
    }
}
