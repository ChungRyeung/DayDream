//! A PC-issued device id is only a local selector. Each device still needs
//! its own independently paired, expiring cookie and per-resource grants.
use super::*;

const MAX_DEVICES: usize = 8;
const MAX_GRANTS: usize = 16;
const COMMANDS: &str = concat!(
    "mobile enable https://host | pair | confirm CODE | share RUN SCOPE [DEVICE] | ",
    "unshare [RUN DEVICE] | revoke [DEVICE] | status | disable"
);

impl Device {
    fn receipt(&mut self, body: &Value, ok: bool) {
        if let Some(key) = body["request"]
            .as_str()
            .filter(|v| v.len() >= 16 && valid(v))
            && !self.receipts.iter().any(|(k, _)| k == key)
        {
            if self.receipts.len() >= 48 {
                self.receipts.pop_front();
            }
            self.receipts.push_back((key.to_owned(), ok));
        }
    }
    pub(super) fn read(
        &mut self,
        selected: Option<&str>,
        mut call: impl FnMut(&str, &[&str]) -> Result<String, String>,
    ) -> Checked<Value> {
        let i = selected
            .and_then(|id| self.grants.iter().position(|g| g.run == id))
            .unwrap_or_default();
        // Send only one run's nodes, question and permissions, even with many
        // shared runs. A removed selection must clear the old review on the phone.
        let mut value = if let Some(g) = self.grants.get_mut(i) {
            match g.state(&mut call) {
                Ok(state) => state,
                Err(_) => json!({"state":"paired","unavailable":g.run}),
            }
        } else {
            json!({"state":"paired"})
        };
        value["device"] = self.id.clone().into();
        value["receipts"] = json!(self.receipts);
        value["expiresIn"] = json!(
            self.expires
                .saturating_duration_since(Instant::now())
                .as_secs()
        );
        value["runs"] = self
            .grants
            .iter()
            .map(|g| json!({"run":g.run,"scope":g.scope}))
            .collect();
        if let Some(push) = self.push.as_ref() {
            value["push"] = push.info()
        }
        let mut bots = Vec::new();
        self.bots.retain(|g| {
            if let Ok(info) = g.state(&mut call) {
                bots.push(info);
                true
            } else {
                false
            }
        });
        // Retain the singular field for compatible readers.
        if let Some(first) = bots.first() {
            value["bot"] = first.clone()
        }
        value["bots"] = Value::Array(bots);
        Ok(value)
    }
}

impl Mobile {
    pub(super) fn target(&mut self, id: Option<&str>) -> Result<&mut Device, String> {
        match (id, self.devices.as_mut_slice()) {
            (_, []) => Err("PAIR_REQUIRED".into()),
            (None, [only]) => Ok(only),
            (None, _) => Err("SELECT_MOBILE_DEVICE".into()),
            (Some(id), devices) => devices
                .iter_mut()
                .find(|d| d.id == id)
                .ok_or_else(|| "DEVICE_EXPIRED".into()),
        }
    }
    pub(super) fn manage(
        &mut self,
        id: Option<&str>,
        grant: access::BotGrant,
    ) -> Result<(), String> {
        let device = self.target(id)?;
        if id.is_none() {
            device.bots.clear();
        }
        if let Some(old) = device.bots.iter_mut().find(|g| g.name == grant.name) {
            *old = grant;
        } else if device.bots.len() < MAX_GRANTS {
            device.bots.push(grant);
        } else {
            return Err("BOT_GRANT_LIMIT".into());
        }
        Ok(())
    }
    fn status(&self, now: Instant) -> String {
        let state = if self.pair.as_ref().is_some_and(|p| p.code.is_some()) {
            "confirm"
        } else if self.pair.is_some() {
            "pending"
        } else if !self.devices.is_empty() {
            "paired"
        } else if self.enabled() {
            "enabled"
        } else {
            "off"
        };
        let share = if let [d] = self.devices.as_slice() {
            d.grants.first().map(|g| format!("{} {}", g.run, g.scope))
        } else {
            None
        };
        let mut text = format!(
            "{state}\t{}\t{}",
            self.origin,
            share.as_deref().unwrap_or("-")
        );
        if !self.label.is_empty() {
            text.push_str(&format!("\n이전 연결 · {}", self.label))
        }
        for d in &self.devices {
            let minutes = d
                .expires
                .saturating_duration_since(now)
                .as_secs()
                .div_ceil(60);
            text.push_str(&format!(
                "\ndevice\t{}\t{}분\t실행 {} · 봇 {}",
                d.id,
                minutes,
                d.grants.len(),
                d.bots.len()
            ));
            for g in &d.grants {
                text.push_str(&format!("\n  실행 · {} · {}", g.run, g.scope))
            }
            for g in &d.bots {
                text.push_str(&format!("\n  봇 · {} · {}", g.name, g.scope))
            }
        }
        text
    }
    /// Never reachable via the phone listener. Legacy unqualified commands
    /// retain replacement semantics and fail closed on ambiguous devices.
    pub fn pc(&mut self, op: &str, args: &[&str]) -> Result<String, String> {
        let now = Instant::now();
        self.prune(now);
        match (op, args) {
            ("enable", [addr]) => {
                let url = origin(addr).ok_or("INVALID_HTTPS_ORIGIN")?;
                if self.enabled() {
                    return Err("MOBILE_ALREADY_ENABLED".into());
                }
                self.origin = url;
                Ok("Enabled · proxy only to 127.0.0.1:8766 · mobile pair".into())
            }
            ("disable", []) => {
                *self = Self::default();
                Ok("Disabled".into())
            }
            ("status", []) => Ok(self.status(now)),
            _ if !self.enabled() => Err("MOBILE_DISABLED".into()),
            ("revoke", []) => {
                self.pair = None;
                self.devices.clear();
                Ok("Revoked".into())
            }
            ("revoke", [id]) => {
                self.target(Some(id))?;
                self.devices.retain(|d| d.id != *id);
                Ok(format!("Revoked {id}"))
            }
            ("unshare", []) | ("unmanage", []) => {
                if !self.devices.is_empty() {
                    let d = self.target(None)?;
                    if op == "unshare" {
                        d.grants.clear()
                    } else {
                        d.bots.clear()
                    }
                }
                Ok("Unshared".into())
            }
            ("unshare", [run, id]) => {
                self.target(Some(id))?.grants.retain(|g| g.run != *run);
                Ok(format!("Unshared {run} · {id}"))
            }
            ("unmanage", [name, id]) => {
                self.target(Some(id))?.bots.retain(|g| g.name != *name);
                Ok(format!("Bot unshared {name} · {id}"))
            }
            ("pair", []) => {
                if self.devices.len() >= MAX_DEVICES {
                    return Err("DEVICE_LIMIT".into());
                }
                let token = secret().map_err(|e| e.1)?;
                let address = format!("{}/#pair={token}", self.origin);
                let qr = QrCode::new(address.as_bytes())
                    .map_err(|_| "QR_UNAVAILABLE")?
                    .render::<Dense1x2>()
                    .quiet_zone(true)
                    .build();
                self.pair = Some(Pending {
                    secret: token,
                    code: None,
                    expires: now + PAIR,
                    tries: 0,
                });
                Ok(format!("{address}\n{qr}\n300s · mobile confirm <6 digits>"))
            }
            ("confirm", [code]) => {
                let p = self.pair.as_mut().ok_or("PAIR_EXPIRED")?;
                let expected = p.code.as_ref().ok_or("PAIR_NOT_CLAIMED")?;
                if !matches(expected, code) {
                    p.tries += 1;
                    if p.tries >= 5 {
                        self.pair = None
                    }
                    return Err("PAIR_MISMATCH".into());
                }
                let id = secret().map_err(|e| e.1)?[..12].to_owned();
                if self.devices.iter().any(|d| d.id == id) {
                    return Err("DEVICE_ID_COLLISION".into());
                }
                self.devices.push(Device {
                    receipts: Default::default(),
                    id: id.clone(),
                    key: p.secret.clone(),
                    expires: now + SESSION,
                    grants: vec![],
                    bots: vec![],
                    push: push::Push::new(),
                });
                self.pair = None;
                Ok(format!(
                    "Paired · {id} · up to 30d · mobile share RUN view {id}"
                ))
            }
            ("share", [run] | [run, _] | [run, _, _]) if valid(run) => {
                let scope = args.get(1).copied().unwrap_or("view");
                let grant = controls::Grant::new(run, scope)?;
                let id = args.get(2).copied();
                let device = self.target(id)?;
                if id.is_none() {
                    device.grants.clear()
                }
                if let Some(old) = device.grants.iter_mut().find(|g| g.run == *run) {
                    *old = grant
                } else if device.grants.len() < MAX_GRANTS {
                    device.grants.push(grant);
                } else {
                    return Err("RUN_GRANT_LIMIT".into());
                }
                Ok(format!("Shared {run} · {scope} · {}", device.id))
            }
            _ => Err(COMMANDS.into()),
        }
    }

    pub(super) fn act(
        &mut self,
        index: usize,
        req: &Request,
        call: impl FnMut(&str, &[&str]) -> Result<String, String>,
    ) -> Checked<Value> {
        let d = &mut self.devices[index];
        if req.target == "/api/mobile/push" {
            return d.push.as_mut().ok_or(DENY)?.change(&req.body);
        }
        let body: Value = serde_json::from_slice(&req.body).map_err(|_| BAD)?;
        if req.target == "/api/mobile/bot" {
            if body["request"]
                .as_str()
                .is_some_and(|key| d.receipts.iter().any(|(k, _)| k == key))
            {
                return Err(STALE);
            }
            let epoch = body["epoch"].as_str().ok_or(BAD)?;
            let grant = d
                .bots
                .iter_mut()
                .find(|g| matches(&g.epoch, epoch))
                .ok_or(STALE)?;
            let name = grant.name.clone();
            let result = grant.action(&req.body, call);
            if !matches!(result, Err((400 | 403, _))) {
                d.receipt(&body, result.is_ok());
            }
            let result = result?;
            // A second device must refresh before acting on the old schedule.
            for (i, other) in self.devices.iter_mut().enumerate() {
                if i != index {
                    other.bots.retain_mut(|g| g.name != name || g.invalidate());
                }
            }
            return Ok(result);
        }
        let run = body["run"].as_str().ok_or(DENY)?;
        if matches!(
            req.target.as_str(),
            "/api/mobile/new" | "/api/mobile/branch"
        ) && d.grants.len() >= MAX_GRANTS
        {
            return Err((409, "RUN_GRANT_LIMIT"));
        }
        let grant = d.grants.iter_mut().find(|g| g.run == run).ok_or(STALE)?;
        let result = grant.action(&req.target, &req.body, call);
        if !matches!(result, Err((400 | 403, _))) {
            d.receipt(&body, result.is_ok());
        }
        let result = result?;
        if let Some(id) = result
            .get("child")
            .and_then(Value::as_str)
            .filter(|id| valid(id))
        {
            if d.grants.len() >= MAX_GRANTS {
                return Err(STALE);
            }
            let mut child = controls::Grant::new(id, "control").map_err(|_| DENY)?;
            child.controllable = true;
            d.grants.push(child);
        }
        if !matches!(
            req.target.as_str(),
            "/api/mobile/diff" | "/api/mobile/branch-plan"
        ) {
            // A review ticket belongs to one device and one snapshot.
            for (i, other) in self.devices.iter_mut().enumerate() {
                if i != index {
                    other.grants.retain_mut(|g| g.run != run || g.invalidate());
                }
            }
        }
        Ok(result)
    }
}
