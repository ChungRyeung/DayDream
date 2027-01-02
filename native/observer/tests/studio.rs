use dd_observer::*;

fn binding(slot: usize, epoch: u64) -> Binding {
    Binding {
        run: RunId("run".into()),
        node: NodeId(format!("node-{slot}")),
        role: RoleId("code".into()),
        attempt: AttemptId(format!("attempt-{slot}")),
        call: CallId(format!("call-{slot}")),
        session: SessionId(format!("tty-{slot}")),
        epoch: epoch.try_into().unwrap(),
    }
}

fn observed(count: usize) -> Observer {
    let mut observer = Observer::default();
    for i in 0..count {
        observer.snapshot(i, binding(i, 1), 90, 23, 0).unwrap();
    }
    observer
}

fn page<'a>(read: &'a Read, cursor: u64, data: &'a [u8]) -> Frame<'a> {
    Frame {
        role: &read.target().role,
        call: &read.target().call,
        cursor,
        state: State::Running,
        data,
        more: false,
        skipped: false,
    }
}

fn deliver(observer: &mut Observer, read: &Read, reply: Reply<'_>) -> Result<ResultKind, Error> {
    observer.receive(read, &read.target().session, read.after(), reply)
}

fn poll(observer: &mut Observer) -> Read {
    let mut batch = observer.next_batch();
    assert_eq!(batch.len(), 1);
    batch.pop().unwrap()
}

// migration/m0/contracts/v1.0.0.json cases.U9, read side only.
// "한글", splitAt=1, chunks=["","한글"], ready=[2], epochs=["received-2"].
#[test]
fn u9_epoch_and_split_utf8() {
    let mut o = observed(1);
    let old = poll(&mut o);
    o.snapshot(0, binding(0, 2), 90, 23, 2).unwrap();
    let bytes = "한글".as_bytes();
    for (cursor, data, expected) in [(1, &bytes[..1], ""), (2, &bytes[1..], "한글")] {
        let read = poll(&mut o);
        let reply = || Reply::Frame(page(&read, cursor, data));
        assert_eq!(
            deliver(&mut o, &read, reply()),
            Ok(ResultKind::Parsed {
                replay_finished: cursor == 2
            })
        );
        assert_eq!(deliver(&mut o, &read, reply()), Ok(ResultKind::Ignored));
        assert_eq!(
            deliver(&mut o, &old, Reply::Expired),
            Ok(ResultKind::Ignored)
        );
        let pane = o.pane(0).unwrap();
        assert_eq!(pane.terminal().lines()[0], expected);
        assert_eq!(pane.cursor(), cursor);
        assert_eq!(pane.replaying(), cursor == 1);
        assert!(!pane.expired());
    }
}

#[test]
fn replacing_an_attempt_drops_late_replies_even_at_the_same_cursor() {
    let mut o = observed(1);
    let old = poll(&mut o);
    let mut next = binding(0, 2);
    next.run = RunId("new-run".into());
    next.node = NodeId("review".into());
    next.attempt = AttemptId("new-attempt".into());
    o.snapshot(0, next.clone(), 90, 23, 0).unwrap();
    o.forget(old.target());
    assert_eq!(
        o.snapshot(0, binding(0, 1), 90, 23, 0),
        Err(Error::StaleSnapshot)
    );
    assert_eq!(
        o.snapshot(1, next.clone(), 90, 23, 0),
        Err(Error::DuplicateSession)
    );
    let read = poll(&mut o);
    assert_eq!(read.target(), &next);
    assert_eq!(
        deliver(&mut o, &old, Reply::Frame(page(&old, 1, b"old"))),
        Ok(ResultKind::Ignored)
    );
    o.interrupt(&read);
    let retried = poll(&mut o);
    assert_eq!(
        deliver(&mut o, &read, Reply::Expired),
        Ok(ResultKind::Ignored)
    );
    assert!(o.pane(0).unwrap().interrupted());
    deliver(&mut o, &retried, Reply::Frame(page(&retried, 1, b"new"))).unwrap();
    let pane = o.pane(0).unwrap();
    assert!(!pane.interrupted());
    assert_eq!(pane.terminal().lines()[0], "new");
    o.forget(&next);
    assert!(o.next_batch().is_empty());
}

#[test]
fn skipped_blocks_reset_the_decoder_and_leave_a_sticky_warning() {
    let mut o = observed(1);
    let first = poll(&mut o);
    deliver(&mut o, &first, Reply::Frame(page(&first, 1, b"old\x1b["))).unwrap();
    let read = poll(&mut o);
    let mut f = page(&read, 500, b"31mretained");
    f.skipped = true;
    f.more = true;
    f.state = State::Exited;
    deliver(&mut o, &read, Reply::Frame(f)).unwrap();
    let tail = poll(&mut o);
    let mut end = page(&tail, 500, b"");
    end.state = State::Exited;
    deliver(&mut o, &tail, Reply::Frame(end)).unwrap();
    let pane = o.pane(0).unwrap();
    assert_eq!(pane.terminal().lines()[0], "31mretained");
    assert!(pane.truncated());
    assert_eq!(pane.state(), State::Exited);
    assert!(o.next_batch().is_empty());
}

#[test]
fn wrong_id_offset_role_or_call_cannot_advance_a_pane() {
    let mut o = observed(1);
    let other = binding(1, 1);
    let r = poll(&mut o);
    assert_eq!(
        o.receive(&r, &other.session, 0, Reply::Expired),
        Err(Error::MismatchedReply)
    );
    let r = poll(&mut o);
    assert_eq!(
        o.receive(&r, &r.target().session, 1, Reply::Expired),
        Err(Error::MismatchedReply)
    );
    let role = RoleId("wrong".into());
    for wrong_role in [true, false] {
        let read = poll(&mut o);
        let mut f = page(&read, 1, b"wrong");
        if wrong_role {
            f.role = &role;
        } else {
            f.call = &other.call;
        }
        assert_eq!(
            deliver(&mut o, &read, Reply::Frame(f)),
            Err(Error::MismatchedReply)
        );
    }
    assert_eq!(o.pane(0).unwrap().cursor(), 0);
    assert_eq!(o.pane(0).unwrap().terminal().lines()[0], "");
}

#[test]
fn studio_limits_count_blocks_and_bytes_independently() {
    let mut o = observed(1);
    for (end, size) in [(0, 1), (1, 0), (1, 32_769), (257, 257), (5, 131_073)] {
        let read = poll(&mut o);
        let bytes = vec![0; size];
        assert_eq!(
            deliver(&mut o, &read, Reply::Frame(page(&read, end, &bytes))),
            Err(Error::InvalidPage)
        );
        assert_eq!(o.pane(0).unwrap().cursor(), 0);
    }
    for (end, size) in [(4, 131_072), (260, 256)] {
        let read = poll(&mut o);
        let bytes = vec![0; size];
        deliver(&mut o, &read, Reply::Frame(page(&read, end, &bytes))).unwrap();
        assert_eq!(o.pane(0).unwrap().cursor(), end);
    }
}

#[test]
fn eight_panes_rotate_four_at_a_time_and_expire_independently() {
    let mut o = observed(8);
    for offset in [0, 4, 0, 4] {
        let batch = o.next_batch();
        assert_eq!(batch.len(), 4);
        for (i, read) in batch.iter().enumerate() {
            assert_eq!(read.target(), &binding(i + offset, 1));
            deliver(
                &mut o,
                read,
                Reply::Frame(page(read, read.after() + 1, b"x")),
            )
            .unwrap();
        }
    }
    let waiting = o.next_batch();
    let fast = o.next_batch();
    assert!(o.next_batch().is_empty());
    for read in &fast {
        deliver(&mut o, read, Reply::Frame(page(read, 3, b"y"))).unwrap();
    }
    assert_eq!(o.next_batch().len(), 4);
    assert_eq!(
        deliver(&mut o, &waiting[0], Reply::Expired),
        Ok(ResultKind::Expired)
    );
    assert!(o.pane(0).unwrap().expired());
    assert_eq!(o.pane(1).unwrap().cursor(), 2);
    assert_eq!(o.pane(7).unwrap().cursor(), 3);
}
