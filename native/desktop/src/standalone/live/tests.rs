use super::*;
use dd_observer::stream::Mirror;
use std::cell::RefCell;
#[test]
fn edge_labels_carry_both_ports_and_preserve_limited_legacy_status() {
    let header = "running\t\t\t1\t0\t0";
    let steps = "\na\tdone\t\tA\tcode\t0\t0\t\tt1\t\t100\t28\t\nb\tready\t\tB\tcheck\t300\t0\ta\tt2\t\t100\t28\t";
    let edges = r#"[{"from":"a.patch","to":"b.patches"}]"#;
    let live = Snapshot::parse("run", &format!("{header}\t\t{edges}{steps}")).unwrap();
    assert_eq!(live.labels, ["patch → patches"]);
    assert!(live.graph().ends_with(&encode("patch → patches")));
    let old = Snapshot::parse("run", &format!("{header}{steps}")).unwrap();
    assert_eq!(live.links, old.links);
    assert_eq!(old.labels, [""]);
}

const STATUS: &str = concat!(
    "running\t\t대기\n",
    "d1\tdone\tollama\t계획\tplan\t0\t0\t\ta0\tgemma4\t100\t28\t\n",
    "d2\trunning\tcodex\t구현\tcode\t10\t20\td1\ta1\t\t100\t28\tpty\n",
    "d3\trunning\tclaude\t테스트\ttest\t10\t40\td1\ta2\t\t100\t28\tpty",
);
#[test]
fn projected_roles_separate_overlaps_without_mutating_workflow_coordinates() {
    let mut live = Snapshot::parse("run", STATUS).unwrap();
    let pos = live.display_positions();
    assert!(pos[1].0 > pos[0].0 && pos[2].0 == pos[1].0);
    assert!(pos[1].1.abs_diff(pos[2].1) >= 112);
    assert_eq!(live.steps[1].x, 10);
    live.steps[1].x = 433;
    live.steps[2].x = 813;
    assert_eq!(live.display_positions()[1], (433, 20));
}
#[test]
fn snapshots_pin_the_correct_attempt_and_reject_malformed_edges() {
    let mut snap = Snapshot::parse("run", STATUS).unwrap();
    assert_eq!(snap.next(0), 1);
    assert_eq!(snap.next(2), 2);
    assert!(Snapshot::parse("run", &STATUS.replace("\td1\t", "\td4\t")).is_err());
    assert!(Snapshot::parse("run", &STATUS.replace("d2", "d3")).is_err());
    let mirror = RefCell::new(Mirror::default());
    let apply = |s: String| {
        mirror.borrow_mut().apply(&s).unwrap();
        true
    };
    apply(snap.graph());
    apply("S\t2".into());
    let mut slot = Slot::default();
    assert!(slot.screen(
        0,
        1,
        &snap.steps[1],
        "한글\n\x1b[2J\nRESET\t9".into(),
        &apply
    ));
    assert_eq!(mirror.borrow().node(0), Some(1));
    assert_eq!(mirror.borrow().graph().nodes[1].parent, "d1");
    let text = mirror
        .borrow()
        .pane(0)
        .unwrap()
        .terminal()
        .screen()
        .contents();
    assert!(text.contains("한글"));
    assert!(text.contains("[2J"));
    snap.steps[1].attempt = "a3".into();
    apply(snap.graph());
    assert!(mirror.borrow().pane(0).is_none());
    let mut next = snap.steps[1].clone();
    next.cols = 420;
    next.rows = 190;
    let all = (0..190)
        .map(|_| format!("{}\n", "한".repeat(420)))
        .collect::<String>();
    assert!(slot.screen(0, 1, &next, all, &apply));
    assert!(mirror.borrow().pane(0).unwrap().cursor() > 1);
    assert!(slot.clear(0, &apply));
    assert!(mirror.borrow().pane(0).is_none());
}
#[test]
fn reset_is_monotonic_and_bound_to_changes_of_run() {
    let mut feed = Feed::default();
    let log = RefCell::new(Vec::new());
    for run in ["", "r1", "r1", "r2", "", "r1"] {
        feed.attach(run, &|s| {
            log.borrow_mut().push(s);
            true
        });
    }
    assert_eq!(
        *log.borrow(),
        ["RESET\t1", "RESET\t2", "RESET\t3", "RESET\t4"]
    );
}
#[test]
fn checks_bridge_live_role_tree_without_bypassing_dependency_edges() {
    let snapshot=Snapshot::parse("run",&format!("{STATUS}\nd4\tdone\t\t검사\tcheck\t15\t5\td2\ta3\t\t100\t28\t\nd5\trunning\tcodex\t검토\treview\t18\t5\td4\ta4\t\t100\t28\tpty")).unwrap();
    assert_eq!(snapshot.agent_parents(), ["", "d1", "d1", "", "d2"]);
    let mut mirror = Mirror::default();
    mirror.apply(&snapshot.graph()).unwrap();
    assert_eq!(mirror.graph().nodes[4].parent, "d2");
    assert!(
        mirror
            .graph()
            .edges
            .iter()
            .any(|e| e.from == 3 && e.to == 4)
    );
    assert!(
        !mirror
            .graph()
            .edges
            .iter()
            .any(|e| e.from == 1 && e.to == 4)
    );
}
