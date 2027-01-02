//! Shared display decisions for reviewed candidates. The writer separately
//! revalidates source, group dependencies, checks, target and receipt on commit.
use super::{V, flag, text};
use std::collections::HashSet;

fn has(rows: &[V], value: &str) -> bool {
    rows.iter().any(|r| r.text() == Some(value))
}
pub(super) fn lock(v: &V) -> Option<V> {
    let id = text(v, "candidate");
    if id.is_none() || text(v, "state") != Some("passed") {
        return Some("검사 통과 필요".into());
    }
    if let Some(winner) = text(v, "winner").filter(|s| !s.is_empty() && Some(*s) != id) {
        return Some(format!("첫 통과 후보 {winner}만 선택 가능").into());
    }
    if let Some(minimum) = v.get("minSuccess").and_then(V::num)
        && v.get("states")?
            .list()?
            .iter()
            .filter(|s| s.text() == Some("passed"))
            .count()
            < (usize::try_from(minimum).ok()?)
    {
        return Some(format!("최소 {minimum}개 후보 통과 필요").into());
    }
    if flag(v, "closed") {
        return Some("종료된 후보".into());
    }
    if let Some(actions) = v.get("allowedActions").and_then(V::list)
        && !(has(actions, "prepare") || has(actions, "approve") && text(v, "selected") == id)
    {
        return Some("현재 단계에서 선택 불가".into());
    }
    Some("".into())
}

pub(super) fn blocker(v: &V) -> Option<V> {
    if let Some(paths) = v
        .get("missingPaths")
        .and_then(V::list)
        .filter(|p| !p.is_empty())
    {
        let labels = paths.iter().map(V::text).collect::<Option<Vec<_>>>()?;
        return Some(format!("함께 선택해야 하는 파일 · {}", labels.join(" · ")).into());
    }
    let reason = text(v, "blocker").unwrap_or("");
    let changed = ["duplicateGroupIds", "unknownGroupIds"]
        .iter()
        .any(|k| v.get(k).and_then(V::list).is_some_and(|a| !a.is_empty()));
    let note = if reason == "CODE_GROUP_REQUIRED" {
        "테스트 외에 코드 변경을 한 묶음 이상 선택하세요."
    } else if reason == "STALE_GROUP" || changed {
        "묶음 목록이 바뀌었거나 중복됐습니다. 후보를 다시 여세요."
    } else if reason.is_empty() && flag(v, "selectionAllowed") {
        ""
    } else {
        "현재 조합으로 준비할 수 없습니다."
    };
    Some(note.into())
}

pub(super) fn matches(v: &V) -> Option<V> {
    let chosen = v.get("ids")?.list()?;
    let provided = v.get("groupIds")?.list()?;
    let a = chosen.iter().map(V::text).collect::<Option<HashSet<_>>>()?;
    let b = provided
        .iter()
        .map(V::text)
        .collect::<Option<HashSet<_>>>()?;
    Some(V::Bool(
        v.get("version")?.num()? == v.get("stateVersion")?.num()?
            && text(v, "id")? == text(v, "candidate")?
            && text(v, "patchHash")? == text(v, "candidatePatchHash")?
            && chosen.len() == provided.len()
            && chosen.len() == a.len()
            && a == b,
    ))
}

#[test]
fn duplicates_cannot_pass_selection() {
    let v = V::object([
        ("version", 2_i64.into()),
        ("stateVersion", 2_i64.into()),
        ("id", "x".into()),
        ("candidate", "x".into()),
        ("patchHash", "a".into()),
        ("candidatePatchHash", "a".into()),
        ("ids", V::Arr(vec!["g".into(), "g".into()])),
        ("groupIds", V::Arr(vec!["g".into(), "g".into()])),
    ]);
    assert_eq!(matches(&v), Some(V::Bool(false)));
}
