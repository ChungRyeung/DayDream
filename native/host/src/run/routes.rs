//! PC run review. An execution mode restricts a role, never authorizes a
//! subscription, billable call, file change, automatic reply or CLI input.
use super::*;
use crate::flow::Node;
use serde_json::{Value, json};
const INVALID: &str = "REVIEW_ROLE_ROUTES";

impl Node {
    pub(crate) fn local_request_only(&self) -> bool {
        self.config.get("outputTokens").is_some()
            || self.config.get("localSteps").is_some()
            || self.config["research"] == true
    }
    /// Empty mode keeps old graphs usable. Even then a restricted generation
    /// must use the bounded local adapter; a PTY cannot enforce its limits.
    pub(crate) fn allows_mode(&self, mode: &str) -> bool {
        let selected = self.field("executionMode");
        (selected.is_empty() || selected == mode || selected == "auto" && mode == "local")
            && !(mode == "interactive"
                && (self.local_request_only() || self.config["readOnly"] == true))
    }
    fn route_allowed(&self, flow: &Flow, mode: &str) -> bool {
        match mode {
            "manual" => true,
            "paid" => {
                crate::direct::supported(self.field("provider"))
                    && !flow.local_only
                    && !self.field("model").is_empty()
            }
            "auto" | "local" => {
                self.local_agent()
                    && !self.field("model").is_empty()
                    && (mode != "auto" || self.config.get("localSteps").is_none())
            }
            "interactive" => {
                matches!(self.field("provider"), "codex" | "claude" | "ollama")
                    && !self.local_request_only()
                    && self.config["readOnly"] != true
                    && flow.scope != "read_only"
                    && flow.cost_plan.is_null()
                    && (!self.local_agent() || !self.field("model").is_empty())
            }
            _ => false,
        }
    }
    pub(crate) fn validate_mode(&self, flow: &Flow) -> Result<()> {
        if self.config.get("executionMode").is_some()
            && (self.kind != "Agent" || !self.route_allowed(flow, self.field("executionMode")))
        {
            return Err(format!("{INVALID} {}", self.id));
        }
        Ok(())
    }
}

#[derive(Default)]
struct Inventory {
    /// These are session-local lookups, not evidence of an active login.
    models: HashMap<String, Vec<String>>,
    cli: HashMap<String, bool>,
}
impl Inventory {
    fn inspect(&mut self, n: &Node, flow: &Flow) -> Value {
        let p = n.field("provider");
        let m = n.field("model");
        let local = n.local_agent();
        let paid = crate::direct::supported(p);
        let model = (local || paid)
            && !m.is_empty()
            && self
                .models
                .entry(p.into())
                .or_insert_with(|| {
                    if local {
                        crate::inference::models(p).unwrap_or_default()
                    } else {
                        crate::direct::models(p).unwrap_or_default()
                    }
                })
                .iter()
                .any(|entry| entry == m);
        let cli = n.route_allowed(flow, "interactive")
            && (!local || model)
            && *self
                .cli
                .entry(p.into())
                .or_insert_with(|| dd_pty::available(p));
        let mut modes = Vec::new();
        let reason = match p {
            "gemini" => "organization",
            "manual" => "manual",
            "antigravity" => "handoff",
            _ if paid && model && n.route_allowed(flow, "paid") => {
                modes.push("paid");
                "consent"
            }
            _ if paid => "api_missing",
            _ if local && !model => "model_missing",
            _ if local => {
                modes.push("local");
                if n.route_allowed(flow, "auto") {
                    modes.push("auto");
                }
                if cli {
                    modes.push("interactive");
                }
                if n.local_request_only() {
                    "bounded"
                } else if p == "ollama" && !cli {
                    "local_no_cli"
                } else {
                    "local"
                }
            }
            _ if matches!(p, "codex" | "claude") && !n.route_allowed(flow, "interactive") => {
                "restricted"
            }
            _ if cli => {
                modes.push("interactive");
                "official"
            }
            _ if matches!(p, "codex" | "claude") => "cli_missing",
            _ => "handoff",
        };
        modes.push("manual");
        json!({"id":n.id,"label":n.label(),"provider":p,"model":m,"modes":modes,"reason":reason})
    }
}
impl Flow {
    pub(crate) fn route_preview(&self) -> Result<String> {
        let mut inventory = Inventory::default();
        let rows = self
            .nodes
            .iter()
            .filter(|n| n.kind == "Agent")
            .map(|n| inventory.inspect(n, self))
            .collect::<Vec<_>>();
        serde_json::to_string(&rows).map_err(|_| INVALID.into())
    }
    pub(crate) fn select_routes(&mut self, raw: &str) -> Result<()> {
        // Re-check resolved IDs, model, provider, and supported modes on
        // the host. Never silently substitute a different provider or API.
        let mut selected = serde_json::from_str::<Vec<[String; 4]>>(raw)
            .map_err(|_| INVALID)?
            .into_iter();
        let mut inventory = Inventory::default();
        for i in 0..self.nodes.len() {
            let node = &self.nodes[i];
            if node.kind != "Agent" {
                continue;
            }
            let [id, p, m, mode] = selected.next().ok_or(INVALID)?;
            if node.id != id
                || node.field("provider") != p
                || node.field("model") != m
                || !node.route_allowed(self, &mode)
                || mode != "manual"
                    && !inventory.inspect(node, self)["modes"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|v| v == &mode))
            {
                return Err(format!("{INVALID} {}", node.id));
            }
            self.nodes[i].config["executionMode"] = Value::String(mode);
        }
        if selected.next().is_some() {
            return Err(INVALID.into());
        }
        Ok(())
    }
}

impl Run {
    /// One local generation per chosen role on this PC, in memory only.
    /// No re-arming on retry, replay, restore, iteration or service restart.
    pub(crate) fn arm_routes(&mut self) {
        if !self.bot().is_empty() {
            return;
        }
        self.armed_routes = self
            .record
            .flow
            .nodes
            .iter()
            .zip(&self.record.steps)
            .enumerate()
            .filter(|(_, (n, _))| n.local_agent() && n.field("executionMode") == "auto")
            .map(|(index, (_, s))| (index, s.attempt.clone()))
            .collect();
    }
    fn run_armed(&mut self, root: &Path) -> Result<()> {
        if self.armed_routes.is_empty()
            || self.auto_step.is_some()
            || self.count() != 0
            || self.workspace.state() != "draft"
            || self.record.state != "ready"
            || self.team_paused()
            || self.pending_selection()
            || self.record.repair.is_some()
            || !self.record.digest.is_empty()
            || crate::sessions::require_open(self).is_err()
        {
            return Ok(());
        }
        self.armed_routes.retain(|(i, attempt)| {
            let step = &self.record.steps[*i];
            step.attempt == *attempt && matches!(step.state.as_str(), "queued" | "ready")
        });
        let Some(pos) = self
            .armed_routes
            .iter()
            .position(|(i, _)| self.record.steps[*i].state == "ready")
        else {
            return Ok(());
        };
        let (i, attempt) = self.armed_routes.remove(pos);
        let n = &self.record.flow.nodes[i];
        if !n.local_agent() || n.field("executionMode") != "auto" || !self.bot().is_empty() {
            return Ok(());
        }
        let id = n.id.clone();
        if let Err(error) = self.call(root, "generate", &[&id, &attempt]) {
            let step = &mut self.record.steps[i];
            step.log = error;
            step.set("failed");
            self.advance()?;
            self.save()?;
        }
        Ok(())
    }
}
impl crate::Core {
    pub(crate) fn poll_routes(&mut self) -> Result<()> {
        let mut available = 16usize.saturating_sub(self.active());
        for (id, run) in &mut self.runs {
            if available == 0 {
                break;
            }
            if !run.armed_routes.is_empty() && run.count() == 0 && !self.ops.busy(id) {
                run.run_armed(&self.root)?;
                available = available.saturating_sub(run.count());
            }
        }
        Ok(())
    }
}
