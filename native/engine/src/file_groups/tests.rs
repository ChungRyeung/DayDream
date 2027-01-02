use super::*;

fn arr<const N: usize>(items: [&str; N]) -> V {
    V::Arr(items.into_iter().map(V::from).collect())
}

#[test]
fn absent_is_not_proof_of_a_write() {
    let observed = |before: bool, confirmed: bool, reverted: bool| {
        observe(&V::object([
            ("actual", "absent".into()),
            ("before", if before { "old" } else { "absent" }.into()),
            ("after", if before { "absent" } else { "new" }.into()),
            ("restored", if before { "" } else { "absent" }.into()),
            ("absent", true.into()),
            ("existed", before.into()),
            ("confirmed", confirmed.into()),
            ("reverted", reverted.into()),
        ]))
    };
    assert_eq!(
        observed(true, false, false),
        Err("FILE_DELETION_UNCONFIRMED")
    );
    assert_eq!(observed(true, true, false), Ok(1_i64.into()));
    assert_eq!(
        observed(false, true, false),
        Err("FILE_DELETION_UNCONFIRMED")
    );
    assert_eq!(observed(false, true, true), Ok(2_i64.into()));
}

#[test]
fn case_sensitive_position_requires_one_unambiguous_file() {
    let observed = |locations: V| {
        position(&V::object([
            ("route", arr(["A", "tmp", "a"])),
            ("locations", locations),
        ]))
    };
    assert_eq!(
        observed(arr(["tmp"])).unwrap().get("index"),
        Some(&1_i64.into())
    );
    assert_eq!(observed(arr(["A", "a"])), Err("MOVE_CONFLICT"));
    assert_eq!(observed(arr(["foreign"])), Err("MOVE_CONFLICT"));
}

#[test]
fn case_change_is_two_steps_with_a_fenced_generation() {
    let request = |current: &str| {
        claim(&V::object([
            ("kind", "move".into()),
            ("state", "applied".into()),
            ("action", "undo".into()),
            ("offline", false.into()),
            ("expected", "digest".into()),
            ("confirm", "digest".into()),
            ("generation", "a".into()),
            ("current", current.into()),
            ("index", 2_i64.into()),
            ("count", 3_i64.into()),
        ]))
    };
    assert_eq!(request("b"), Err("STALE_CONFIRMATION"));
    assert_eq!(
        request("a").unwrap().get("steps"),
        Some(&V::Arr(vec![1_i64.into(), 0_i64.into()]))
    );
}

#[test]
fn no_overlapping_or_duplicate_units() {
    let request = |second: V| {
        overlap(&V::object([(
            "units",
            V::Arr(vec![
                V::Arr(vec![arr(["p", "q"]), arr(["p", "q"])]),
                V::Arr(vec![second]),
            ]),
        )]))
    };
    assert_eq!(request(arr(["p", "x"])), Ok(true.into()));
    for value in [arr(["p"]), arr(["p", "q"]), arr(["p", "q", "d"])] {
        assert_eq!(request(value), Err("OVERLAPPING_WORKSPACE"));
    }
}

#[test]
fn reverse_completed_files_then_code_without_replaying_unsettled_children() {
    let request = |s: &str, action: &str| {
        order(&V::object([
            ("action", action.into()),
            ("code", "applied".into()),
            ("hasCode", true.into()),
            ("codeExpired", false.into()),
            (
                "files",
                V::Arr(
                    ["applied", s, "applied"]
                        .iter()
                        .map(|x| V::object([("state", (*x).into()), ("expired", false.into())]))
                        .collect(),
                ),
            ),
        ]))
    };
    let ok = request("aborted", "undo").unwrap();
    assert_eq!(
        ok.get("indices"),
        Some(&V::Arr(vec![2_i64.into(), 0_i64.into()]))
    );
    assert_eq!(ok.get("code"), Some(&true.into()));
    for a in ["resume", "undo", "close"] {
        assert_eq!(request("partial", a), Err("SEPARATE_RECOVERY_REQUIRED"));
    }
    assert_eq!(
        request("partial", "offline").unwrap().get("pending"),
        Some(&V::Arr(vec![1_i64.into()]))
    );
}

#[test]
fn ownership_and_rollback_fences() {
    let parent = V::object([
        ("receipt", "batch-id".into()),
        ("parent", "".into()),
        ("epoch", "epoch".into()),
        ("mine", true.into()),
        ("area", "digest".into()),
        ("paths", arr(["project", "base"])),
        ("lineage", arr(["inode", "disk"])),
        ("repo", "repo".into()),
    ]);
    let request = |key: &str, epoch: &str| {
        fence::evaluate(&V::object([
            ("action", "check".into()),
            ("receipt", "".into()),
            ("epoch", "".into()),
            ("parent", key.into()),
            ("parentEpoch", epoch.into()),
            ("area", "digest".into()),
            ("paths", arr(["dir", "project", "base"])),
            ("lineage", arr(["child", "inode", "disk"])),
            ("repo", "repo".into()),
            ("markers", V::Arr(vec![parent.clone()])),
        ]))
    };
    assert_eq!(request("", ""), Err("WORKSPACE_LOCKED"));
    assert_eq!(request("batch-id", "old"), Err("OWNERSHIP_UNCONFIRMED"));
    assert_eq!(request("batch-id", "epoch"), Ok(true.into()));
    let check = |revision: i64| {
        fence::checkpoints(&V::object([(
            "rows",
            V::Arr(vec![V::object([
                ("revision", 2_i64.into()),
                ("current", revision.into()),
                ("expected", "x".into()),
                ("actual", "y".into()),
            ])]),
        )]))
    };
    assert_eq!(check(1), Err("UNSAFE_DOWNGRADE"));
    assert_eq!(check(2), Err("UNSAFE_DOWNGRADE"));
    assert_eq!(check(3), Ok(true.into()));
}
