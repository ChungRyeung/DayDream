use super::*;
use serde_json::json;

fn query(tab: &str) -> Query<'_> {
    Query::parse(
        &[tab, "7d", "tokens", "*", "*", "*", "all", "-", "-", "-"],
        epoch(),
    )
    .unwrap()
}

#[test]
fn usage_distinguishes_purpose_retries_followups_and_terminal_sessions() {
    let mut q = query("timeline");
    let row = Entry {
        at: q.end - 1,
        purpose: "code".into(),
        retry: true,
        followup: false,
        ..Entry::default()
    };
    for (key, want) in [
        ("*", true),
        ("code", true),
        ("consult", false),
        ("followup", false),
        ("retry", true),
    ] {
        q.purpose = key;
        assert_eq!(q.accepts(&row), want, "{key}");
    }
    let cli = Entry {
        at: q.end - 1,
        purpose: "terminal".into(),
        ..Entry::default()
    };
    q.purpose = "*";
    assert!(!q.accepts(&cli));
    q.purpose = "terminal";
    assert!(q.accepts(&cli));
    assert_eq!(cli.metric("calls"), None);
}
#[test]
fn forecasts_require_three_increasing_snapshots_with_the_same_reset() {
    let now = epoch();
    let point = |ago, p| limits::Limit {
        at: now - ago,
        provider: "codex".into(),
        percent: p,
        reset: Some(now + 1200),
        window: 300,
    };
    let (a, b, c) = (point(600, 20.), point(300, 40.), point(0, 60.));
    assert_eq!(chart::forecast(&[&a, &b], now), None);
    assert_eq!(chart::forecast(&[&a, &b, &c], now), Some(now + 600));
    assert_eq!(chart::forecast(&[&a, &b, &point(0, 10.)], now), None);
    let mut new = c.clone();
    new.reset = Some(now + 7200);
    assert_eq!(chart::forecast(&[&a, &b, &new], now), None);
}
#[test]
fn second_timeline_page_keeps_the_original_run_and_never_duplicates_a_call() {
    let now = epoch();
    let mut ledger = Ledger::default();
    for i in 1..=253 {
        ledger.rows.push(Entry {
            at: now - 1,
            sequence: i,
            node: Some("code".into()),
            run: Some("run1".into()),
            ..Default::default()
        });
    }
    let mut first = None;
    for page in 0..2 {
        ledger.page = page;
        let (body, _) = chart::render(&query("timeline"), &ledger, now, true);
        let frame: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(frame["calls"], 253);
        let rows = frame["intervals"].as_array().unwrap();
        assert_eq!(rows.len(), if page == 0 { 250 } else { 3 });
        assert_eq!(rows[0][11], "code");
        assert_eq!(rows[0][12], if page == 0 { 253 } else { 3 });
        assert_ne!(first, Some(rows[0][12].clone()));
        first = Some(rows[0][12].clone());
    }
}

#[test]
fn reports_add_separate_cache_and_choose_reported_cost_once() {
    let v = json!({"state":"reported","at":1000,"provider":"claude","input":4,"output":3,"cached":5,"written":2,"cacheBasis":"separate-field","reportedUSD":0.75,"estimate":500000000});
    let e = Entry::migrated(&v).unwrap();
    assert_eq!(e.metric("tokens"), Some(14.));
    assert_eq!(e.metric("cost"), Some(0.75));
    let mut included = v;
    included["cacheBasis"] = "input-detail".into();
    included["input"] = 6.into();
    included["reportedUSD"] = Value::Null;
    let e = Entry::migrated(&included).unwrap();
    assert_eq!(
        (e.metric("tokens"), e.metric("cost")),
        (Some(9.), Some(0.5))
    );
    included["state"] = "unknown".into();
    assert_eq!(Entry::migrated(&included).unwrap().metric("tokens"), None);
    included["awaitingSend"] = true.into();
    assert!(Entry::migrated(&included).is_none());
}

#[test]
fn filter_exact_scope_and_interval() {
    let mut q = query("matrix");
    q.role = "review";
    q.provider = "ollama";
    q.model = "gemma4";
    let mut row = Entry {
        at: q.start,
        role: "code".into(),
        provider: "ollama".into(),
        model: "gemma4".into(),
        ..Entry::default()
    };
    assert!(!q.accepts(&row));
    row.role = "review".into();
    assert!(q.accepts(&row));
    row.at = q.end;
    assert!(!q.accepts(&row));
    for (start, end) in [
        ("2025-02-30", "2025-03-01"),
        ("2025-04-05", "2025-04-04"),
        ("2020-01-01", "2025-01-01"),
    ] {
        assert!(
            Query::parse(
                &[
                    "heat", "custom", "cost", "*", "*", "*", "all", "-", start, end
                ],
                1_800_000_000
            )
            .is_err()
        );
    }
}

#[test]
fn native_frames_keep_only_safe_labels_and_valid_grid_dimensions() {
    let now = epoch();
    for tab in [
        "5h",
        "7d",
        "heat",
        "matrix",
        "timeline",
        "plan",
        "telemetry",
        "calls",
    ] {
        let q = query(tab);
        let mut ledger = Ledger::default();
        ledger.legacy(&q,&json!({"at":(now-60)*1000,"state":"reported","provider":"codex","model":"private@example.com","purpose":"sensitive","input":17,"output":3,"limits":[{"window":300,"percent":24,"reset":(now+3600)*1000}]}));
        let (frame, report) = chart::render(&q, &ledger, now, false);
        let (native, _) = chart::render(&q, &ledger, now, true);
        let page: Value = serde_json::from_str(&native).unwrap();
        assert_eq!(page["totals"][0], "20");
        if tab == "timeline" {
            assert_eq!(page["intervals"][0][0], (now - 60) * 1000);
            assert_eq!(page["intervals"][0][5], "—");
            assert_eq!(page["intervals"][0][6], "20");
            assert!(page["intervals"][0][8].is_null());
        }
        assert_eq!(page["limits"][0][0]["used"], 24.0);
        assert!(page["limits"][1][0].is_null());
        assert!(!native.contains("private") && !native.contains("sensitive"));
        assert!(report.contains("20 토큰"));
        assert!(
            !frame.contains("private")
                && !frame.contains("sensitive")
                && !report.contains("private")
                && !report.contains("sensitive")
        );
        let data = frame.split('\t').collect::<Vec<_>>();
        let cols = data[2].parse::<usize>().unwrap();
        let rows = data[3].parse::<usize>().unwrap();
        assert_eq!(4 + cols + (1 + cols) * rows, data.len());
        if tab == "heat" {
            assert_eq!((cols, rows), (35, 24));
        }
        if tab == "5h" {
            assert!(report.contains("24.0% 사용"));
            assert!(data.contains(&"24"));
        }
        if tab == "7d" {
            assert!(report.contains("표시할 관측값이 없습니다"));
        }
    }
}
