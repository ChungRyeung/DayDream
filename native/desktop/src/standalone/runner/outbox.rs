//! Inspection and acknowledgement only. Replaying raw requests is forbidden.
use super::*;
use crate::standalone::ui::Page;
use serde_json::Value;
impl Runner {
    pub(super) fn delivery(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        if matches!(cmd, "rt.outbox" | "rt.outbox.all") {
            let mode = if cmd == "rt.outbox" { "list" } else { "all" };
            let values: Vec<Value> =
                serde_json::from_str(&call("outbox", &[mode])?).map_err(|_| INVALID)?;
            self.view(Tab::Outbox);
            self.choices = values
                .iter()
                .map(|v| {
                    let k = v["id"].as_str().ok_or(INVALID)?;
                    Ok((
                        format!(
                            "{} · {} · {}",
                            v["action"].as_str().unwrap_or(""),
                            v["state"].as_str().unwrap_or(""),
                            k
                        ),
                        k.into(),
                    ))
                })
                .collect::<Reply<Vec<_>>>()?;
            self.data = if self.choices.is_empty() {
                "확인할 요청이 없습니다.".into()
            } else {
                format!(
                    "{}건 · 접수 확인은 도착하지 않은 요청의 전송 창을 닫습니다. 접수 여부가 불명확하면 실행·영수증부터 확인하세요.",
                    self.choices.len()
                )
            };
        } else if self.tab == Tab::Outbox {
            match cmd {
                "rt.outbox.inspect" => {
                    let key = self.field(args)?.to_owned();
                    let row: Value = serde_json::from_str(&call("outbox", &["inspect", &key])?)
                        .map_err(|_| INVALID)?;
                    self.ticket = key;
                    self.path = row["run"].as_str().unwrap_or_default().to_owned();
                    self.data = format!(
                        "{}\n{}  ·  {}\n{}\n{}",
                        self.ticket,
                        row["action"].as_str().ok_or(INVALID)?,
                        row["state"].as_str().ok_or(INVALID)?,
                        self.path,
                        row["hint"].as_str().ok_or(INVALID)?
                    );
                }
                "rt.outbox.ack" if !self.ticket.is_empty() && self.field(args)? == self.ticket => {
                    call("outbox", &["ack", &self.ticket])?;
                    return self.delivery("rt.outbox", &[]);
                }
                "rt.outbox.run"
                    if !self.ticket.is_empty()
                        && self.field(args)? == self.ticket
                        && !self.path.is_empty() =>
                {
                    self.open(&self.path.clone())?
                }
                _ => return Err(INVALID.into()),
            }
        } else {
            return Err(INVALID.into());
        }
        Ok(String::new())
    }
    pub(super) fn outbox_page(&self) -> Page {
        let mut q = Page::new("요청 기록 · 응답 복구", &self.data);
        if !self.choices.is_empty() {
            q.choice("요청", &self.ticket, &self.choices);
            q.btn("접수 확인", "rt.outbox.inspect");
            if !self.ticket.is_empty() {
                if !self.path.is_empty() {
                    q.btn("연결된 실행", "rt.outbox.run");
                }
                q.confirm(
                    "확인 완료",
                    "rt.outbox.ack",
                    "실행 상태와 기록을 확인했나요? 요청은 다시 보내지 않습니다.",
                );
            }
        }
        q.btn("미확인", "rt.outbox");
        q.btn("최근 전체", "rt.outbox.all");
        q.btn("실행 목록", "rt.list");
        q
    }
}
