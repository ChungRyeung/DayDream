//! Like the web review, authority lasts 15 minutes, is single-generation
//! and is tied to the checked draft. A rejected decision can be withdrawn
//! only during its original 10-second window, including after a restart.
use super::*;
use serde_json::json;
const TTL: u64 = 900_000;
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}
#[derive(Serialize, Deserialize, Default, Clone)]
pub(super) struct Decision {
    generation: u64,
    pub(super) issued: u64,
    pub(super) pending: u64,
}
impl Decision {
    fn valid_at(&self, t: u64) -> bool {
        self.generation != 0 && self.pending == 0 && t >= self.issued && t - self.issued < TTL
    }
    fn pending_at(&self, t: u64) -> bool {
        self.pending > 0 && t >= self.pending && t - self.pending < 10_000
    }
}
impl Record {
    pub(super) fn issue(&mut self) -> Result<()> {
        self.require_targets(&self.checked)?;
        let generation = self
            .decision
            .generation
            .checked_add(1)
            .ok_or("GENERATION_LIMIT")?;
        let key = dd_owner::ntfs::digest(
            format!("{}:{generation}:{}", self.checked, nonce()?).as_bytes(),
        )
        .map_err(|_| "APPROVAL_KEY")?;
        self.decision = Decision {
            generation,
            issued: now(),
            pending: 0,
        };
        self.digest = key;
        Ok(())
    }
    pub(super) fn require_decision(&self) -> Result<()> {
        if !self.decision.valid_at(now()) {
            return Err("APPROVAL_EXPIRED".into());
        }
        Ok(())
    }
}
impl Run {
    pub(super) fn finish_rejection(&mut self) -> Result<()> {
        if self.record.state == "reject_pending" && !self.record.decision.pending_at(now()) {
            self.record.state = "rejected".into();
            self.record
                .team
                .log("rejected", "PC", "approval", "반려 확정", "");
            self.save()?;
        }
        Ok(())
    }
    pub(super) fn decision_info(&self) -> Result<String> {
        let r = &self.record;
        let t = now();
        let d = &r.decision;
        let check = r
            .flow
            .nodes
            .iter()
            .position(|n| n.kind == "Check")
            .and_then(|i| r.steps.get(i))
            .map(|s| s.attempt.as_str());
        Ok(
            json!({"state":r.state,"generation":d.generation,"attempt":check,"hash":r.checked,
            "digest":r.digest,"issuedAt":d.issued,"expiresAt":d.issued.saturating_add(TTL),
            "remainingMs":if d.valid_at(t){d.issued+TTL-t}else{0},
            "withdrawMs":if d.pending_at(t){d.pending+10000-t}else{0},
            "valid":r.state=="review" && d.valid_at(t)})
            .to_string(),
        )
    }
    pub(super) fn decide(&mut self, action: &str, key: &str) -> Result<String> {
        let r = &self.record;
        if r.flow.scope != "applicable"
            || r.digest.is_empty()
            || r.digest != key
            || !self.active.is_empty()
            || self.workspace.state() != "draft"
            || self.team_paused()
        {
            return Err("STALE_CONFIRMATION".into());
        }
        let (current, changes) = self.workspace.preview()?;
        if changes.is_empty() || current != r.checked {
            return Err("STALE_OR_EMPTY".into());
        }
        let t = now();
        let r = &mut self.record;
        let prior = (
            r.decision.clone(),
            r.state.clone(),
            r.digest.clone(),
            serde_json::to_value(&r.team).map_err(|_| "HISTORY")?,
        );
        let desc = match (action, r.state.as_str()) {
            ("reject", "review") => {
                r.issue()?;
                r.state = "reject_pending".into();
                r.decision.pending = t;
                "반려 요청 · 10초 이내 철회 가능"
            }
            ("withdraw", "reject_pending") if r.decision.pending_at(t) => {
                r.issue()?;
                r.state = "review".into();
                "반려 철회 · 변경 검토 필요"
            }
            ("renew", "review") => {
                r.issue()?;
                "승인 재발급 · 이전 승인 무효"
            }
            _ => return Err("STALE_CONFIRMATION".into()),
        };
        r.team.log(action, "PC", "approval", desc, "");
        if let Err(e) = self.save() {
            let r = &mut self.record;
            r.team = serde_json::from_value(prior.3).map_err(|_| "HISTORY")?;
            (r.decision, r.state, r.digest) = (prior.0, prior.1, prior.2);
            return Err(e);
        }
        self.decision_info()
    }
}
#[test]
fn approval_and_pending_are_bounded_and_fail_closed() {
    assert!(!Decision::default().valid_at(0));
    let mut d = Decision {
        generation: 2,
        issued: 5000,
        pending: 0,
    };
    assert!(!d.valid_at(4999));
    assert!(d.valid_at(904999));
    assert!(!d.valid_at(905000));
    d.pending = 8000;
    assert!(!d.valid_at(9000));
    assert!(d.pending_at(17999));
    assert!(!d.pending_at(18000));
    assert!(!d.pending_at(7999));
}
