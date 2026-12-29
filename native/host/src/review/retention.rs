//! PC-only retention notices. The transaction log is always protected.
//! Only optional checkpoints on terminal runs with no pending Undo can expire.
use super::*;
use serde_json::{Value, json};
const DAY: u64 = 86400;
const BAD: &str = "BACKUP_ACTION";
const CHANGED: &str = "BACKUP_PREVIEW_STALE";
#[derive(Serialize, Deserialize, Default, Clone)]
struct Entry {
    pinned: bool,
    due: u64,
    seal: String,
    expired: u64,
    #[serde(default)]
    removed: u64,
}
#[derive(Serialize, Deserialize)]
struct Policy {
    days: u64,
    warning: u64,
    capacity: u64,
    revision: u64,
    marks: BTreeMap<String, Entry>,
}
impl Default for Policy {
    fn default() -> Self {
        Self {
            days: 0,
            warning: 7,
            capacity: 0,
            revision: 0,
            marks: BTreeMap::new(),
        }
    }
}
impl Policy {
    fn valid(&self) -> bool {
        self.days <= 3650 && (1..=90).contains(&self.warning) && self.capacity <= 1048576
    }
    fn plan(&self, created: u64, now: u64) -> u64 {
        created
            .saturating_add(self.days * DAY)
            .max(now.saturating_add(self.warning * DAY))
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Point {
    created: u64,
    label: String,
    images: Vec<(String, Option<String>)>,
}
struct Item {
    run: String,
    id: String,
    size: u64,
    created: u64,
    seal: String,
    protected: bool,
    checkpoint: bool,
}
impl Item {
    fn ident(&self) -> String {
        format!("{}:{}", self.run, self.id)
    }
    fn allowed(&self, p: &Policy, now: u64) -> (&'static str, u64, Vec<&'static str>) {
        let b = p.marks.get(&self.ident()).cloned().unwrap_or_default();
        let mut actions = vec![if b.pinned { "unpin" } else { "pin" }];
        if b.due > 0 && b.expired == 0 {
            actions.push("cancel")
        }
        let auto = self.created.saturating_add(p.days * DAY);
        let suggested = if p.days == 0 { 0 } else { auto };
        if b.removed != 0 {
            return ("정리 후 변경 · 보호", 0, vec![]);
        }
        if b.pinned {
            return ("고정 보호", 0, actions);
        }
        if self.protected || !self.checkpoint {
            return ("필수 보호", 0, actions);
        }
        if (b.expired > 0 || b.due > 0) && b.seal != self.seal {
            return ("파일 변경 · 보호", 0, actions);
        }
        if b.expired > 0 {
            actions.push("cleanup");
            return ("정리 보류", b.expired, actions);
        }
        if b.due > 0 {
            if now >= b.due {
                actions.push("retire");
                return ("만료 검토 가능", b.due, actions);
            }
            return ("사전 안내 중", b.due, actions);
        }
        if p.days > 0 {
            actions.push("schedule");
            if now >= auto {
                return ("기한 경과", auto, actions);
            }
            if now.saturating_add(p.warning * DAY) >= auto {
                return ("기한 임박", auto, actions);
            }
        }
        ("보관 중", suggested, actions)
    }
}
fn date(t: u64) -> String {
    if t == 0 {
        return "—".into();
    }
    chrono::DateTime::from_timestamp(t as i64, 0).map_or_else(
        || "—".into(),
        |s| {
            s.with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M")
                .to_string()
        },
    )
}
impl Core {
    fn inventory(&self) -> Result<(Vec<Item>, usize)> {
        let mut result = vec![];
        let mut blocked = 0;
        for (id, r) in &self.runs {
            if check_visible(r).is_err() {
                continue;
            }
            let ws = r.workspace();
            let Ok((_, size, receipt)) = ws.backup_info() else {
                blocked += 1;
                continue;
            };
            result.push(Item {
                run: id.clone(),
                id: receipt.clone(),
                seal: receipt,
                size: size as u64,
                created: r.created(),
                protected: true,
                checkpoint: false,
            });
            let open = !matches!(r.state(), "cancelled" | "completed" | "undone" | "restored")
                || r.count() != 0
                || self.ops.busy(id)
                || !r.bot().is_empty();
            let entries = fs::read_dir(r.folder()).map_err(|_| BAD)?;
            for e in entries {
                let name = e.map_err(|_| BAD)?.file_name();
                let Some(k) = name
                    .to_str()
                    .and_then(|s| s.strip_prefix("point-"))
                    .and_then(|s| s.strip_suffix(".json"))
                else {
                    continue;
                };
                let Ok((seal, raw)) = ws.point_info(k) else {
                    blocked += 1;
                    continue;
                };
                let Ok(point) = serde_json::from_slice::<Point>(&raw) else {
                    blocked += 1;
                    continue;
                };
                if point.label.is_empty() || point.images.is_empty() || point.created == 0 {
                    blocked += 1;
                    continue;
                }
                result.push(Item {
                    run: id.clone(),
                    id: k.to_string(),
                    seal,
                    size: raw.len() as u64,
                    created: point.created,
                    protected: open,
                    checkpoint: true,
                });
            }
        }
        result.sort_by_key(|v| std::cmp::Reverse(v.created));
        Ok((result, blocked))
    }
    pub(super) fn backups(&self, args: &[&str]) -> Result<String> {
        let path = self.dir.join("retention.json");
        let mut p: Policy = if path.try_exists().map_err(|_| BAD)? {
            read_json(&path)?
        } else {
            Policy::default()
        };
        if !p.valid() {
            return Err(BAD.into());
        }
        let rev = digest(&serde_json::to_vec(&p).map_err(|_| BAD)?)?;
        if let ["rule", version, days, warn, cap] = args {
            if *version != rev {
                return Err(CHANGED.into());
            }
            p.days = days.parse().map_err(|_| BAD)?;
            p.warning = warn.parse().map_err(|_| BAD)?;
            p.capacity = cap.parse().map_err(|_| BAD)?;
            if !p.valid() {
                return Err(BAD.into());
            }
            for b in p.marks.values_mut() {
                if b.expired == 0 {
                    b.due = 0;
                    b.seal.clear()
                }
            }
            p.revision = p.revision.saturating_add(1);
            save(&path, &p)?;
            return Ok("OK".into());
        }
        let (items, blocked) = self.inventory()?;
        let now = epoch();
        let mut rows = Vec::<Value>::new();
        let (mut total, mut protected, mut ready) = (0u64, 0u64, 0u64);
        let (query, filter) = match args {
            [] => ("".to_string(), false),
            ["find", q, f @ ("all" | "due")] if q.len() <= 64 => {
                (q.to_ascii_lowercase(), *f == "due")
            }
            [_, _, _, _] => ("".to_string(), false),
            _ => return Err(BAD.into()),
        };
        for row in items {
            let name = row.ident();
            let r = &self.runs[&row.run];
            let (status, due, actions) = row.allowed(&p, now);
            let stamp = digest(
                &serde_json::to_vec(&(
                    &rev,
                    &name,
                    r.state(),
                    r.key(),
                    &row.seal,
                    status,
                    due,
                    &actions,
                ))
                .map_err(|_| BAD)?,
            )?;
            if let [action, id, receipt, key] = args {
                if row.run != *id || row.id != *receipt {
                    continue;
                }
                if stamp != *key || !actions.contains(action) {
                    return Err(CHANGED.into());
                }
                let next = p.plan(row.created, now);
                p.revision = p.revision.saturating_add(1);
                let b = p.marks.entry(name.clone()).or_default();
                match *action {
                    "pin" => {
                        b.pinned = true;
                        b.due = 0
                    }
                    "unpin" => b.pinned = false,
                    "schedule" => {
                        b.due = next;
                        b.seal = row.seal
                    }
                    "cancel" => {
                        b.due = 0;
                        b.seal.clear()
                    }
                    "retire" | "cleanup" => {
                        if *action == "retire" {
                            b.expired = now;
                            b.due = 0;
                            save(&path, &p)?
                        }
                        if r.workspace().retire_point(&row.id, &row.seal).is_err() {
                            return Ok(
                                "정리 보류 · 잠금과 작업 상태를 확인하고 다시 요청하세요.".into()
                            );
                        }
                        p.marks.get_mut(&name).ok_or(BAD)?.removed = now;
                    }
                    _ => return Err(BAD.into()),
                }
                save(&path, &p)?;
                return Ok("OK".into());
            }
            total += row.size;
            if status.contains("보호") {
                protected += row.size
            }
            if actions.iter().any(|s| matches!(*s, "retire" | "cleanup")) {
                ready += row.size
            }
            if !name.contains(&query) || filter && (due == 0 || status == "보관 중") {
                continue;
            }
            let kind = if row.checkpoint {
                "체크포인트"
            } else {
                "필수 원본 기록"
            };
            if rows.len() < 250 {
                rows.push(json!({"run":row.run,"receipt":row.id,"stamp":stamp,"actions":actions,
                    "label":format!("{status} · {kind} · {} B · {} · {}",row.size,row.run,row.id),
                    "detail":format!("{status} · {kind} · {}\n실행  {}\n영수증  {}\n생성  {}    기한  {}\n{} B",r.state(),row.run,row.id,date(row.created),date(due),row.size)}));
            }
        }
        if args.len() == 4 {
            return Err(CHANGED.into());
        }
        if !filter {
            for (name, b) in &p.marks {
                if b.removed == 0 || !name.contains(&query) || rows.len() >= 250 {
                    continue;
                }
                let Some((run, id)) = name.split_once(':') else {
                    continue;
                };
                if !self.runs.get(run).is_some_and(|r| check_visible(r).is_ok()) {
                    continue;
                }
                let stamp = digest(format!("{rev}-{name}").as_bytes())?;
                rows.push(json!({"run":run,"receipt":id,"stamp":stamp,"actions":[],
                "label":format!("정리 완료 · 체크포인트 · {run} · {id}"),
                "detail":format!("실행  {run}\n영수증  {id}\n만료  {} · 정리  {}",date(b.expired),date(b.removed))}));
            }
        }
        let alert = if p.capacity > 0 && total >= p.capacity * 1048576 {
            " · 용량 기준 도달"
        } else {
            ""
        };
        Ok(json!({"revision":rev,"days":p.days,"warning":p.warning,"capacity":p.capacity,"rows":rows,
         "summary":format!("확인된 백업 {total} B{alert}\n보호 {protected} B · 정리 가능 {ready} B · 확인 보류 {blocked}건\n보관 {}일 · 사전 안내 {}일 · 용량 알림 {} MiB\n원본 복구 기록과 Undo는 항상 보호합니다. 종료된 실행의 선택 체크포인트만 만료할 수 있습니다. 자동 삭제는 없습니다. 최근 최대 250건을 표시합니다.",p.days,p.warning,p.capacity)}).to_string())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn notices_never_expire_automatically_and_tx_records_are_protected() {
        let mut p = Policy {
            days: 3,
            warning: 1,
            ..Policy::default()
        };
        let mut r = Item {
            run: "one".into(),
            id: "two".into(),
            created: DAY,
            size: 100,
            seal: "x".into(),
            protected: false,
            checkpoint: true,
        };
        assert_eq!(r.allowed(&p, 7 * DAY).0, "기한 경과");
        assert_eq!(p.plan(DAY, 7 * DAY), 8 * DAY);
        assert_eq!(p.plan(DAY, DAY), 4 * DAY);
        p.marks.insert(
            r.ident(),
            Entry {
                due: 8 * DAY,
                seal: "x".into(),
                ..Entry::default()
            },
        );
        assert!(!r.allowed(&p, 8 * DAY - 1).2.contains(&"retire"));
        assert!(r.allowed(&p, 8 * DAY).2.contains(&"retire"));
        r.protected = true;
        assert!(!r.allowed(&p, 9 * DAY).2.contains(&"retire"));
        r.protected = false;
        r.checkpoint = false;
        assert!(!r.allowed(&p, 9 * DAY).2.contains(&"retire"));
    }
}
