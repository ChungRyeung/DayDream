#![forbid(unsafe_code)]
use super::*;
const INK: u32 = 0xecedef;
const SUB: u32 = 0xbcbfc5;
const BG: u32 = 0x17181a;
const TEAL: u32 = 0xa5e4cf;
const COLORS: [u32; 6] = [0x83acff, TEAL, 0xf7b37e, 0xc8afff, 0xfb89ae, 0xedd575];
impl Overlay {
    pub(in crate::shell) fn paint(
        &mut self,
        p: &Painter,
        v: &Preview,
        desk: Option<&desk::Desk>,
    ) -> Result<()> {
        if self.camera.k == 0. || self.fitted.is_some_and(|size| size != (v.width, v.height)) {
            self.fit(v)
        }
        let (w, h) = (v.width, v.height);
        p.begin(if v.contrast { 0 } else { BG });
        match &self.data {
            Some(Data::Resources(data)) => data.paint(p, v),
            Some(Data::Board(b)) => self.board(p, v, b),
            Some(Data::Qr(n, bits)) => {
                let k = ((w.min(h) - 64.) / (*n + 8) as f32).floor().max(1.);
                let size = k * (*n + 8) as f32;
                let (x, y) = (((w - size) * 0.5).floor(), ((h - size) * 0.5).floor());
                crate::shell::palette::raw(|| {
                    p.rect(x, y, size, size, 0xffffff);
                    for (i, b) in bits.bytes().enumerate() {
                        if b == b'1' {
                            p.rect(
                                x + k * (i % n + 4) as f32,
                                y + k * (i / n + 4) as f32,
                                k,
                                k,
                                0,
                            )
                        }
                    }
                });
                p.text(
                    v.tr(
                        "내 기기로만 스캔하세요 · 등록 후 닫기",
                        "Private pairing · close after scanning",
                    ),
                    20.,
                    h - 33.,
                    w - 40.,
                    26.,
                    13.,
                    true,
                    false,
                    SUB,
                );
            }
            Some(Data::Usage(d)) => dashboard::draw(self, p, v, d),
            Some(Data::Chart(c)) => self.chart(p, v, c),
            None => {}
        }
        if let Some(d) = desk
            && d.dialog(w, h)
        {
            d.dialog_paint(p, w, h);
        }
        p.end()
    }
    fn chart(&self, p: &Painter, v: &Preview, c: &Chart) {
        let w = v.width;
        let h = v.height;
        let line = c.kind == "line";
        let bars = c.kind == "bars";
        let one = c.labels.len() == 1;
        let x = if bars { (w * 0.25).min(162.) } else { 56. };
        let y = 86.;
        let width = (w - x - 36.).max(1.);
        let height = (h - 170.).max(1.);
        let step = width / c.labels.len() as f32;
        let rh = height / c.rows.len() as f32;
        let mut tip = String::new();
        p.text(&c.title, 20., 18., w - 40., 30., 18., true, false, INK);
        let every = (66. / step).ceil().max(1.) as usize;
        for (i, label) in c.labels.iter().enumerate().step_by(every) {
            let left = x + step * i as f32;
            p.text(
                label,
                left,
                y + height + 8.,
                (w - left).min(84.),
                22.,
                11.,
                false,
                true,
                SUB,
            )
        }
        if line {
            for i in 0..=4 {
                let y = y + height * i as f32 / 4.;
                p.line(x, y, x + width, y, 1., 0x354355);
                p.text(
                    &format!("{}%", 100 - 25 * i),
                    6.,
                    y - 9.,
                    46.,
                    20.,
                    11.,
                    false,
                    true,
                    SUB,
                )
            }
            p.line(x, y + height, x + width, y, 1., 0x6481a3)
        }
        for (i, (name, values)) in c.rows.iter().enumerate() {
            let color = COLORS[i % COLORS.len()];
            let top = y + i as f32 * rh;
            if !line {
                p.text(
                    name,
                    12.,
                    top + (rh - 16.) / 2.,
                    x - 16.,
                    18.,
                    11.,
                    false,
                    false,
                    SUB,
                )
            } else if i < 6 {
                p.text(
                    name,
                    14. + i as f32 * 103.,
                    51.,
                    100.,
                    22.,
                    12.,
                    true,
                    false,
                    color,
                )
            }
            let mut prev: Option<Point> = None;
            for (j, &a) in values.iter().enumerate() {
                let left = x + step * j as f32;
                let px = left + step * 0.5;
                let py = y + height * (1. - a.max(0) as f32 / 100.);
                if line {
                    if a < 0 {
                        continue;
                    }
                    if let Some(q) = prev {
                        p.line(q.0, q.1, px, py, 2., color)
                    }
                    prev = Some((px, py));
                    p.rounded(px - 3., py - 3., 6., 6., 3., color)
                } else {
                    let fill = if bars {
                        0x243046
                    } else {
                        match a {
                            ..0 => 0x151c28,
                            0 => 0x202c3e,
                            1..=10 => 0x2b426d,
                            11..=35 => 0x405e99,
                            36..=65 => 0x577cd1,
                            66..=90 => 0x97b5ff,
                            _ => 0xf5a366,
                        }
                    };
                    p.rounded(left, top, (step - 1.).max(1.), (rh - 2.).max(1.), 2., fill);
                    if bars && a > 0 {
                        p.rounded(
                            left,
                            top,
                            if one { step * a as f32 / 100. } else { step },
                            rh - 2.,
                            3.,
                            color,
                        )
                    }
                }
                let hit = if line {
                    Area::new(px - 9., py - 9., 18., 18.)
                } else {
                    Area::new(left, top, step, rh)
                };
                if hit.contains(self.cursor.0, self.cursor.1) {
                    tip = format!(
                        "{}   ·   {}    {}",
                        name,
                        c.labels[j],
                        if a < 0 {
                            "—".into()
                        } else if line {
                            format!("{a}%")
                        } else {
                            format!("{} {a}%", v.tr("상대값", "relative"))
                        }
                    );
                    p.rect(hit.x, hit.y, hit.w, 2., INK);
                }
            }
        }
        p.text(&tip, 18., h - 40., w - 32., 28., 14., true, false, TEAL)
    }
}
