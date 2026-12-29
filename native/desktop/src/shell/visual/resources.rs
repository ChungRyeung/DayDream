//! The dashboard consumes only a bounded, display-ready metrics projection.
#![forbid(unsafe_code)]
use super::{Painter, Preview, decode_string};

struct Card {
    title: String,
    value: String,
    detail: String,
    ratio: i16,
}
struct Row {
    waiting: bool,
    label: String,
    provider: String,
    reason: String,
}
pub(super) struct Dashboard {
    title: String,
    cards: Vec<Card>,
    rows: Vec<Row>,
}
pub(super) fn parse(it: &mut std::str::Split<'_, char>) -> Option<Dashboard> {
    fn text(it: &mut std::str::Split<'_, char>) -> Option<String> {
        let field = it.next()?;
        if field.len() > 1200 {
            return None;
        }
        decode_string(field)
    }
    let title = text(it)?;
    let mut cards = Vec::new();
    for _ in 0..6 {
        cards.push(Card {
            title: text(it)?,
            value: text(it)?,
            detail: text(it)?,
            ratio: it.next()?.parse().ok().filter(|x| (-1..=100).contains(x))?,
        })
    }
    let mut rows = Vec::new();
    let n = it
        .next()?
        .parse::<usize>()
        .ok()
        .filter(|count| *count <= 16)?;
    for _ in 0..n {
        rows.push(Row {
            waiting: match it.next()? {
                "1" => true,
                "0" => false,
                _ => return None,
            },
            label: text(it)?,
            provider: text(it)?,
            reason: text(it)?,
        })
    }
    Some(Dashboard { title, cards, rows })
}
impl Dashboard {
    pub(super) fn paint(&self, p: &Painter, v: &Preview) {
        let (w, h) = (v.width, v.height);
        let cols = if w >= 715. { 3 } else { 2 };
        let gap = 12.;
        let left = 18.;
        let cw = ((w - 2. * left + gap) / cols as f32 - gap).max(1.);
        let ch = if cols == 3 {
            (h * 0.20).clamp(112., 150.)
        } else {
            (h * 0.17).clamp(96., 136.)
        };
        let muted = if v.contrast { 0xffffff } else { 0xa0a4ab };
        let ink = 0xecedef;
        let mint = 0x7bd8bc;
        let amber = 0xefbf78;
        p.text(
            v.tr("시스템 자원", "Resources"),
            left,
            15.,
            w * 0.44,
            32.,
            17.,
            true,
            false,
            ink,
        );
        p.text(
            &self.title,
            w * 0.49,
            21.,
            w * 0.51 - left,
            25.,
            13.,
            true,
            false,
            mint,
        );
        p.rect(0., 51., w, 1., 0x34363b);
        for (i, c) in self.cards.iter().enumerate() {
            let x = left + (cw + gap) * (i % cols) as f32;
            let y = 62. + (ch + gap) * (i / cols) as f32;
            let accent = if c.ratio >= 90 {
                amber
            } else if i % 2 == 0 {
                0x96b4ff
            } else {
                mint
            };
            p.rounded(x, y, cw, ch, 13., 0x34363b);
            p.rounded(
                x + 1.,
                y + 1.,
                cw - 2.,
                ch - 2.,
                12.,
                if v.contrast { 0x171717 } else { 0x232427 },
            );
            p.rounded(x + 13., y + 15., 8., 8., 4., accent);
            p.text(
                &c.title,
                x + 28.,
                y + 9.,
                cw - 40.,
                21.,
                13.,
                true,
                false,
                muted,
            );
            p.text(
                &c.value,
                x + 12.,
                y + ch * 0.31,
                cw - 24.,
                ch * 0.30,
                if cw < 212. { 18. } else { 23. },
                true,
                false,
                ink,
            );
            p.text(
                &c.detail,
                x + 12.,
                y + ch - 37.,
                cw - 21.,
                19.,
                12.,
                false,
                false,
                muted,
            );
            if c.ratio >= 0 {
                p.rounded(x + 12., y + ch - 12., cw - 24., 4., 2., 0x34363b);
                if c.ratio > 0 {
                    p.rounded(
                        x + 12.,
                        y + ch - 12.,
                        (cw - 24.) * f32::from(c.ratio) / 100.,
                        4.,
                        2.,
                        accent,
                    )
                }
            }
        }
        let y = 66. + (ch + gap) * (6 / cols) as f32;
        p.text(
            v.tr("역할과 대기열", "Live tasks"),
            left,
            y,
            w - 2. * left,
            27.,
            16.,
            true,
            false,
            ink,
        );
        let y = y + 36.;
        let name = w * 0.34;
        let state = w * 0.69;
        if self.rows.is_empty() {
            p.text(
                v.tr("진행 중인 작업이 없습니다.", "No active tasks."),
                left,
                y,
                w - 2. * left,
                26.,
                13.,
                false,
                false,
                muted,
            );
        }
        for (i, r) in self.rows.iter().enumerate() {
            let y = y + i as f32 * 37.;
            if y + 37. > h - 36. {
                break;
            }
            let tone = if r.waiting { amber } else { mint };
            p.line(left, y, w - left, y, 1., 0x34363b);
            p.rounded(left, y + 14., 7., 7., 3.5, tone);
            p.text(
                &r.label,
                left + 15.,
                y + 7.,
                name - left - 20.,
                22.,
                12.,
                true,
                false,
                ink,
            );
            p.text(
                &r.provider,
                name,
                y + 7.,
                state - name - 5.,
                22.,
                12.,
                false,
                false,
                muted,
            );
            p.text(
                &r.reason,
                state,
                y + 7.,
                w - state - left,
                22.,
                12.,
                true,
                false,
                tone,
            );
        }
        p.text(
            v.tr(
                "대기 중인 역할을 먼저 표시합니다. 전체 보기  →  역할 · 대기열",
                "Pending first. Use the queue to jump to a role.",
            ),
            left,
            h - 30.,
            w - 2. * left,
            23.,
            12.,
            false,
            false,
            muted,
        )
    }
}
#[test]
fn dashboard_unknown_is_not_zero() {
    let input = format!("-{}\t0", "\t-\t-\t-\t-1".repeat(6));
    let board = parse(&mut input.split('\t')).unwrap();
    assert_eq!(board.cards[0].ratio, -1);
    assert!(parse(&mut input.replace("-1", "120").split('\t')).is_none());
}
