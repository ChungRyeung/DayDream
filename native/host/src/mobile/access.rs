//! Keep the command surface independent of the desktop RPC. All operands
//! except a short answer and action IDs come from the PC's own grants.
use super::*;

pub(super) struct BotGrant {
    pub name: String,
    binding: String,
    pub scope: String,
    pub(super) epoch: String,
}
impl BotGrant {
    pub(super) fn new(name: &str, binding: String, scope: &str) -> Result<Self, String> {
        if !matches!(scope, "view" | "run" | "manage") {
            return Err("INVALID_MOBILE_SCOPE".into());
        }
        Ok(Self {
            name: name.into(),
            binding,
            scope: scope.into(),
            epoch: secret().map_err(|e| e.1)?,
        })
    }
    pub fn invalidate(&mut self) -> bool {
        let Ok(key) = secret() else {
            return false;
        };
        self.epoch = key;
        true
    }
    pub fn state(
        &self,
        mut call: impl FnMut(&str, &[&str]) -> Result<String, String>,
    ) -> Checked<Value> {
        let data = call("bot-access", &[&self.name, &self.binding, "state"]).map_err(|_| STALE)?;
        let mut value: Value = serde_json::from_str(&data).map_err(|_| STALE)?;
        if !value.is_object() {
            return Err(STALE);
        }
        value["epoch"] = self.epoch.clone().into();
        value["scope"] = self.scope.clone().into();
        Ok(value)
    }
    pub fn action(
        &mut self,
        body: &[u8],
        mut call: impl FnMut(&str, &[&str]) -> Result<String, String>,
    ) -> Checked<Value> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Action {
            epoch: String,
            op: String,
        }
        let input: Action = serde_json::from_slice(body).map_err(|_| BAD)?;
        if !matches(&self.epoch, &input.epoch) {
            return Err(STALE);
        }
        match input.op.as_str() {
            "run" if self.scope != "view" => {}
            "pause" | "resume" if self.scope == "manage" => {}
            _ => return Err(DENY),
        }
        // Rotate before delivery, including ambiguous failures or disconnects.
        self.epoch = secret()?;
        call("bot-access", &[&self.name, &self.binding, &input.op]).map_err(|_| STALE)?;
        Ok(json!({"done":true}))
    }
}
fn devices(core: &crate::Core) -> Result<Vec<(String, String, String)>, String> {
    let mut devices = vec![];
    for (id, raw) in core.profile.records("remote-device")? {
        let value: Value = serde_json::from_str(&raw).map_err(|_| "INVALID_RECORD")?;
        if !valid(&id)
            || value["id"] != id
            // Cutover revokes old devices and clears their token hashes.
            // Only the name and exact typed origin may be reused.
            || (!value["revokedAt"].is_null() && value["tokenHash"] != "")
            || dd_pty::looks_secret(&id)
        {
            continue;
        }
        let Some(url) = value["origin"].as_str().and_then(origin) else {
            continue;
        };
        let label = crate::one(value["name"].as_str().unwrap_or("Mobile"))
            .chars()
            .take(64)
            .collect::<String>();
        if !dd_pty::looks_secret(&label) {
            devices.push((id, label, url))
        }
    }
    Ok(devices)
}
impl Mobile {
    pub(crate) fn owner(
        &mut self,
        cmd: &str,
        fields: &[&str],
        core: &mut crate::Core,
    ) -> Result<String, String> {
        self.prune(Instant::now());
        match (cmd, fields) {
            ("legacy", []) => Ok(devices(core)?
                .into_iter()
                .map(|(id, name, url)| format!("{id}\t{name}\t{url}"))
                .collect::<Vec<_>>()
                .join("\n")),
            ("enable", [address, id]) => {
                let url = origin(address).ok_or("INVALID_HTTPS_ORIGIN")?;
                let (_, label, _) = devices(core)?
                    .into_iter()
                    .find(|(key, _, legacy)| key == id && legacy == &url)
                    .ok_or("DEVICE_MISMATCH")?;
                self.pc("enable", &[address])?;
                self.label = label;
                Ok(format!("{} · {} · 새 연결 승인 필요", self.label, url))
            }
            ("manage", [name, scope] | [name, scope, _]) => {
                let g = BotGrant::new(name, core.bot_binding(name)?, scope)?;
                self.manage(fields.get(2).copied(), g)?;
                Ok(format!("Shared bot {name} · {scope}"))
            }
            ("share", [id, "control", ..])
                if !core.runs.get(*id).is_some_and(crate::Run::remote_eligible) =>
            {
                Err("PC_ONLY".into())
            }
            ("share", [id, ..]) => {
                core.shareable(fields)?;
                let text = self.pc(cmd, fields)?;
                if let Some(g) = self
                    .target(fields.get(2).copied())?
                    .grants
                    .iter_mut()
                    .find(|g| g.run == *id)
                {
                    g.controllable = core.runs.get(*id).is_some_and(crate::Run::remote_eligible)
                }
                Ok(text)
            }
            _ => self.pc(cmd, fields),
        }
    }
}
pub(super) fn dispatch(core: &mut crate::Core, op: &str, args: &[&str]) -> Result<String, String> {
    if let ("bot-access", [name, binding, verb]) = (op, args) {
        let status = core.bot_status(name, binding)?;
        return match *verb {
            "state" => Ok(status.to_string()),
            "run" | "pause" | "resume" => core.bot_command(&[verb, name]),
            _ => Err("PC_ONLY".into()),
        };
    }
    core.shareable(args)?;
    let id = args[0];
    let pc_only = core.runs.get(id).is_some_and(|r| {
        r.flow().scope != "applicable"
            || (r
                .flow()
                .nodes
                .iter()
                .any(|node| node.kind == "Apply" && node.config["postTest"] == true)
                && r.folder().join("post-plan.json").is_file())
    });
    match op {
        "apply" if pc_only => Err("PC_ONLY".into()),
        "status" if pc_only => {
            let body = core.call(op, args)?;
            let (head, nodes) = body.split_once('\n').ok_or("INVALID_STATUS")?;
            Ok(format!("{head}\tpc-approval\n{nodes}"))
        }
        "status" | "diff" | "answer" | "apply" | "undo" => core.call(op, args),
        "cancel" | "start-local" | "restage" if args.len() == 1 => {
            let run = core
                .runs
                .get(id)
                .filter(|r| r.remote_eligible())
                .ok_or("PC_ONLY")?;
            if op != "cancel" {
                crate::sessions::require_open(run)?;
                if core.ops.busy(id) {
                    return Err("JOB_PENDING".into());
                }
            }
            match op {
                "cancel" => core.call("cancel", args),
                "restage"
                    if matches!(
                        run.state(),
                        "cancelled" | "applied" | "restored" | "undone" | "completed"
                    ) && run.count() == 0 =>
                {
                    let flow = run.flow().clone();
                    core.create(flow, String::new())
                }
                "start-local" if core.active() < 16 => core
                    .runs
                    .get_mut(id)
                    .ok_or("PC_ONLY")?
                    .remote_auto(&core.root),
                _ => Err("PC_ONLY".into()),
            }
        }
        _ => Err("PC_ONLY".into()),
    }
}
