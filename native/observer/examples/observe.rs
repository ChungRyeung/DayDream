//! Synthetic stdin replay for migration/m0/vt/observe.mjs. No live adapter.
use dd_observer::*;
use std::io::{self, BufRead};

struct Page {
    session: SessionId,
    role: RoleId,
    after: u64,
    cursor: u64,
    skipped: bool,
    more: bool,
    bytes: Vec<u8>,
}

impl Page {
    fn parse(line: &str) -> Self {
        let fields: Vec<_> = line.split('\t').collect();
        let [session, role, after, cursor, skipped, more, hex] = fields[..] else {
            panic!("expected one synthetic studio frame");
        };
        assert!(hex.is_ascii() && hex.len() % 2 == 0 && hex.len() <= 256 * 1024);
        Self {
            session: SessionId(session.into()),
            role: RoleId(role.into()),
            after: after.parse().unwrap(),
            cursor: cursor.parse().unwrap(),
            skipped: skipped.parse().unwrap(),
            more: more.parse().unwrap(),
            bytes: (0..hex.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
                .collect(),
        }
    }

    fn bind(&self, epoch: u64) -> Binding {
        // /studio/start is standalone. Only role and session come from it.
        Binding {
            run: RunId("fixture-run".into()),
            node: NodeId("fixture-node".into()),
            attempt: AttemptId("fixture-attempt".into()),
            call: CallId("fixture-call".into()),
            role: self.role.clone(),
            session: self.session.clone(),
            epoch: epoch.try_into().unwrap(),
        }
    }

    fn deliver(&self, o: &mut Observer, read: &Read) -> ResultKind {
        let frame = Frame {
            role: &self.role,
            call: &read.target().call,
            state: State::Running,
            cursor: self.cursor,
            skipped: self.skipped,
            more: self.more,
            data: &self.bytes,
        };
        o.receive(read, &self.session, self.after, Reply::Frame(frame))
            .unwrap()
    }
}

fn poll(o: &mut Observer) -> Read {
    let mut batch = o.next_batch();
    assert_eq!(batch.len(), 1);
    batch.pop().unwrap()
}

fn display(o: &mut Observer, page: &Page) {
    let read = poll(o);
    let ResultKind::Parsed { replay_finished } = page.deliver(o, &read) else {
        panic!("unexpected reply");
    };
    assert_eq!(page.deliver(o, &read), ResultKind::Ignored);
    let pane = o.pane(0).unwrap();
    assert!(!pane.truncated() && !pane.interrupted());
    println!(
        "{}\t{}\t{}",
        pane.cursor(),
        replay_finished,
        pane.terminal().lines()[0]
    );
}

fn main() {
    let pages: Vec<_> = io::stdin()
        .lock()
        .lines()
        .map(|s| Page::parse(&s.unwrap()))
        .collect();
    let [head, sibling, tail, delayed, replay] = &pages[..] else {
        panic!("expected five reads");
    };
    let mut primary = Observer::default();
    let mut second = Observer::default();
    for observer in [&mut primary, &mut second] {
        observer.snapshot(0, head.bind(1), 90, 23, 2).unwrap();
    }
    display(&mut primary, head);
    display(&mut second, sibling);
    let previous = poll(&mut second);
    second.forget(previous.target());
    assert!(second.next_batch().is_empty());
    display(&mut primary, tail);
    second
        .snapshot(0, head.bind(2), 90, 23, tail.cursor)
        .unwrap();
    display(&mut second, replay);
    assert_eq!(delayed.deliver(&mut second, &previous), ResultKind::Ignored);
    assert_eq!(
        primary.pane(0).unwrap().terminal().lines(),
        second.pane(0).unwrap().terminal().lines()
    );
    for observer in [&mut primary, &mut second] {
        let target = observer.pane(0).unwrap().target().clone();
        observer.forget(&target);
        assert!(observer.next_batch().is_empty());
    }
}
