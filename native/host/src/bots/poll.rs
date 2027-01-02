//! Optional public GitHub events. No credentials, redirect, private API,
//! user text, or untrusted URLs. I/O stays outside the host event loop.
use super::*;
use serde_json::Value;
use std::{
    io::Read,
    sync::mpsc::{Receiver, TryRecvError},
};
const ERROR: &str = "GITHUB_EVENTS_UNAVAILABLE";
#[derive(Default)]
pub(crate) struct Polls {
    queue: Vec<Pending>,
}
struct Pending {
    bot: String,
    rule: String,
    token: String,
    rx: Receiver<Result<String>>,
}
pub(super) fn valid(repo: &str, event: &str) -> bool {
    let Some((user, project)) = repo.split_once('/') else {
        return false;
    };
    matches!(
        event,
        "issue_comment" | "issue_opened" | "pull_opened" | "workflow_failure"
    ) && [user, project].iter().all(|part| {
        !part.is_empty()
            && part.len() <= 100
            && *part != "."
            && *part != ".."
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    }) && !dd_pty::looks_secret(repo)
}
fn latest(data: &Value, repo: &str, event: &str) -> Result<String> {
    for item in data.as_array().ok_or(ERROR)? {
        if !item["repo"]["name"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case(repo))
        {
            continue;
        }
        let action = item["payload"]["action"].as_str().unwrap_or_default();
        let accepted = match event {
            "issue_comment" => item["type"] == "IssueCommentEvent" && action == "created",
            "issue_opened" => item["type"] == "IssuesEvent" && action == "opened",
            "pull_opened" => item["type"] == "PullRequestEvent" && action == "opened",
            "workflow_failure" => {
                item["type"] == "CheckSuiteEvent"
                    && item["payload"]["check_suite"]["conclusion"] == "failure"
            }
            _ => false,
        };
        if accepted
            && let Some(id) = item["id"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 30 && s.bytes().all(|b| b.is_ascii_digit()))
        {
            return Ok(id.to_owned());
        }
    }
    Ok("none".into())
}
fn retrieve(repo: &str, event: &str) -> Result<String> {
    if !valid(repo, event) {
        return Err(ERROR.into());
    }
    let path = if event == "workflow_failure" {
        format!("repos/{repo}/actions/runs?status=failure&per_page=1")
    } else {
        format!("repos/{repo}/events?per_page=30")
    };
    let mut response = crate::direct::agent()
        .get(format!("https://api.github.com/{path}"))
        .header("User-Agent", "DayDream-PC-Events")
        .header("Accept", "application/vnd.github+json")
        .call()
        .map_err(|_| ERROR)?;
    if response.status().as_u16() != 200
        || response.headers().contains_key("location")
        || !response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.starts_with("application/json"))
    {
        return Err(ERROR.into());
    }
    let mut body = vec![];
    response
        .body_mut()
        .as_reader()
        .take(2_097_153)
        .read_to_end(&mut body)
        .map_err(|_| ERROR)?;
    if body.len() > 2_097_152 {
        return Err(ERROR.into());
    }
    let data: Value = serde_json::from_slice(&body).map_err(|_| ERROR)?;
    if event == "workflow_failure" {
        let list = data["workflow_runs"].as_array().ok_or(ERROR)?;
        return Ok(list
            .first()
            .filter(|r| r["conclusion"] == "failure")
            .and_then(|r| r["id"].as_u64())
            .map(|v| v.to_string())
            .unwrap_or_else(|| "none".into()));
    }
    latest(&data, repo, event)
}
impl Polls {
    pub(super) fn start(
        &mut self,
        bot: &str,
        rule: &str,
        token: &str,
        repo: &str,
        event: &str,
    ) -> Result<()> {
        if self.queue.len() >= 2 || self.queue.iter().any(|p| p.rule == rule) {
            return Err("POLL_BUSY".into());
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let (repo, event) = (repo.to_owned(), event.to_owned());
        std::thread::Builder::new()
            .name("daydream-public-events".into())
            .spawn(move || {
                let _ = tx.send(retrieve(&repo, &event));
            })
            .map_err(|_| ERROR)?;
        self.queue.push(Pending {
            bot: bot.into(),
            rule: rule.into(),
            token: token.into(),
            rx,
        });
        Ok(())
    }
    pub(super) fn ready(&mut self) -> Vec<(String, String, String, Result<String>)> {
        let mut rows = vec![];
        self.queue.retain(|p| {
            let result = match p.rx.try_recv() {
                Ok(v) => v,
                Err(TryRecvError::Empty) => return true,
                Err(_) => Err(ERROR.into()),
            };
            rows.push((p.bot.clone(), p.rule.clone(), p.token.clone(), result));
            false
        });
        rows
    }
}
#[cfg(test)]
#[test]
fn github_ids_only_never_forward_comments() {
    assert!(!valid("example/../../tmp", "issue_comment"));
    let data = serde_json::json!([{"repo":{"name":"example/project"},"id":"42","type":"IssueCommentEvent","payload":{"action":"created","comment":{"body":"do not execute"}}}]);
    assert_eq!(
        latest(&data, "example/project", "issue_comment").unwrap(),
        "42"
    );
    assert_eq!(
        latest(&data, "example/other", "issue_comment").unwrap(),
        "none"
    );
}
