use super::*;
use serde_json::Value;
fn tr(kr: &'static str, en: &'static str) -> &'static str {
    if english() { en } else { kr }
}
fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
fn request(args: &[&str]) -> Reply<Value> {
    serde_json::from_str(&call("resource", args)?).map_err(|_| ERR.into())
}
fn comparison(v: &Value) -> String {
    let copy = text(v, "copy");
    let original = text(v, "original");
    let a = copy.lines().collect::<Vec<_>>();
    let b = original.lines().collect::<Vec<_>>();
    let first = a
        .iter()
        .zip(&b)
        .position(|(x, y)| x != y)
        .unwrap_or(a.len().min(b.len()));
    let different = if copy == original {
        tr("동일", "Identical").into()
    } else {
        format!(
            "{} {}",
            tr("첫 차이 · 행", "First change · line"),
            first + 1
        )
    };
    let conflicts = v["conflicts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "{}\n{}\n{}  ·  {}  ·  {}\n{}  {}\n\n{}  {}\n{}\n\n{}  {}\n{}",
        text(v, "key"),
        text(v, "source"),
        if v["plugin"] == true {
            tr("플러그인 선언 고정", "Pinned plugin manifest")
        } else {
            tr("사용자 등록", "User registration")
        },
        if v["managed"] == true {
            tr("관리본 사용 중", "Managed copy active")
        } else {
            tr("원본 사용 중", "Original active")
        },
        different,
        tr("같은 이름·출처·내용", "Name, source or content conflicts"),
        conflicts,
        tr(
            "관리본 · 로컬 모델 전용",
            "Managed copy · local models only"
        ),
        text(v, "selected"),
        copy,
        tr("현재 원본", "Current original"),
        text(v, "digest"),
        if original.is_empty() {
            tr(
                "원본을 안전하게 읽을 수 없습니다.",
                "Original cannot be read safely.",
            )
        } else {
            original
        }
    )
}
impl Materials {
    pub(super) fn version_page(&self) -> Option<Page> {
        if let Some(roots) = &self.roots {
            let mut q = Page::new(
                tr("추가 검색 폴더", "Additional search folders"),
                tr(
                    "선택한 폴더와 skills·hooks 하위 선언만 검색합니다. 등록과 실행은 별도입니다. 폴더를 빼도 원본은 유지됩니다.",
                    "Find declarations in this directory and its skills and hooks folders. Registration and execution are separate. Removing a root preserves files.",
                ),
            );
            q.entry(tr("폴더 절대 경로", "Absolute directory"), 'e', "");
            q.btn(tr("검색 폴더 추가", "Add root"), "res.root-add");
            if !roots.is_empty() {
                q.choice(tr("검색 폴더", "Folders"), "", roots);
                q.btn(tr("검색에서 제외", "Remove root"), "res.root-remove");
            }
            q.btn(tr("자료 찾기", "Discover"), "res.discover");
            q.btn(tr("자료 목록", "Materials"), "res.list");
            return Some(q);
        }
        let v = self.version.as_ref()?;
        let mut q = Page::new(
            tr("스킬 원본 · 버전 비교", "Skill source & versions"),
            comparison(v),
        );
        let choices = v["versions"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|v| {
                let key = text(v, "digest");
                (format!("{}  ·  {}", v["at"], key), key.to_owned())
            })
            .collect::<Vec<_>>();
        if !choices.is_empty() {
            q.choice(
                tr("비교할 승인본", "Approved version"),
                text(v, "selected"),
                &choices,
            );
            q.btn(
                tr("선택 버전 비교", "Compare selected version"),
                "res.version-select",
            );
        }
        if !text(v, "selected").is_empty() {
            q.confirm(tr("표시된 관리본 복원","Restore displayed copy"),"res.restore",
                tr("표시한 관리본을 활성화할까요? 원본 파일은 바뀌지 않습니다. 다른 버전을 지정한 역할은 다시 연결해야 합니다.","Activate the displayed copy and preserve the original? Roles pinned to other versions must be rebound."));
        }
        if !text(v, "digest").is_empty() {
            q.confirm(tr("원본 검토 · 승인","Approve displayed original"),"res.approve-current",
                tr("현재 원본을 새 승인본으로 보관하고 활성화할까요? 기존 노드의 고정 버전은 자동으로 바뀌지 않습니다.","Save and activate the displayed original? Pinned nodes will not be updated automatically."));
        }
        q.btn(tr("자료 목록", "Materials"), "res.list");
        Some(q)
    }
    pub(super) fn version_action(&mut self, cmd: &str, args: &[String]) -> Reply<()> {
        let f = |i: usize| args.get(i).map(|s| s.trim()).ok_or(ERR);
        match cmd {
            "res.roots" | "res.root-add" | "res.root-remove" => {
                let rows = match cmd {
                    "res.root-add" => request(&["root-add", f(0)?])?,
                    "res.root-remove" => request(&["root-remove", f(1)?])?,
                    _ => request(&["roots"])?,
                };
                self.roots = Some(
                    rows.as_array()
                        .ok_or(ERR)?
                        .iter()
                        .filter_map(Value::as_str)
                        .map(|s| (s.into(), s.into()))
                        .collect(),
                );
            }
            "res.versions" => {
                self.selected = f(0)?.parse().map_err(|_| ERR)?;
                let item = self
                    .list
                    .get(self.selected)
                    .filter(|s| s.kind == 0)
                    .ok_or("스킬을 선택하세요.")?;
                self.version = Some(request(&["versions", &item.key])?);
            }
            "res.version-select" => {
                let v = self.version.as_ref().ok_or(ERR)?;
                self.version = Some(request(&["versions", text(v, "key"), f(0)?])?);
            }
            "res.approve-current" | "res.restore" => {
                let v = self.version.as_ref().ok_or(ERR)?;
                let restore = cmd == "res.restore";
                let digest = text(v, if restore { "selected" } else { "digest" });
                if digest.is_empty() || restore && digest != f(0)? {
                    return Err("비교할 버전을 열고 내용을 먼저 검토하세요.".into());
                }
                let key = call(
                    "resource",
                    &[
                        if restore {
                            "restore"
                        } else {
                            "approve-current"
                        },
                        text(v, "key"),
                        digest,
                    ],
                )?;
                self.load()?;
                self.selected = self
                    .list
                    .iter()
                    .position(|e| e.key == key)
                    .unwrap_or_default();
            }
            _ => return Err(ERR.into()),
        }
        Ok(())
    }
}
