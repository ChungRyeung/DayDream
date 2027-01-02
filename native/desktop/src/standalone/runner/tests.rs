use super::*;
#[test]
fn focus_retains_the_live_role_and_question_jump() {
    let mut r = fixture();
    r.tab = Tab::Focus;
    assert!(r.pick(1));
    assert!(r.tab == Tab::Focus && r.step().unwrap().id == "d2");
    r.snap.steps[0].state = "question".into();
    let page = r.page();
    assert!(
        page.actions
            .iter()
            .any(|(_, k, _)| *k == "rt.focus.question")
    );
    assert!(work::Form::parse(page.frame(1).strip_prefix("FORM\t").unwrap()).is_some());
    assert_eq!(work::ALT_NAV, [37, 7, 25, 18, 26, 27, 14]);
}
#[test]
fn session_and_candidate_controls_fit_the_native_form() {
    let mut r = fixture();
    for p in [
        "archive",
        "parts",
        "part",
        "editor",
        "legacy",
        "file",
        "home",
        "log",
        "turn",
        "peek",
        "memory",
        "jobs",
        "points",
        "git",
        "compare",
        "hook",
        "script",
        "groups",
        "candidate",
    ] {
        r.desk.page = p;
        r.tab = Tab::Desk;
        r.choices = vec![("선택".into(), "id".into())];
        r.desk.files = r.choices.clone();
        let frame = r.page().frame(1);
        assert!(
            work::Form::parse(frame.strip_prefix("FORM\t").unwrap()).is_some(),
            "{p}"
        );
    }
    r.desk_action("rt.desk_example", &[]).unwrap();
    assert!(r.desk.raw.contains("FanOut"));
}
fn fixture() -> Runner {
    let snap = Snapshot::parse(
        "r1",
        concat!(
            "running\t\t실행 중\n",
            "d1\trunning\tcodex\t구현\tcode\t0\t0\t\ta1\t\t100\t28\tpty\n",
            "d2\trunning\tclaude\t테스트\ttest\t10\t40\td1\ta2\t\t100\t28\tpty",
        ),
    )
    .unwrap();
    Runner {
        snap,
        tab: Tab::Node,
        ..Runner::default()
    }
}
#[test]
fn local_automation_and_rewind_require_idle_state_and_user_confirmation() {
    let snap = Snapshot::parse(
        "run",
        "ready\t\t\t1\nd1\tready\tollama\t계획\tplan\t10\t20\t\ta1\tgemma4\t100\t30\t",
    )
    .unwrap();
    let mut runner = Runner {
        snap,
        tab: Tab::Tools,
        ..Default::default()
    };
    assert!(work::Form::parse(runner.page().frame(2).strip_prefix("FORM\t").unwrap()).is_some());
    runner.act("rt.control", &[]).unwrap();
    let page = runner.page();
    for action in ["rt.auto", "rt.rewind"] {
        assert!(
            page.actions
                .iter()
                .any(|(_, op, confirm)| *op == action && !confirm.is_empty())
        );
    }
    runner.snap.local_only = false;
    assert!(runner.act("rt.auto", &[]).is_err());
    runner.snap.steps[0].mode = "job".into();
    assert!(runner.act("rt.rewind", &[]).is_err());
}
#[test]
fn every_page_fits_v3_and_buttons_with_writes_are_confirmed() {
    let mut runner = fixture();
    for tab in [
        Tab::Quote,
        Tab::Bots,
        Tab::Result,
        Tab::Runs,
        Tab::Cost,
        Tab::Interrupted,
        Tab::Reports,
        Tab::Node,
        Tab::Task,
        Tab::Input,
        Tab::Finish,
        Tab::Tools,
        Tab::Check,
        Tab::Diff,
        Tab::Files,
        Tab::Edit,
        Tab::Propose,
        Tab::Prompt,
        Tab::Mobile,
        Tab::Pair,
        Tab::Share,
    ] {
        runner.tab = tab;
        runner.choices = vec![("표시".into(), "id".into())];
        let page = runner.page();
        let frame = page.frame(1);
        let form = work::Form::parse(frame.strip_prefix("FORM\t").unwrap()).unwrap();
        assert_eq!(form.actions.len(), page.actions.len());
        for (_, op, question) in &page.actions {
            if matches!(
                *op,
                "rt.apply"
                    | "rt.undo"
                    | "rt.recover"
                    | "rt.enable"
                    | "rt.confirm"
                    | "rt.share"
                    | "rt.edit"
                    | "rt.json"
                    | "rt.send"
                    | "rt.accept"
                    | "rt.launch"
                    | "rt.cost_settle"
                    | "rt.resume_prepare"
                    | "rt.cancel"
                    | "rt.test"
            ) {
                assert!(!question.is_empty());
            }
        }
    }
}
#[test]
fn stale_keyboard_and_attempt_rebinding_fail_closed() {
    let mut runner = fixture();
    runner.tab = Tab::Input;
    assert!(runner.raw());
    assert!(runner.key("KEY\t5\t1\t61", 6, 1).is_err());
    assert!(runner.key("KEY\t6\t4\t61", 6, 1).is_err());
    assert!(runner.pick(1));
    assert!(!runner.raw());
    assert_eq!(runner.step().unwrap().id, "d2");
    assert!(runner.key("KEY\t6\t1\t61", 6, 1).is_err());
    runner.snap.steps[1].mode = "job".into();
    assert!(runner.act("rt.input", &[]).is_err());
}
#[test]
fn approval_is_only_visible_for_a_matching_complete_diff() {
    let mut runner = fixture();
    runner.snap.state = "review".into();
    runner.tab = Tab::Diff;
    runner.data = "change".into();
    runner.snap.digest = "0".repeat(64);
    assert!(!runner.can_apply());
    runner.digest = runner.snap.digest.clone();
    runner.decision.allow_fixture();
    assert!(runner.can_apply());
    assert!(
        runner
            .page()
            .actions
            .iter()
            .any(|(_, op, question)| *op == "rt.apply" && !question.is_empty())
    );
    runner.snap.digest = "1".repeat(64);
    assert!(!runner.can_apply());
    assert!(runner.act("rt.apply", &[]).is_err());
    runner.tab = Tab::Mobile;
    assert!(
        runner
            .mobile("rt.enable", &["http://example.com".into()])
            .is_err()
    );
    runner.show_sharing("device\t12345678abcd\t30\tview".into());
    assert!(runner.mobile("rt.share", &["malformed".into()]).is_err());
    assert!(
        runner
            .mobile("rt.share", &["view".into(), "ffffeeeeaaaa".into()])
            .is_err()
    );
    assert!(
        runner
            .page()
            .actions
            .iter()
            .any(|(_, op, q)| *op == "rt.share" && !q.is_empty())
    );
}
#[test]
fn pairing_qr_and_multiline_paste_never_cross_controls() {
    let mut runner = fixture();
    runner.tab = Tab::Pair;
    runner.data = "https://example.com/#pair=test\n▀▄ \n█▀▀\n120s".into();
    assert_eq!(runner.qr(3).as_deref(), Some("VIS\t3\tqr\t3\t100010111"));
    runner.view(Tab::Node);
    assert!(runner.qr(4).is_none());
    assert_eq!(approved_text("ok").unwrap(), "ok\r");
    assert_eq!(
        approved_text("한글\n내용").unwrap(),
        "\x1b[200~한글\n내용\x1b[201~\r"
    );
    assert!(approved_text("abc\x1b[201~run").is_err());
    assert!(approved_text(&" ".repeat(65536)).is_err());
}
#[test]
fn outbound_calls_require_a_separate_review_and_cannot_be_replayed_after_selection() {
    let mut runner = fixture();
    runner.snap.steps[0].provider = "openai-api".into();
    runner.snap.steps[0].mode.clear();
    runner.snap.steps[0].state = "ready".into();
    runner.view(Tab::Task);
    assert!(
        runner
            .page()
            .actions
            .iter()
            .any(|(_, op, _)| *op == "rt.quote")
    );
    assert!(
        runner
            .page()
            .actions
            .iter()
            .all(|(_, op, _)| !matches!(*op, "rt.paid" | "rt.launch" | "rt.send" | "rt.generate"))
    );
    runner.view(Tab::Quote);
    runner.ticket = "opaque".into();
    assert!(
        runner
            .page()
            .actions
            .iter()
            .any(|(_, op, q)| *op == "rt.paid" && !q.is_empty())
    );
    runner.pick(1);
    assert!(runner.ticket.is_empty());
    assert!(runner.act("rt.paid", &[]).is_err());
}
