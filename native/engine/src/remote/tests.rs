use super::*;
#[test]
fn never_delegate_paid_or_sensitive_approval() {
    for paid in [false, true] {
        for sensitive in [false, true] {
            let v = V::object([
                ("action", "decide".into()),
                ("decision", "allow_once".into()),
                ("current", true.into()),
                ("safe", true.into()),
                ("paid", paid.into()),
                ("sensitive", sensitive.into()),
            ]);
            assert_eq!(actions::confirm(&v).is_ok(), !(paid || sensitive));
        }
    }
}
#[test]
fn immutable_private_and_dependency_guards() {
    for key in ["paidGraph", "private", "cycle", "bot"] {
        let facts = V::object([
            ("kind", "run".into()),
            ("paidGraph", (key == "paidGraph").into()),
            ("private", (key == "private").into()),
            ("cycle", (key == "cycle").into()),
            ("bot", (key == "bot").into()),
            ("sharedBot", false.into()),
        ]);
        assert_eq!(actions::scope(&facts), Ok(false.into()));
    }
}
#[test]
fn preview_is_single_use_and_device_bound() {
    let mut engine = Sessions::default();
    let input = |action: &str, device: &str, digest: &str, now: i64| {
        V::object([
            ("action", action.into()),
            ("device", device.into()),
            ("scope", "listener".into()),
            ("digest", digest.into()),
            ("ticket", "ticket".into()),
            ("now", now.into()),
        ])
    };
    assert_eq!(
        engine.retry(&input("issue", "a", "hash", 0)),
        Ok(V::Num(120000))
    );
    assert_eq!(engine.retry(&input("check", "b", "hash", 1)), Err(EXPIRED));
    assert_eq!(
        engine.retry(&input("consume", "a", "changed", 2)),
        Err("PLAN_CHANGED")
    );
    assert!(engine.retry(&input("consume", "a", "hash", 3)).is_ok());
    assert_eq!(engine.retry(&input("check", "a", "hash", 4)), Err(EXPIRED));
    assert!(engine.retry(&input("issue", "a", "hash", 5)).is_ok());
    assert_eq!(
        engine.retry(&input("check", "a", "hash", 120005)),
        Err(EXPIRED)
    );
}
#[test]
fn pc_tools_never_become_remote_commands() {
    for s in [
        "apply",
        "hook",
        "terminal",
        "exec",
        "confirm-kept",
        "resume",
        "release",
        "delete",
    ] {
        assert!(!actions::allowed(s));
    }
}
#[test]
fn sixth_pair_failure_closes_grant() {
    let row = V::object([
        ("phase", "awaiting_pc".into()),
        ("action", "approve".into()),
        ("expired", false.into()),
        ("matched", false.into()),
        ("failed", V::Num(5)),
    ]);
    assert_eq!(pair(&row).unwrap().get("state"), Some(&"denied".into()));
}
