//! Redacted event batches for the authenticated loopback monitor. Only
//! populate the process-local ring when a snapshot/event client is active.
use super::*;
use std::collections::VecDeque;

const CAP: usize = 4096;
#[derive(Default)]
pub(crate) struct Feed {
    seen: HashMap<String, u64>,
    events: VecDeque<Value>,
    cursor: u64,
    floor: u64,
}

fn number(s: &str) -> Option<u64> {
    s.bytes()
        .all(|b| b.is_ascii_digit())
        .then(|| s.parse().ok())
        .flatten()
}
fn after(req: &Request, query: &str, epoch: &str) -> Option<u64> {
    let mut at = None;
    if !query.is_empty() {
        for part in query.split('&') {
            match part.split_once('=')? {
                ("after", n) if at.is_none() => at = Some(number(n)?),
                ("epoch", e) if e == epoch => (),
                _ => return None,
            }
        }
    }
    let n = at.unwrap_or_default();
    if let Some(s) = req.headers.get("last-event-id") {
        Some(n.max(number(s)?))
    } else {
        Some(n)
    }
}
impl Feed {
    fn sync(&mut self, core: &Core) {
        for (id, run) in sorted(core).into_iter().rev() {
            let prev = self.seen.get(id).copied().unwrap_or_default();
            if prev == run.revision() {
                continue;
            }
            let rows = run.monitor_events();
            if rows
                .first()
                .and_then(|e| e["seq"].as_u64())
                .is_some_and(|n| n > prev + 1)
            {
                // Force an incremental consumer to refresh its snapshot after
                // an overflow of the engine's own bounded run history.
                self.cursor += 1;
                self.floor = self.cursor;
            }
            for mut row in rows
                .into_iter()
                .filter(|e| e["seq"].as_u64().unwrap_or(0) > prev)
            {
                self.cursor += 1;
                row["globalId"] = self.cursor.into();
                row["runId"] = id.as_str().into();
                if self.events.len() == CAP
                    && let Some(e) = self.events.pop_front()
                {
                    self.floor = self.floor.max(e["globalId"].as_u64().unwrap_or_default());
                }
                self.events.push_back(row)
            }
            self.seen.insert(id.clone(), run.revision());
        }
    }
    pub(crate) fn get(
        &mut self,
        core: &Core,
        req: &Request,
        epoch: &str,
        controls: &control::Controls,
    ) -> Response {
        if !core.profile.valid() {
            return Response::plain(503, "PROFILE_CHANGED");
        }
        let (path, query) = req.target.split_once('?').unwrap_or((&req.target, ""));
        if let Some(key) = path.strip_prefix("/api/requests/") {
            return match controls.receipt(core, key) {
                Ok(data) => Response::json(data.to_string().into_bytes()),
                Err(_) => Response::plain(404, MISSING),
            };
        }
        if path == "/api/runs/snapshot" {
            if core.runs.len() > CAP {
                return Response::plain(413, LARGE);
            }
            self.sync(core);
            return match read(core, path, epoch) {
                Ok(mut data) => {
                    data["cursor"] = self.cursor.into();
                    let raw = data.to_string().into_bytes();
                    if raw.len() > MAX {
                        Response::plain(413, LARGE)
                    } else {
                        Response::json(raw)
                    }
                }
                Err(_) => Response::plain(503, "VIEW_UNAVAILABLE"),
            };
        }
        let run = path
            .strip_prefix("/api/runs/")
            .and_then(|s| s.strip_suffix("/events"));
        if run.is_none() && path != "/api/events" {
            return watch(core, &req.target, epoch);
        }
        let Some(after) = after(req, query, epoch) else {
            return Response::plain(400, "INVALID_CURSOR");
        };
        let (rows, cursor, low, index) = if let Some(id) = run {
            let Some(r) = core.runs.get(id) else {
                return Response::plain(404, MISSING);
            };
            let mut rows = r.monitor_events();
            let floor = rows
                .first()
                .and_then(|row| row["seq"].as_u64())
                .unwrap_or(0)
                .saturating_sub(1);
            rows.retain(|row| row["seq"].as_u64().is_some_and(|n| n > after));
            for row in &mut rows {
                row["runId"] = id.into();
            }
            (rows, r.revision(), floor, "seq")
        } else {
            if core.runs.len() > CAP {
                return Response::plain(413, LARGE);
            }
            self.sync(core);
            let rows = self
                .events
                .iter()
                .filter(|row| row["globalId"].as_u64().is_some_and(|n| n > after))
                .cloned()
                .collect();
            (rows, self.cursor, self.floor, "globalId")
        };
        if after > cursor || (after != 0 && after < low) {
            return Response::plain(409, "STALE_CURSOR");
        }
        let mut response = if req
            .headers
            .get("accept")
            .is_some_and(|s| s == "text/event-stream")
        {
            // A bounded response allows the owner loop to continue processing
            // CLI and approval events. Reconnect with Last-Event-ID.
            use std::fmt::Write as _;
            let mut body = String::from("retry: 1500\n: snapshot\n\n");
            for row in &rows {
                let _ = writeln!(body, "id: {}\ndata: {row}\n", row[index]);
            }
            let mut stream = Response::plain(200, &body);
            stream.content_type = "text/event-stream; charset=utf-8".into();
            stream
        } else {
            Response::json(Value::Array(rows).to_string().into_bytes())
        };
        if response.body.len() > MAX {
            return Response::plain(413, LARGE);
        }
        response
            .headers
            .push(("X-DayDream-Cursor".into(), cursor.to_string()));
        response
            .headers
            .push(("X-DayDream-Epoch".into(), epoch.into()));
        response
    }
}
