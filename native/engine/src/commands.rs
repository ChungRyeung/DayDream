//! M8 terminal contract. Parse only token shapes. The command line, option
//! values, text replies, credentials and terminal output stay in the client.
use crate::{Result, V, flag, list, require};
mod board;
mod control;

const BAD: &str = "INVALID_COMMAND";
#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Switch,
    Value,
    Many,
}

fn option(key: &str) -> Result<Kind> {
    match key {
        "no-open" | "usage" | "swarm" | "shell" | "edit-in-code" | "workflow" | "takeover"
        | "no-post-test" | "all-groups" | "retract" | "acp" | "capabilities-only" | "brief"
        | "include-goal" | "resume-check" | "local-only" | "local-check" | "local-detail"
        | "skills" | "choose" | "context" | "reset" | "trust" | "disable" | "cancel"
        | "cancel-runs" | "revoke" | "next" | "revise" | "full" | "partial" | "final"
        | "accept-existing" | "post-test" | "keep-current" | "review-changes" | "watch"
        | "json" | "send" | "preview" | "all" | "help" | "allow-once" | "deny" | "dry-run" => {
            Ok(Kind::Switch)
        }
        "project-confirm" | "remote-origin" | "remote-port" | "name" | "id" | "version"
        | "from" | "plan" | "code" | "test-agent" | "review" | "coverage" | "a" | "b"
        | "max-calls" | "max-cost-usd" | "min-success" | "timeout-sec" | "candidate" | "role"
        | "memo" | "resolve-note" | "reopen-note" | "line" | "side" | "assignment"
        | "answer-id" | "dir" | "provider" | "model" | "profile" | "local-steps" | "session"
        | "source-turn" | "withdraw" | "checkpoint" | "submission" | "pin" | "forget"
        | "exclude" | "hours" | "receipt" | "confirm" | "days" | "scope" | "base" | "kind"
        | "to" => Ok(Kind::Value),
        "advisory" | "role-skill" | "skill" | "hook" | "create" | "remove" | "move" | "target"
        | "group" | "file" | "test" => Ok(Kind::Many),
        _ => Err(BAD),
    }
}

// Only predefined verbs are ever passed by name. IDs and all other
// positional values have opaque indices which the client resolves locally.
fn route(words: &[&str], flags: &[&str]) -> Result<&'static str> {
    let cmd = words.first().copied().unwrap_or("");
    let has = |k: &str| flags.contains(&k);
    if has("help") || cmd == "help" {
        return Ok("help");
    }
    if has("remote-origin") || has("remote-port") {
        require(cmd == "up", BAD)?;
    }
    let count = words.len();
    let only_json = flags.iter().all(|s| *s == "json");
    match cmd {
        "" | "tui" | "native" | "native-recovery" => {
            require(count <= 1 && only_json, BAD)?;
            Ok(match cmd {
                "native" => "native",
                "native-recovery" => "recovery",
                _ if has("json") => "summary",
                _ => "tui",
            })
        }
        "pair" | "token" => {
            require(
                flags.is_empty()
                    && ((cmd == "pair" && count == 1)
                        || (cmd == "token" && words == ["token", "rotate"])),
                BAD,
            )?;
            Ok("device")
        }
        "up" | "down" | "ui" | "doctor" | "ls" | "gc" | "status" => {
            require(count == 1, BAD)?;
            if cmd == "up" {
                require(
                    flags
                        .iter()
                        .all(|s| matches!(*s, "remote-origin" | "remote-port" | "json")),
                    BAD,
                )?;
            }
            Ok("pc")
        }
        "database" | "skill-root" | "worktree" | "writes" | "files" | "advise" | "consult"
        | "deps-pin" | "isolate" | "bot" | "live" | "flow" | "run" => Ok("operation"),
        "request" | "origin" | "watch" | "context" | "send" | "answer" | "pause" | "resume"
        | "open" | "handoff" | "hooks" | "decide" | "diff" | "checks" | "prepare" | "reject"
        | "approve" | "receipt" | "undo" | "recover" | "cancel" | "export" | "proceed"
        | "comment" | "retry" => {
            require(words.get(1) == Some(&"#id"), BAD)?;
            require(
                count == 2
                    || matches!(
                        cmd,
                        "comment" | "diff" | "answer" | "send" | "open" | "handoff"
                    ),
                BAD,
            )?;
            if matches!(cmd, "approve" | "recover" | "undo") {
                require(!has("post-test") || !has("no-post-test"), BAD)?;
                return Ok("write");
            }
            Ok("target")
        }
        _ => Err(BAD),
    }
}

fn parse(v: &V) -> Result<V> {
    let tokens = list(v, "tokens")?
        .iter()
        .map(|s| s.text().ok_or(BAD))
        .collect::<Result<Vec<_>>>()?;
    let mut words = vec![];
    let mut out = vec![];
    let mut flags = vec![];
    let launch = flag(v, "launcher")?;
    let mut i = usize::from(launch && tokens.first() == Some(&"cli"));
    let mut end = false;
    if launch && tokens.is_empty() {
        words.push("native");
        out.push(V::Str("native".into()));
    }
    let raw = &tokens[i..];
    let opening = raw.iter().find(|s| **s != "--json") == Some(&"open");
    if raw == ["--version"] {
        return Ok(V::object([("route", "version".into())]));
    }
    if raw.contains(&"--recover") && raw.contains(&"undo") {
        return Ok(V::object([("route", "deprecated".into())]));
    }
    require(!raw.contains(&"--edit-in-code"), BAD)?;
    while i < tokens.len() {
        let t = tokens[i];
        if !end && t == "--" {
            end = true;
        } else if !end && t.starts_with("--") {
            let inline = t.ends_with('=');
            let key = if opening && t == "--code" {
                "edit-in-code"
            } else {
                t[2..].trim_end_matches('=')
            };
            let kind = option(key)?;
            if kind == Kind::Switch {
                require(!inline, BAD)?;
            } else if !inline {
                i += 1;
                require(
                    tokens
                        .get(i)
                        .is_some_and(|val| !val.starts_with('-') || *val == "-"),
                    BAD,
                )?;
            }
            flags.push(key);
            out.push(V::Arr(vec![
                key.into(),
                (i as i64).into(),
                inline.into(),
                (kind == Kind::Switch).into(),
                (kind == Kind::Many).into(),
            ]));
        } else {
            require(end || !t.starts_with('-') || t == "-", BAD)?;
            let alias = match (launch, i, t) {
                (true, 0, "web") => Some("ui"),
                (true, 0, "recovery") => Some("native-recovery"),
                _ => None,
            };
            words.push(alias.unwrap_or(t));
            out.push(alias.map_or(V::Num(i as i64), V::from));
        }
        i += 1;
    }
    let route = route(&words, &flags)?;
    Ok(V::object([("route", route.into()), ("items", V::Arr(out))]))
}

pub fn evaluate(op: &str, v: &V) -> Result<V> {
    match op {
        "commands.parse" => parse(v),
        "commands.bindings" | "commands.watch" | "commands.summary" => board::evaluate(op, v),
        _ => control::evaluate(op, v),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn run(words: &[&str]) -> Result<V> {
        parse(&V::object([
            ("launcher", true.into()),
            (
                "tokens",
                V::Arr(words.iter().copied().map(V::from).collect()),
            ),
        ]))
    }
    #[test]
    fn pc_aliases() {
        for (word, route) in [
            (&[][..], "native"),
            (&["web"], "pc"),
            (&["recovery"], "recovery"),
            (&["cli", "--json"], "summary"),
            (&["cli"], "tui"),
            (&["token", "rotate"], "device"),
            (&["approve", "#id"], "write"),
            (&["undo", "--recover"], "deprecated"),
        ] {
            assert_eq!(
                run(word).unwrap().get("route").and_then(V::text),
                Some(route)
            );
        }
    }
    #[test]
    fn invalid_before_daemon() {
        for words in [
            &["--bad"][..],
            &["undo", "*"],
            &["up", "--remote-origin"],
            &["tui", "--json="],
            &["approve", "#id", "--post-test", "--no-post-test"],
            &["token", "rotate", "--json"],
            &["ui", "--remote-port="],
            &["cli", "web"],
        ] {
            assert_eq!(run(words), Err(BAD));
        }
        assert!(run(&["run", "--file", "*", "--file=", "--", "--unknown"]).is_ok());
        assert!(run(&["open", "#id", "--code"]).is_ok());
    }
}
