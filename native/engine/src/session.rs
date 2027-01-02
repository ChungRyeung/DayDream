//! Only pure decisions may be multiplexed on an already open profile pipe.
//! No SQL, process control, proof issuance, timers or run state on this path.
use crate::{V, access, automation, commands, file_groups, journal, remote};

pub fn session_decision(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() > 4_194_304 {
        return None;
    }
    let packet = dd_rules::decode(bytes)?;
    let [V::Str(op), args] = packet.list()? else {
        return None;
    };
    if args.get("run")?.num()? != 0 || args.get("seq")?.num()? != 1 {
        return None;
    }
    let result = match op.as_str() {
        "remote.pair" | "remote.device" | "remote.controls" | "remote.command"
        | "remote.receipt" | "remote.scope" | "remote.confirm" | "remote.bookmark"
        | "remote.pending" | "remote.restore" => remote::Sessions::default().evaluate(op, args),
        s if s.starts_with("access.") => access::evaluate(op, args),
        s if s.starts_with("automation.") => automation::evaluate(op, args),
        s if s.starts_with("commands.") => commands::evaluate(op, args),
        s if s.starts_with("groups.") => file_groups::evaluate(op, args),
        s if s.starts_with("journal.") => journal::evaluate(op, args),
        _ => return None,
    };
    let response = match result {
        Ok(value) => V::Arr(vec![1_i64.into(), true.into(), value]),
        Err(code) => V::Arr(vec![1_i64.into(), false.into(), code.into()]),
    };
    dd_rules::encode(&response)
}

#[test]
fn restrict_session_to_stateless_decisions() {
    let query = |op: &str, run: i64, seq: i64| {
        let request = V::Arr(vec![
            op.into(),
            V::object([
                ("run", run.into()),
                ("seq", seq.into()),
                ("pending", 0_i64.into()),
                ("receipt", false.into()),
                ("found", false.into()),
            ]),
        ]);
        session_decision(&dd_rules::encode(&request).unwrap())
    };
    assert!(session_decision(&[0]).is_none());
    for op in ["begin", "cancel", "remote.retry", "repository", "finish"] {
        assert!(query(op, 0, 1).is_none());
    }
    assert!(query("access.reserve", 1, 1).is_none());
    assert!(query("access.reserve", 0, 2).is_none());
    let expected = V::Arr(vec![1_i64.into(), true.into(), true.into()]);
    assert_eq!(query("access.reserve", 0, 1), dd_rules::encode(&expected));
}
