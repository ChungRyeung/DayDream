//! Numeric cron interpreted in a named time zone. The host supplies a bounded
//! IANA offset table, not candidate dates or preselected occurrences.
use crate::{Result, V, integer, list, require, text};
use std::collections::BTreeSet;

const INVALID: &str = "INVALID_CRON";
const DATE: &str = "INVALID_CRON_DATE";
const ZONE: &str = "INVALID_TIME_ZONE";
const MIN: i64 = 60_000;
const DAY: i64 = 1440 * MIN;

fn number(s: &str) -> Result<i64> {
    require(
        (1..=2).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit()),
        INVALID,
    )?;
    s.parse().map_err(|_| INVALID)
}

fn values(s: &str, min: i64, max: i64) -> Result<BTreeSet<i64>> {
    let mut all = BTreeSet::new();
    for term in s.split(',') {
        let (value, step) = term
            .split_once('/')
            .map_or((term, None), |(s, n)| (s, Some(n)));
        let (from, to) = value
            .split_once('-')
            .map_or((value, None), |(a, b)| (a, Some(b)));
        let a = if from == "*" {
            require(to.is_none(), INVALID)?;
            min
        } else {
            number(from)?
        };
        let b = match to {
            Some(n) => number(n)?,
            None if from == "*" || step.is_some() => max,
            None => a,
        };
        let stride = step.map(number).transpose()?.unwrap_or(1);
        require(a >= min && a <= b && b <= max && stride > 0, INVALID)?;
        all.extend((a..=b).step_by(stride as usize));
    }
    Ok(all)
}

pub struct Cron {
    mins: BTreeSet<i64>,
    hours: BTreeSet<i64>,
    dates: BTreeSet<i64>,
    months: BTreeSet<i64>,
    days: BTreeSet<i64>,
    both: bool,
}
impl Cron {
    pub fn due(&self, local_seconds: i64) -> bool {
        self.matches(local_seconds.div_euclid(86400))
            && self
                .mins
                .contains(&local_seconds.div_euclid(60).rem_euclid(60))
            && self
                .hours
                .contains(&local_seconds.div_euclid(3600).rem_euclid(24))
    }
    pub fn parse(s: &str) -> Result<Self> {
        require(s.len() <= 512, INVALID)?;
        let fields = s.split_whitespace().collect::<Vec<_>>();
        let [m, h, d, mo, w] = fields.as_slice() else {
            return Err(INVALID);
        };
        Ok(Self {
            mins: values(m, 0, 59)?,
            hours: values(h, 0, 23)?,
            dates: values(d, 1, 31)?,
            months: values(mo, 1, 12)?,
            days: values(w, 0, 7)?.into_iter().map(|n| n % 7).collect(),
            both: d.starts_with('*') || w.starts_with('*'),
        })
    }
    fn normalized(self) -> V {
        let array = |nums: BTreeSet<i64>| V::Arr(nums.into_iter().map(V::Num).collect());
        V::object([
            ("mins", array(self.mins)),
            ("hours", array(self.hours)),
            ("dates", array(self.dates)),
            ("months", array(self.months)),
            ("days", array(self.days)),
            ("requireBoth", V::Bool(self.both)),
        ])
    }
    fn matches(&self, day: i64) -> bool {
        let (mon, d) = month_day(day);
        let dom = self.dates.contains(&d);
        let dow = self.days.contains(&(day + 4).rem_euclid(7));
        self.months.contains(&mon) && if self.both { dom && dow } else { dom || dow }
    }
    fn collect(&self, zones: &[(i64, i64, i64)], after: i64, want: usize) -> Result<Vec<V>> {
        let stop = after + 9 * 366 * DAY;
        let mut out = Vec::new();
        for &(start, end, offset) in zones {
            let low = start.max(after + 1);
            let high = end.min(stop);
            if low >= high {
                continue;
            }
            for local_day in (low + offset).div_euclid(DAY)..=(high + offset - 1).div_euclid(DAY) {
                if !self.matches(local_day) {
                    continue;
                }
                for hour in &self.hours {
                    for minute in &self.mins {
                        let utc = local_day * DAY + (hour * 60 + minute) * MIN - offset;
                        if (low..high).contains(&utc) {
                            out.push(V::Num(utc));
                            if out.len() == want {
                                return Ok(out);
                            }
                        }
                    }
                }
            }
        }
        Err(DATE)
    }
}

// March-based eras of 400 Gregorian years. UTC epoch 1970-01-01 is day zero.
fn month_day(day: i64) -> (i64, i64) {
    let era_day = (day + 719_468).rem_euclid(146_097);
    let year = (era_day - era_day / 1460 + era_day / 36524 - era_day / 146096) / 365;
    let yday = era_day - (year * 365 + year / 4 - year / 100);
    let m = (5 * yday + 2) / 153;
    (
        if m < 10 { m + 3 } else { m - 9 },
        yday - (153 * m + 2) / 5 + 1,
    )
}

fn signed(v: &V, key: &str) -> Result<i64> {
    v.get(key)
        .and_then(V::num)
        .filter(|x| (-8_500_000_000_000_000..=8_500_000_000_000_000).contains(x))
        .ok_or(DATE)
}
pub(super) fn cron(v: &V) -> Result<V> {
    let rule = Cron::parse(text(v, "expression")?)?;
    if v.get("after").is_none() {
        return Ok(rule.normalized());
    }
    let after = signed(v, "after")?;
    let count = integer(v, "count")? as usize;
    require((1..=3).contains(&count), INVALID)?;
    let rows = list(v, "segments")?;
    require(!rows.is_empty() && rows.len() <= 1024, ZONE)?;
    let mut zones = vec![];
    let mut prior = None;
    for row in rows {
        let start = signed(row, "start")?;
        let end = signed(row, "end")?;
        let offset = signed(row, "offset")?;
        require(
            offset.abs() <= DAY && start < end && prior.is_none_or(|p| p == start),
            ZONE,
        )?;
        prior = Some(end);
        zones.push((start, end, offset));
    }
    require(
        zones[0].0 <= after && zones.last().is_some_and(|z| z.1 > after),
        ZONE,
    )?;
    Ok(V::object([
        ("slots", V::Arr(rule.collect(&zones, after, count)?)),
        ("fields", rule.normalized()),
    ]))
}
pub(super) fn advance(v: &V) -> Result<V> {
    let now = signed(v, "now")?;
    let prior = signed(v, "prior")?;
    let period = integer(v, "period")?;
    let count = integer(v, "count")?;
    require(
        (1..=3).contains(&count) && (1..=7 * DAY).contains(&period),
        "INVALID_INTERVAL",
    )?;
    let skip = (now - prior).max(0) / period;
    Ok(V::Arr(
        (1..=count)
            .map(|n| V::Num(prior + (skip + n) * period))
            .collect(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn weekdays_and_restrictions() {
        let zero = Cron::parse("0 0 * * 0").unwrap();
        let seven = Cron::parse("0 0 * * 7").unwrap();
        let either = Cron::parse("0 0 7 * 0").unwrap();
        assert!(zero.matches(3) && !zero.matches(6));
        assert!(either.matches(3) && either.matches(6) && !either.matches(4));
        assert_eq!(zero.normalized(), seven.normalized());
        assert_eq!(month_day(0), (1, 1));
        assert_eq!(month_day(11016), (2, 29));
        assert_eq!(month_day(-1), (12, 31));
    }
    #[test]
    fn gap_and_repeat() {
        let rule = Cron::parse("30 1 * * *").unwrap();
        let spring = [(0, 60 * MIN, 0), (60 * MIN, 3 * DAY, 60 * MIN)];
        assert_eq!(
            rule.collect(&spring, 0, 1).unwrap(),
            vec![V::Num(DAY + 30 * MIN)]
        );
        let fall = [(0, 60 * MIN, 60 * MIN), (60 * MIN, 3 * DAY, 0)];
        assert_eq!(
            rule.collect(&fall, 0, 2).unwrap(),
            vec![V::Num(30 * MIN), V::Num(90 * MIN)]
        );
        assert_eq!(
            rule.collect(&fall, 30 * MIN, 1).unwrap(),
            vec![V::Num(90 * MIN)]
        );
    }
    #[test]
    fn rejects_unbounded_and_non_numeric() {
        for bad in [
            "0 0 * * 8",
            "* * * * * ; cmd",
            "*/0 0 * * *",
            "1-2-3 * * * *",
            "*/1/2 * * * *",
            "* 24 * * *",
            "00 12 *-1 * *",
            "0 0 1, * *",
        ] {
            assert!(Cron::parse(bad).is_err(), "{bad}");
        }
    }
}
