//! Shared geometry for the native canvas, hit targets, ports and minimap.
#![forbid(unsafe_code)]
use super::*;
const PAPER: u32 = 0x17181a;
const PANEL: u32 = 0x1e1f22;
const LINE: u32 = 0x34363b;
const TEXT: u32 = 0xecedef;
const MUTED: u32 = 0xbcbfc5;
const MINT: u32 = 0xa5e4cf;
const BLUE: u32 = 0x98bdf5;
const PURPLE: u32 = 0xc6a6fe;
const PINK: u32 = 0xf1a6be;
const GOLD: u32 = 0xefbf78;
fn mix(a: u32, b: u32, t: u32) -> u32 {
    [0, 8, 16]
        .into_iter()
        .map(|i| ((((a >> i) & 255) * (100 - t) + ((b >> i) & 255) * t) / 100) << i)
        .sum()
}
fn tag(role: &str) -> (&'static str, &'static str, u32) {
    match role {
        "input" => ("▤", "Input", BLUE),
        "workspace" => ("▱", "Folder", GOLD),
        "plan" => ("≡", "Plan", BLUE),
        "code" => ("‹›", "Code", MINT),
        "test" => ("⊙", "Test", PURPLE),
        "review" => ("◇", "Review", PINK),
        "check" => ("✓", "Check", MINT),
        "approval" => ("◇", "Approval", GOLD),
        "apply" => ("↑", "Apply", MINT),
        "condition" => ("⑂", "If", PURPLE),
        "human" => ("?", "Ask", GOLD),
        "merge" => ("⋈", "Merge", BLUE),
        "retry" => ("↻", "Retry", GOLD),
        "settings" => ("≡", "Config", BLUE),
        "fanout" => ("⑂", "Fan out", MINT),
        "subflow" => ("▱", "Flow", PURPLE),
        _ => ("·", "Node", BLUE),
    }
}
fn hue(s: &str) -> u32 {
    match s {
        "workspace" | "settings" | "answer" => BLUE,
        "when" | "yes" | "no" | "policy" | "retry" => PURPLE,
        "approval" => GOLD,
        _ => MINT,
    }
}
pub(crate) fn label(s: &str) -> &str {
    match s {
        "request" => "요청",
        "workspace" => "작업 폴더",
        "answer" => "답변",
        "plan" => "계획",
        "patch" => "변경안",
        "patches" => "변경안 +",
        "reference" => "참고 변경",
        "target" => "검토 대상",
        "findings" => "검토 판정",
        "reviews" => "검토 결과 +",
        "candidate" => "후보",
        "checks" => "후보 검사",
        "final" => "최종본",
        "finalChecks" => "최종 검사",
        "settings" => "설정 +",
        "when" => "실행 조건",
        "retry" => "반복 정책",
        "approval" => "승인",
        "summary" => "리뷰 종합",
        "items" => "결과 +",
        "results" => "병합 결과",
        "yes" => "참",
        "no" => "거짓",
        "source" => "비교 대상",
        "analysis" => "분석",
        "replan" => "재계획",
        "policy" => "정책",
        _ => s,
    }
}
/// Compute socket state once per revision, independent of mouse repaints.
pub(super) fn occupancy(
    nodes: &[Node],
    links: &[(usize, usize)],
    names: &[(String, String)],
) -> Vec<[Vec<bool>; 2]> {
    let mut sockets = std::collections::HashSet::with_capacity(links.len() * 2);
    for (i, &(from, to)) in links.iter().enumerate() {
        sockets.insert((from, true, names.get(i).map(|p| p.0.as_str())));
        sockets.insert((to, false, names.get(i).map(|p| p.1.as_str())));
    }
    nodes
        .iter()
        .enumerate()
        .map(|(n, node)| {
            [false, true].map(|out| {
                ports(if out { &node.outputs } else { &node.inputs })
                    .map(|port| sockets.contains(&(n, out, (!names.is_empty()).then_some(port))))
                    .collect()
            })
        })
        .collect()
}
fn ports(s: &str) -> impl Iterator<Item = &str> {
    s.split(" · ").filter(|v| !v.is_empty())
}
impl Node {
    pub(super) fn role(&self) -> &str {
        self.kind.split('\n').next().unwrap_or_default()
    }
    pub(super) fn summary(&self) -> String {
        self.kind
            .split_once('\n')
            .map_or_else(|| self.kind.clone(), |(_, s)| s.into())
    }
    pub(super) fn height(&self) -> f32 {
        let rows = ports(&self.inputs)
            .count()
            .max(ports(&self.outputs).count());
        (84. + 28. * rows as f32).max(NH)
    }
    pub(super) fn port_at(&self, r: Area, out: bool, p: Point) -> f32 {
        let k = r.w / NW;
        ports(if out { &self.outputs } else { &self.inputs })
            .position(|s| {
                let (x, y) = self.anchor(r, out, s);
                (x - p.0).abs() <= 14. * k.max(0.55) && (y - p.1).abs() <= 12. * k
            })
            .map_or(0., |i| i as f32 + 1.)
    }
    fn anchor(&self, r: Area, out: bool, name: &str) -> Point {
        let index = ports(if out { &self.outputs } else { &self.inputs })
            .position(|x| x == name)
            .unwrap_or(0);
        let k = r.w / NW;
        (
            if out { r.x + r.w } else { r.x },
            r.y + k * (83. + 28. * index as f32),
        )
    }
}
pub(super) fn bar(w: f32) -> Vec<(Area, &'static str, i32)> {
    let mut items = vec![];
    let left = if w < 510. { 6. } else { 100. };
    let end = if w < 680. {
        w - 5.
    } else if w < 1030. {
        w - 151.
    } else {
        w - 247.
    };
    let mut x = left;
    for (name, cmd, width) in [
        ("⑂  고급 노드", 0, 90.),
        ("▤  요청", 1, 64.),
        ("▱  작업 폴더", 2, 91.),
        ("✧  에이전트", 3, 91.),
        ("✓  검사", 4, 64.),
        ("◇  승인", 5, 64.),
        ("↑  적용", 6, 64.),
        ("▱  하위 흐름", 8, 94.),
        ("◷  자동화", -6, 79.),
        ("⑂  조건", 7, 70.),
        ("⋈  병합", 13, 66.),
        ("↻  재시도", 14, 80.),
    ] {
        if x + width > end {
            break;
        }
        items.push((Area::new(x, 62., width, 28.), name, cmd));
        x += width + 3.;
    }
    if w >= 680. {
        let extra = if w >= 1030. { 96. } else { 0. };
        if extra > 0. {
            items.push((Area::new(w - 95., 62., 88., 28.), "연결 확인", -7));
        }
        for (i, (name, cmd, width)) in [("↶", -2, 30.), ("↷", -3, 30.), ("정렬", -5, 66.)]
            .into_iter()
            .enumerate()
        {
            items.push((
                Area::new(w - 144. - extra + i as f32 * 34., 62., width, 28.),
                name,
                cmd,
            ))
        }
    }
    items
}
pub(super) fn zoom_bar(v: &Preview) -> Area {
    Area::new(v.width - 201., v.height - 94., 184., 39.)
}
fn curve((x, y): Point, (u, v): Point, t: f32) -> Point {
    let d = ((u - x).abs() * 0.48).clamp(28., 165.);
    let a = 1. - t;
    (
        a * a * a * x + 3. * a * a * t * (x + d) + 3. * a * t * t * (u - d) + t * t * t * u,
        y + (v - y) * t * t * (3. - 2. * t),
    )
}
pub(super) fn wire_at(b: &Board, c: Camera, p: Point) -> Option<usize> {
    let rects = b
        .nodes
        .iter()
        .map(|n| bounds_of(c.at(n)))
        .collect::<Vec<_>>();
    let mut nearest = 5.0;
    let mut choice = None;
    for (i, &(a, z)) in b.links.iter().enumerate() {
        let Some((start, stop)) = b.ports.get(i) else {
            continue;
        };
        let u = b.nodes[a].anchor(c.at(&b.nodes[a]), true, start);
        let v = b.nodes[z].anchor(c.at(&b.nodes[z]), false, stop);
        if p.0 < u.0.min(v.0) - 171. || p.0 > u.0.max(v.0) + 171. {
            continue;
        }
        let mut prev = u;
        let lane = b.links[..i].iter().filter(|&&pair| pair == (a, z)).count();
        for next in crate::wiring::route(u, v, a, z, &rects, lane)
            .into_iter()
            .skip(1)
        {
            let (dx, dy) = (next.0 - prev.0, next.1 - prev.1);
            let t = (((p.0 - prev.0) * dx + (p.1 - prev.1) * dy) / (dx * dx + dy * dy).max(0.0001))
                .clamp(0., 1.);
            let distance = (p.0 - prev.0 - dx * t).hypot(p.1 - prev.1 - dy * t);
            if distance < nearest {
                nearest = distance;
                choice = Some(i)
            }
            prev = next;
        }
    }
    choice
}
fn bounds_of(a: Area) -> crate::wiring::Bounds {
    [a.x, a.y, a.x + a.w, a.y + a.h]
}
fn routed_wire(p: &Painter, points: &[Point], tone: u32, dash: bool, stroke: f32) {
    let mut pos = 0.;
    for pair in points.windows(2) {
        let (x, y) = pair[0];
        let (u, v) = pair[1];
        if !dash {
            p.line(x, y, u, v, stroke, tone);
            continue;
        }
        let length = (u - x).hypot(v - y).min(1200.);
        let mut i = 0.;
        while i < length {
            let t = (i + 3.).min(length);
            if (pos as usize / 7).is_multiple_of(2) {
                p.line(
                    x + (u - x) * i / length,
                    y + (v - y) * i / length,
                    x + (u - x) * t / length,
                    y + (v - y) * t / length,
                    stroke,
                    tone,
                );
            }
            pos += t - i;
            i = t;
        }
    }
}
pub(crate) fn wire(
    p: &Painter,
    (x, y): Point,
    (u, v): Point,
    color: u32,
    dash: bool,
    thickness: f32,
) {
    let length = (x - u).hypot(y - v);
    let segments = if dash {
        (length / 3.4).round().clamp(22., 210.)
    } else if (y - v).abs() < 0.5 && u >= x + 56. {
        1.
    } else {
        (length.sqrt() * 1.9).round().clamp(12., 90.)
    } as usize;
    let mut prev = (x, y);
    for i in 1..=segments {
        let t = i as f32 / segments as f32;
        let next = curve((x, y), (u, v), t);
        if !dash || i % 3 != 0 {
            p.line(prev.0, prev.1, next.0, next.1, thickness, color)
        }
        prev = next;
    }
}
fn box_at(p: &Painter, r: Area, radius: f32, border: u32, fill: u32) {
    p.rounded(r.x, r.y, r.w, r.h, radius, border);
    let inside = r.inset(1.);
    p.rounded(
        inside.x,
        inside.y,
        inside.w,
        inside.h,
        (radius - 1.).max(0.),
        fill,
    );
}
fn snapped(s: &str, limit: usize) -> String {
    if s.chars().count() > limit {
        let mut v = s.chars().take(limit.saturating_sub(1)).collect::<String>();
        v.push('…');
        v
    } else {
        s.into()
    }
}
fn width(s: &str, px: f32) -> f32 {
    s.chars()
        .map(|c| if c.is_ascii() { 0.54 } else { 0.99 })
        .sum::<f32>()
        * px
}
impl Overlay {
    pub(super) fn board(&self, p: &Painter, v: &Preview, b: &Board) {
        let (w, h) = (v.width, v.height);
        let c = self.camera;
        let pad = if v.contrast { 0 } else { PAPER };
        p.rect(0., 0., w, h, pad);
        let dot = (22. * c.k).clamp(15., 36.);
        let mut x = c.x.rem_euclid(dot);
        while x < w {
            let mut y = c.y.rem_euclid(dot);
            while y < h {
                p.rounded(x, y, 2., 2., 1., 0x35373c);
                y += dot
            }
            x += dot
        }
        let bounds = |i: usize| {
            let n = &b.nodes[i];
            let mut a = c.at(n);
            if let Some(Drag::Node(j, _)) = self.drag
                && (j == i || n.selected && b.nodes[j].selected)
            {
                a.x += self.cursor.0 - self.start.0;
                a.y += self.cursor.1 - self.start.1;
            }
            a
        };
        let hover = if self.drag.is_none() && self.cursor.1 >= 99. && self.cursor.1 < v.height - 36.
        {
            hit(b, c, self.cursor)
        } else {
            None
        };
        let edge_hit = if hover.is_none() && self.drag.is_none() && self.cursor.1 >= 99. {
            wire_at(b, c, self.cursor)
        } else {
            None
        };
        let rects = (0..b.nodes.len())
            .map(|i| bounds_of(bounds(i)))
            .collect::<Vec<_>>();
        for (index, &(from, to)) in b.links.iter().enumerate() {
            let (source, target) = b
                .ports
                .get(index)
                .map_or(("", ""), |(a, b)| (a.as_str(), b.as_str()));
            let a = b.nodes[from].anchor(bounds(from), true, source);
            let z = b.nodes[to].anchor(bounds(to), false, target);
            let active = b.nodes[from].selected
                || b.nodes[to].selected
                || hover == Some(from)
                || hover == Some(to)
                || edge_hit == Some(index);
            let accent = hue(if target.is_empty() { source } else { target });
            if a.1.max(z.1) < 96.
                || a.1.min(z.1) > h - 32.
                || a.0.max(z.0) < -168.
                || a.0.min(z.0) > w + 168.
            {
                continue;
            }
            let lane = b.links[..index]
                .iter()
                .filter(|&&pair| pair == (from, to))
                .count();
            let path = crate::wiring::route(a, z, from, to, &rects, lane);
            routed_wire(
                p,
                &path,
                if v.contrast {
                    0xffffff
                } else if active {
                    accent
                } else {
                    mix(pad, accent, 70)
                },
                accent == BLUE,
                if active { 2. } else { 1.4 },
            );
        }
        if let Some(Drag::Link(i, reverse)) = self.drag {
            let r = bounds(i);
            let n = &b.nodes[i];
            let nearest = ports(if reverse { &n.inputs } else { &n.outputs })
                .min_by_key(|s| (n.anchor(r, !reverse, s).1 - self.start.1).abs() as i32)
                .unwrap_or_default();
            wire(
                p,
                if reverse {
                    self.cursor
                } else {
                    n.anchor(r, true, nearest)
                },
                if reverse {
                    n.anchor(r, false, nearest)
                } else {
                    self.cursor
                },
                hue(nearest),
                false,
                2.,
            )
        }
        for (i, n) in b.nodes.iter().enumerate() {
            let r = bounds(i);
            if r.x + r.w < 0. || r.x > w || r.y + r.h < 96. || r.y > h - 35. {
                continue;
            }
            let k = c.k;
            let (symbol, badge, tone) = tag(n.role());
            let color = if v.contrast { 0xffffff } else { tone };
            let edge = if n.selected || hover == Some(i) {
                color
            } else {
                mix(LINE, color, 24)
            };
            if n.selected {
                box_at(
                    p,
                    r.inset(-3.),
                    14. * k,
                    mix(pad, tone, 29),
                    mix(pad, tone, 24),
                )
            }
            box_at(p, r, 12. * k, edge, if v.contrast { 0 } else { PANEL });
            if k < 0.28 {
                continue;
            }
            let title = if v.contrast { 0 } else { mix(PANEL, tone, 7) };
            p.rounded(r.x + 1., r.y + 1., r.w - 2., 70. * k, 11. * k, title);
            p.rect(r.x + 1., r.y + 39. * k, r.w - 2., 31. * k, title);
            let txt = |s: &str, x: f32, y: f32, w: f32, size: f32, bold: bool, ink: u32| {
                p.text(
                    s,
                    r.x + x * k,
                    r.y + y * k,
                    w * k,
                    26. * k,
                    (size * k).clamp(8., 24.),
                    bold,
                    false,
                    ink,
                );
            };
            let badge = if k < 0.51 && badge.len() > 5 {
                &badge[..3]
            } else {
                badge
            };
            let tag_w = width(badge, (8. / k).max(13.)) + 15.;
            p.rounded(
                r.x + (NW - tag_w - 11.) * k,
                r.y + 11. * k,
                tag_w * k,
                22. * k,
                5. * k,
                mix(title, color, 11),
            );
            txt(symbol, 12., 8., 22., 16., true, color);
            txt(&n.name, 34., 8., NW - tag_w - 48., 16., true, TEXT);
            txt(badge, NW - tag_w - 5., 9., tag_w, 13., true, color);
            txt(
                &snapped(&n.summary(), 26),
                13.,
                36.,
                NW - 23.,
                14.4,
                false,
                MUTED,
            );
            for out in [false, true] {
                for (j, name) in ports(if out { &n.outputs } else { &n.inputs }).enumerate() {
                    let on = b.occupied[i][usize::from(out)][j];
                    let col = hue(name);
                    let (x, y) = n.anchor(r, out, name);
                    let rad = (6. * k).clamp(3., 9.);
                    let near = (x - self.cursor.0).abs() <= 14. * k.max(0.55)
                        && (y - self.cursor.1).abs() <= 12. * k;
                    if near
                        && !matches!(self.drag,Some(Drag::Link(start,reverse)) if start==i || out!=reverse)
                    {
                        let r = rad + 4.;
                        p.rounded(x - r, y - r, r * 2., r * 2., r, mix(pad, col, 46));
                    }
                    p.rounded(x - rad, y - rad, 2. * rad, 2. * rad, rad, col);
                    if !on {
                        let rad = rad * 0.68;
                        p.rounded(x - rad, y - rad, 2. * rad, 2. * rad, rad, PAPER)
                    }
                    if k < 0.35 {
                        continue;
                    }
                    let caption = crate::prefs::label(label(name));
                    let len = width(caption, (8. / k).max(14.)) + 8.;
                    txt(
                        caption,
                        if out {
                            (NW - 11. - len).max(NW / 2.)
                        } else {
                            13.
                        },
                        70. + 28. * j as f32,
                        if out {
                            len.min(NW / 2. - 11.)
                        } else {
                            NW / 2. - 10.
                        },
                        14.,
                        on,
                        if on { TEXT } else { MUTED },
                    )
                }
            }
        }
        if let Some(Drag::Palette(_)) = self.drag
            && self.cursor.1 >= 99.
        {
            let (x, y) = self.cursor;
            box_at(p, Area::new(x, y, 116., 42.), 6., MINT, PANEL);
            p.text(
                if crate::prefs::english() {
                    "＋ Drop here"
                } else {
                    "＋ 여기에 추가"
                },
                x + 8.,
                y,
                100.,
                42.,
                12.,
                true,
                false,
                MINT,
            );
        }
        if let Some(Drag::Band) = self.drag {
            let (x, y) = self.start;
            let (u, z) = self.cursor;
            for (a, b, c, d) in [(x, y, u, y), (u, y, u, z), (u, z, x, z), (x, z, x, y)] {
                p.line(a, b, c, d, 1.4, MINT)
            }
        }
        if let Some(i) = edge_hit
            && let Some((a, z)) = b.ports.get(i)
        {
            let (from, to) = b.links[i];
            let hint = format!(
                "{}  ·  {}   →   {}  ·  {}",
                b.nodes[from].name,
                label(a),
                b.nodes[to].name,
                label(z)
            );
            let width = (width(&hint, 12.) + 27.).min((w - 20.).max(1.));
            let x = (self.cursor.0 + 12.).min(w - width - 10.);
            let y = (self.cursor.1 - 41.).max(100.);
            box_at(p, Area::new(x, y, width, 29.), 6., LINE, PANEL);
            p.text(&hint, x + 9., y, width - 13., 29., 12., true, false, MINT);
        }
        self.chrome(p, v, b)
    }
    fn chrome(&self, p: &Painter, v: &Preview, b: &Board) {
        let (w, h) = (v.width, v.height);
        let bottom = h - 36.;
        let mm = map(v);
        if w > 410. && h > 364. {
            box_at(p, mm, 9., LINE, 0x22252b);
            let mini = Camera::fit(&b.nodes, mm.inset(8.), 1.);
            for n in &b.nodes {
                let a = mini.at(n);
                p.rounded(
                    a.x,
                    a.y,
                    a.w.max(2.),
                    a.h.max(2.),
                    1.5,
                    mix(PANEL, tag(n.role()).2, 74),
                )
            }
            let mut outline = [0.; 4];
            for (i, (a, z)) in [(0., 99.), (w, h - 36.)].into_iter().enumerate() {
                let (x, y) = self.camera.world((a, z));
                outline[i * 2] = (mini.x + x * mini.k).clamp(mm.x + 2., mm.x + mm.w - 2.);
                outline[i * 2 + 1] = (mini.y + y * mini.k).clamp(mm.y + 2., mm.y + mm.h - 2.);
            }
            let [a, z, c, d] = outline;
            for (x, y, u, v) in [(a, z, c, z), (c, z, c, d), (c, d, a, d), (a, d, a, z)] {
                p.line(x, y, u, v, 1., 0x818895)
            }
        }
        let zoom = zoom_bar(v);
        box_at(p, zoom, 9., LINE, PANEL);
        for (t, x) in [
            ("−", 14.),
            (&format!("{:.0}%", self.camera.k * 100.), 49.),
            ("+", 108.),
            ("⛶", 152.),
        ] {
            p.text(
                t,
                zoom.x + x,
                zoom.y,
                46.,
                38.,
                if x == 49. { 13. } else { 18. },
                true,
                false,
                TEXT,
            )
        }
        p.rect(0., 0., w, 54., PAPER);
        p.rect(0., 54., w, 45., PANEL);
        for y in [53., 98.] {
            p.rect(0., y, w, 1., LINE)
        }
        if !crate::standalone::native_core() || v.width < 540. {
            p.rounded(15., 11., 31., 31., 8., 0x26282b);
            p.rounded(22., 17., 18., 19., 9., TEXT);
            p.rect(22., 17., 9., 19., TEXT);
            p.text("✦", 23., 14., 19., 24., 14., true, false, PAPER);
        }
        p.text("DayDream", 55., 0., 90., 53., 15., true, false, TEXT);
        if w > 810. {
            p.text("/", 146., 0., 19., 53., 16., false, false, 0x777a82);
            p.text(
                &b.title,
                171.,
                0.,
                (w - 810.).clamp(0., 215.),
                53.,
                14.,
                true,
                false,
                TEXT,
            )
        }
        for (area, key, id) in bar(self.tool_width(v)) {
            let highlighted = matches!(id, 0 | 8 | -5 | -6 | -7);
            if area.contains(self.cursor.0, self.cursor.1) {
                box_at(p, area, 7., MINT, 0x283733)
            } else if highlighted {
                box_at(p, area, 7., 0x44464d, 0x26282b)
            }
            p.text(
                key,
                area.x + 8.,
                area.y,
                area.w - 10.,
                area.h,
                12.4,
                true,
                false,
                if id == 0 { MINT } else { MUTED },
            );
        }
        p.rect(0., bottom, w, 36., PANEL);
        p.rect(0., bottom, w, 1., LINE);
        p.text(
            "작성 순서 실행",
            15.,
            bottom,
            98.,
            36.,
            12.,
            true,
            false,
            TEXT,
        );
        for (x, s, col) in [
            (120., "자료", MINT),
            (194., "설정", BLUE),
            (269., "실행 조건", PURPLE),
        ] {
            if x + 260. > w {
                break;
            }
            for j in 0..3 {
                p.rect(
                    x + (j * 7) as f32,
                    bottom + 18.,
                    if col == BLUE { 4. } else { 7. },
                    1.6,
                    col,
                )
            }
            p.text(s, x + 29., bottom, 64., 36., 12., false, false, MUTED)
        }
        let info = if crate::prefs::english() {
            format!(
                "{} nodes   ·   {} links   /   {} selected",
                b.nodes.len(),
                b.links.len(),
                b.nodes.iter().filter(|n| n.selected).count()
            )
        } else {
            format!(
                "{}개 노드   ·   {}개 연결    /    {}개 선택",
                b.nodes.len(),
                b.links.len(),
                b.nodes.iter().filter(|n| n.selected).count()
            )
        };
        p.text(&info, w - 230., bottom, 220., 36., 12., false, false, MUTED);
        p.rect(w, 0., 1500., h, PANEL);
        p.rect(w, 0., 1500., 53., PAPER);
        for y in [53., 98.] {
            p.rect(w, y, 1500., 1., LINE)
        }
        p.rect(w - 1., 99., 1., h - 99., LINE)
    }
}
