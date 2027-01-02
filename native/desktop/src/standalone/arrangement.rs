use super::{BAD, Result, Screen, State, ui::Page};
use crate::layouts::{self, Layout};
impl State {
    pub(super) fn layout_page(&self) -> Page {
        let l = layouts::current();
        let saved = layouts::list();
        let mut q = Page::new(
            "화면 배치",
            format!(
                "{}\n배치 9개까지 · 순서, 분할 비율, 정렬, 패널 폭만 저장합니다.\n{}",
                l.description(),
                saved
                    .iter()
                    .map(|(s, v)| format!("{s}  ·  {}", v.description()))
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
        );
        q.entry("배치 이름", 'e', "");
        q.choice(
            "왼쪽 화면",
            if l.reversed { "cli" } else { "graph" },
            &[
                ("캔버스".into(), "graph".into()),
                ("참여 CLI".into(), "cli".into()),
            ],
        );
        q.entry("캔버스 폭 · 30~70%", 'e', &l.split.to_string());
        q.entry("오른쪽 패널 폭 · 20~48%", 'e', &l.panel.to_string());
        q.choice(
            "터미널 배치",
            &l.mode.to_string(),
            &[
                ("자동".into(), "0".into()),
                ("세로".into(), "1".into()),
                ("가로".into(), "2".into()),
            ],
        );
        q.btn("현재 화면에 적용", "layout.apply");
        q.confirm(
            "이름으로 저장",
            "layout.save",
            "현재 설정을 적용하고 같은 이름의 배치가 있으면 교체할까요?",
        );
        if !saved.is_empty() {
            q.choice(
                "저장한 배치",
                "",
                &saved
                    .into_iter()
                    .map(|(s, _)| (s.clone(), s))
                    .collect::<Vec<_>>(),
            );
            q.btn("불러오기", "layout.load");
            q.confirm("배치 삭제", "layout.remove", "선택한 배치를 삭제할까요?");
        }
        q.btn("취소", "layout.cancel");
        q
    }
    pub(super) fn arrange_panes(&mut self, cmd: &str, args: &[String]) -> Result<()> {
        match cmd {
            "n40" => {
                if !matches!(self.screen, Screen::Arrangement) {
                    self.before_layout = self.screen;
                    self.screen = Screen::Arrangement;
                }
            }
            "n41" => layouts::update("flip", "", layouts::current())?,
            "layout.cancel" => self.screen = self.before_layout,
            _ => {
                let field = |i: usize| args.get(i).map(|s| s.trim()).ok_or(BAD);
                let op = cmd.strip_prefix("layout.").ok_or(BAD)?;
                let (name, l) = if matches!(op, "apply" | "save") {
                    let value = Layout {
                        split: field(2)?.parse().map_err(|_| BAD)?,
                        panel: field(3)?.parse().map_err(|_| BAD)?,
                        mode: field(4)?.parse().map_err(|_| BAD)?,
                        reversed: field(1)? == "cli",
                    };
                    (
                        field(0)?,
                        Layout::parse(&value.value()).ok_or("배치 비율의 범위를 확인하세요.")?,
                    )
                } else {
                    (field(5)?, layouts::current())
                };
                layouts::update(op, name, l)?;
                if op != "remove" {
                    self.screen = self.before_layout;
                }
            }
        }
        Ok(())
    }
}
