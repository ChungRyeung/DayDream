//! Model comparisons never read a project, prompt, terminal or account.
//! Exclude aggregate legacy counters and attempts of unknown role or time.
use super::*;
#[derive(Default)]
struct Stats {
    count: u64,
    ok: u64,
    ms: u128,
    input: u128,
    output: u128,
    known: u64,
}
impl Stats {
    fn push(&mut self, s: &Sample) {
        self.count += 1;
        if !s.ok {
            return;
        }
        self.ok += 1;
        self.ms += u128::from(s.duration);
        if let Some((a, b)) = s.input.zip(s.output)
            && (a, b) != (0, 0)
        {
            self.input += u128::from(a);
            self.output += u128::from(b);
            self.known += 1;
        }
    }
}
pub(super) fn summary(core: &Core, folder: &str, kind: &str) -> Result<String> {
    if !matches!(kind, "plan" | "code" | "test" | "review")
        || !std::path::Path::new(folder).is_absolute()
    {
        return Err(INVALID.into());
    }
    let floor = epoch().saturating_sub(35 * DAY);
    let mut rows = BTreeMap::<(&str, &str), Stats>::new();
    for run in core.runs.values() {
        if run.workspace().root() != std::path::Path::new(folder) {
            continue;
        }
        for s in run.samples() {
            if s.at < floor || s.role != kind {
                continue;
            }
            rows.entry((catalog::provider(&s.provider), catalog::model(&s.model)))
                .or_default()
                .push(s)
        }
    }
    Ok(rows
        .into_iter()
        .take(256)
        .map(|((p, m), a)| {
            format!(
                "{p}\t{m}\t{}\t{}\t{}\t{}\t{}\t{}",
                a.count, a.ok, a.ms, a.known, a.input, a.output
            )
        })
        .collect::<Vec<_>>()
        .join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_and_unknown_counts_are_not_free() {
        let mut a = Stats::default();
        let mut s = Sample {
            purpose: "code".into(),
            retried: false,
            continuation: false,
            history: None,
            role: "code".into(),
            model: "".into(),
            provider: "ollama".into(),
            at: 1,
            duration: 150,
            input: Some(0),
            output: Some(0),
            ok: true,
            estimate_nano: None,
        };
        a.push(&s);
        s.input = Some(30);
        s.output = Some(12);
        a.push(&s);
        s.ok = false;
        a.push(&s);
        assert_eq!(
            (a.count, a.ok, a.ms, a.known, a.input, a.output),
            (3, 2, 300, 1, 30, 12)
        )
    }
}
