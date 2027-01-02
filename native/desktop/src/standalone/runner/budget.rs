//! Project API guard. Selecting a different node or entering this panel
//! invalidates any PC send ticket. Editing a budget never sends a request.
use super::{INVALID, Reply, Runner, Tab, call, displayable};
use crate::standalone::ui::Page;

#[derive(Default)]
pub(super) struct Panel {
    run: String,
    node: String,
    rev: String,
    limit: String,
    input: String,
    output: String,
    hold: String,
}
impl Panel {
    fn load(run: &str, node: &str, text: &str) -> Reply<(Self, String)> {
        let (header, body) = text.split_once('\n').ok_or(INVALID)?;
        let fields: Vec<_> = header.split('\t').collect();
        let [rev, limit, input, output, hold] = fields.as_slice() else {
            return Err(INVALID.into());
        };
        if rev.parse::<u64>().is_err()
            || !hold.is_empty()
                && (hold.len() != 32 || !hold.bytes().all(|c| c.is_ascii_hexdigit()))
        {
            return Err(INVALID.into());
        }
        Ok((
            Self {
                run: run.into(),
                node: node.into(),
                rev: rev.to_string(),
                limit: limit.to_string(),
                input: input.to_string(),
                output: output.to_string(),
                hold: hold.to_string(),
            },
            body.into(),
        ))
    }
}
impl Runner {
    pub(super) fn budget_action(&mut self, cmd: &str, fields: &[String]) -> Reply<String> {
        let run = &self.snap.run;
        let b = &self.budget;
        let mut selected = self.current;
        let mut notice = String::new();
        if cmd == "rt.budget" && self.tab != Tab::Budget {
            if !self.step()?.paid() {
                selected = self
                    .snap
                    .steps
                    .iter()
                    .position(|s| s.paid())
                    .ok_or(INVALID)?;
            }
        } else {
            if self.tab != Tab::Budget
                || b.run != *run
                || self.step()?.id != b.node
                || !self.step()?.paid()
            {
                return Err(INVALID.into());
            }
            match cmd {
                "rt.budget_save" => {
                    let [limit, input, output, ..] = fields else {
                        return Err(INVALID.into());
                    };
                    call(
                        "usage",
                        &["budget", "set", run, &b.node, &b.rev, limit, input, output],
                    )?;
                    notice = "프로젝트 예산을 저장했습니다.".into();
                }
                "rt.budget_reconcile" if !b.hold.is_empty() => {
                    let [_, _, _, cost] = fields else {
                        return Err(INVALID.into());
                    };
                    call(
                        "usage",
                        &["budget", "reconcile", run, &b.node, &b.rev, &b.hold, cost],
                    )?;
                    notice = "미확정 비용을 정산했습니다.".into();
                }
                "rt.budget_next" => {
                    let len = self.snap.steps.len();
                    selected = (1..=len)
                        .map(|i| (self.current + i) % len)
                        .find(|i| self.snap.steps[*i].paid())
                        .ok_or(INVALID)?;
                }
                "rt.budget" => (),
                _ => return Err(INVALID.into()),
            }
        }
        let id = &self.snap.steps[selected].id;
        let text = displayable(call("usage", &["budget", "get", run, id])?)?;
        let (panel, body) = Panel::load(run, id, &text)?;
        self.current = selected;
        self.view(Tab::Budget);
        self.budget = panel;
        self.data = body;
        Ok(notice)
    }
    pub(super) fn budget_page(&self) -> Page {
        let b = &self.budget;
        let s = &self.snap.steps[self.current];
        let mut p = Page::new(
            "프로젝트 예산 · 직접 API",
            format!(
                "{} / {} · {}\n{}\n\n같은 폴더의 모든 실행에 누적됩니다. 0달러는 전송을 중지합니다. 입력과 출력 단가는 100만 토큰당 USD로 소수 셋째 자리까지 입력하세요. 사용자가 입력한 요율을 사용하므로 실제 청구액과 다를 수 있습니다. 로그인 CLI 및 로컬 모델은 제외됩니다.",
                s.provider, s.model, s.label, self.data
            ),
        );
        p.entry("누적 한도 USD", 'e', &b.limit);
        p.entry("입력 단가", 'e', &b.input);
        p.entry("출력 단가", 'e', &b.output);
        p.confirm("예산 저장","rt.budget_save","폴더 전체의 누적 한도와 이 모델의 단가를 저장할까요? 앞서 사용한 금액과 진행 중인 예약은 유지됩니다.");
        if !b.hold.is_empty() {
            p.entry("확인한 청구 USD", 'e', "");
            p.confirm("미확정 정산","rt.budget_reconcile","제공사에서 확인한 이 호출의 금액을 반영하고 해당 예약을 해제할까요? 예산 설정 변경은 별도로 저장하세요.");
        }
        if self.snap.steps.iter().filter(|s| s.paid()).count() > 1 {
            p.btn("다음 API 노드", "rt.budget_next");
        }
        p.btn("새로고침", "rt.budget");
        p.btn("사용량", "rt.usage");
        p
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn panel_separates_settings_and_confirmed_charges() {
        let (empty, _) = Panel::load("r", "n", "0\t\t\t\t\nnew").unwrap();
        assert!(empty.limit.is_empty() && empty.hold.is_empty());
        let (saved, body) = Panel::load(
            "r",
            "n",
            &format!("7\t4.20\t1.500\t2.050\t{}\nproject", "a".repeat(32)),
        )
        .unwrap();
        assert_eq!(saved.rev, "7");
        assert_eq!(saved.output, "2.050");
        assert_eq!(saved.hold.len(), 32);
        assert_eq!(body, "project");
        assert!(Panel::load("r", "n", "1\t2\t3\t4\tbad\n").is_err());
    }
}
