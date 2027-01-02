//! Typed PC overlays. All effects return through the revision of the visible form.
use super::*;
use crate::model::Area;
use crate::work::decode_string;
mod canvas;
mod paint;
pub(crate) use canvas::{label as port_label, wire};
mod dashboard;
mod resources;
type Point = (f32, f32);
const NW: f32 = 216.;
const NH: f32 = 102.;
struct Node {
    x: f32,
    y: f32,
    selected: bool,
    name: String,
    kind: String,
    inputs: String,
    outputs: String,
}
struct Board {
    occupied: Vec<[Vec<bool>; 2]>,
    title: String,
    nodes: Vec<Node>,
    links: Vec<(usize, usize)>,
    ports: Vec<(String, String)>,
}
struct Chart {
    kind: String,
    title: String,
    labels: Vec<String>,
    rows: Vec<(String, Vec<i16>)>,
}
enum Data {
    Resources(resources::Dashboard),
    Board(Board),
    Chart(Chart),
    Usage(serde_json::Value),
    Qr(usize, String),
}
fn parse(raw: &str, rev: u64) -> Option<Data> {
    let mut it = raw.split('\t');
    if it.next()?.parse::<u64>().ok()? != rev {
        return None;
    }
    let kind = it.next()?;
    let count = |s: &str, max: usize| s.parse::<usize>().ok().filter(|&x| x <= max);
    let coord = |s: &str| {
        s.parse::<i32>()
            .ok()
            .filter(|x| x.unsigned_abs() <= 10_000_000)
            .map(|v| v as f32)
    };
    let d = match kind {
        "usage" => Data::Usage(dashboard::parse(&decode_string(it.next()?)?)?),
        "resources" => Data::Resources(resources::parse(&mut it)?),
        "board" => {
            let title = decode_string(it.next()?)?;
            let n = count(it.next()?, 512)?;
            let m = count(it.next()?, 4096)?;
            let mut nodes = Vec::with_capacity(n);
            for _ in 0..n {
                nodes.push(Node {
                    x: coord(it.next()?)?,
                    y: coord(it.next()?)?,
                    selected: count(it.next()?, 1)? == 1,
                    name: decode_string(it.next()?)?,
                    kind: decode_string(it.next()?)?,
                    inputs: decode_string(it.next()?)?,
                    outputs: decode_string(it.next()?)?,
                });
            }
            let mut links = vec![];
            for _ in 0..m {
                links.push((
                    count(it.next()?, n.checked_sub(1)?)?,
                    count(it.next()?, n - 1)?,
                ))
            }
            let mut ports = vec![];
            if it.clone().next() == Some("ports") {
                it.next();
                for _ in 0..m {
                    let (a, b) = (it.next()?, it.next()?);
                    if a.len() > 128 || b.len() > 128 {
                        return None;
                    }
                    ports.push((a.to_owned(), b.to_owned()))
                }
            }
            let occupied = canvas::occupancy(&nodes, &links, &ports);
            Data::Board(Board {
                occupied,
                ports,
                title,
                nodes,
                links,
            })
        }
        "qr" => {
            let n = count(it.next()?, 200)?;
            let s = it.next()?;
            if n == 0 || s.len() != n * n || s.bytes().any(|b| !matches!(b, b'0' | b'1')) {
                return None;
            }
            Data::Qr(n, s.into())
        }
        "heat" | "line" | "bars" => {
            let title = decode_string(it.next()?)?;
            let cols = count(it.next()?, 200)?;
            let size = count(it.next()?, 64)?;
            if cols == 0 || size == 0 {
                return None;
            }
            let mut labels = vec![];
            for _ in 0..cols {
                labels.push(decode_string(it.next()?)?)
            }
            let mut rows = vec![];
            for _ in 0..size {
                let name = decode_string(it.next()?)?;
                let mut row = vec![];
                for _ in 0..cols {
                    row.push(
                        it.next()?
                            .parse::<i16>()
                            .ok()
                            .filter(|v| (-1..=100).contains(v))?,
                    )
                }
                rows.push((name, row))
            }
            Data::Chart(Chart {
                kind: kind.into(),
                title,
                labels,
                rows,
            })
        }
        _ => return None,
    };
    it.next().is_none().then_some(d)
}
#[derive(Default, Clone, Copy)]
struct Camera {
    x: f32,
    y: f32,
    k: f32,
}
impl Camera {
    fn fit(nodes: &[Node], r: Area, limit: f32) -> Self {
        let (mut x, mut y) = nodes.first().map_or((0., 0.), |n| (n.x, n.y));
        let (mut right, mut bottom) = (x + NW, y + NH);
        for n in nodes {
            x = x.min(n.x);
            y = y.min(n.y);
            right = right.max(n.x + NW);
            bottom = bottom.max(n.y + n.height())
        }
        let k = (r.w / (right - x))
            .min(r.h / (bottom - y))
            .clamp(0.000001, limit);
        Self {
            x: r.x + r.w / 2. - k * (x + right) / 2.,
            y: r.y + r.h / 2. - k * (y + bottom) / 2.,
            k,
        }
    }
    fn at(self, n: &Node) -> Area {
        Area::new(
            self.x + n.x * self.k,
            self.y + n.y * self.k,
            NW * self.k,
            n.height() * self.k,
        )
    }
    fn world(self, (x, y): Point) -> Point {
        ((x - self.x) / self.k, (y - self.y) / self.k)
    }
    fn zoom(&mut self, p: Point, steps: f32) {
        let (x, y) = self.world(p);
        self.k = (self.k * 1.18f32.powf(steps)).clamp(0.02, 2.5);
        self.x = p.0 - x * self.k;
        self.y = p.1 - y * self.k;
    }
}
#[derive(Clone, Copy)]
enum Drag {
    Palette(i32),
    Pan,
    Map,
    Band,
    Node(usize, bool),
    Link(usize, bool),
}
#[derive(Default)]
pub(super) struct Overlay {
    data: Option<Data>,
    fitted: Option<(f32, f32)>,
    camera: Camera,
    scene: String,
    drag: Option<Drag>,
    start: Point,
    cursor: Point,
    pinned: Option<Point>,
    offset: usize,
    pub(super) folded: bool,
    pub(super) usage_details: bool,
}
fn event(kind: &str, index: usize, x: f32, y: f32, other: usize) -> String {
    let limited = |f: f32| f.round().clamp(-999999., 999999.) as i32;
    format!("{kind}\t{index}\t{}\t{}\t{other}", limited(x), limited(y))
}
fn simple(kind: &str) -> String {
    event(kind, 0, 0., 0., 0)
}
fn map(v: &Preview) -> Area {
    Area::new(14., v.height - 142., (v.width * 0.23).clamp(92., 160.), 92.)
}
fn center(v: &Preview) -> Point {
    (v.width / 2., v.height / 2.)
}
fn hit(b: &Board, c: Camera, p: Point) -> Option<usize> {
    b.nodes
        .iter()
        .rposition(|n| c.at(n).inset(-5.).contains(p.0, p.1))
}
impl Overlay {
    pub(super) fn board_visible(&self) -> bool {
        matches!(self.data, Some(Data::Board(_)))
    }
    pub(super) fn inspector_rows(&self) -> Vec<(usize, String, String, String, bool)> {
        let Some(Data::Board(b)) = &self.data else {
            return vec![];
        };
        b.nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| {
                matches!(
                    n.role(),
                    "plan" | "code" | "test" | "review" | "input" | "workspace"
                )
            })
            .map(|(i, n)| (i, n.name.clone(), n.role().into(), n.summary(), n.selected))
            .collect()
    }
    pub(super) fn active(&self) -> bool {
        self.data.is_some()
    }
    pub(super) fn clear(&mut self) {
        self.data = None;
        self.drag = None
    }
    pub(super) fn install(&mut self, raw: &str, rev: u64) -> Option<()> {
        let data = parse(raw, rev)?;
        if let (Some(Data::Usage(old)), Data::Usage(new)) = (&self.data, &data)
            && [
                "tab",
                "page",
                "periodKey",
                "metricKey",
                "scope",
                "model",
                "role",
                "provider",
            ]
            .iter()
            .all(|&key| old[key] == new[key])
        {
            self.data = Some(data);
            return Some(());
        }
        if self.drag.is_some()
            && matches!((&self.data, &data), (Some(Data::Board(_)), Data::Board(_)))
        {
            return Some(());
        }
        if let Data::Board(b) = &data {
            if b.title != self.scene || b.nodes.is_empty() {
                self.camera.k = 0.
            }
            self.scene.clone_from(&b.title);
        }
        self.drag = None;
        self.offset = 0;
        self.pinned = None;
        self.data = Some(data);
        Some(())
    }
    pub(super) fn fit(&mut self, v: &Preview) {
        if let Some(Data::Board(b)) = &self.data {
            self.fitted = Some((v.width, v.height));
            self.camera = Camera::fit(
                &b.nodes,
                Area::new(
                    24.,
                    124.,
                    (v.width - 48.).max(1.),
                    (v.height - 260.).max(1.),
                ),
                1.1,
            )
        }
    }
    fn tool_width(&self, v: &Preview) -> f32 {
        if self.folded && v.width >= 940. && v.height >= 550. {
            v.width - 348.
        } else {
            v.width
        }
    }
    fn pan_map(&mut self, v: &Preview, p: Point) {
        let Some(Data::Board(b)) = &self.data else {
            return;
        };
        self.fitted = None;
        let m = map(v);
        let (x, y) = Camera::fit(&b.nodes, m.inset(8.), 1.)
            .world((p.0.clamp(m.x, m.x + m.w), p.1.clamp(m.y, m.y + m.h)));
        self.camera.x = v.width / 2. - x * self.camera.k;
        self.camera.y = v.height / 2. - y * self.camera.k;
    }
    fn press(&mut self, v: &Preview, p: Point, ctrl: bool, double: bool) -> Option<String> {
        if let Some(Data::Usage(data)) = &self.data {
            if let Some(tab) = dashboard::action(data, v.width, v.height, p) {
                return Some(format!("usage\t{tab}"));
            }
            if let Some(cell) = dashboard::cell_at(data, v.width, v.height, p, self.offset) {
                return Some(format!("usage\t{cell}"));
            }
            if (double || ctrl)
                && let Some(row) = dashboard::interval_at(data, v.width, v.height, p, self.offset)
            {
                if ctrl {
                    return Some(format!("usage\tpast:{row}"));
                }
                return Some(format!("usage\topen:{row}"));
            }
            self.pinned = if self.pinned.is_some() { None } else { Some(p) };
            return None;
        }
        let Some(Data::Board(b)) = &self.data else {
            return None;
        };
        self.start = p;
        self.cursor = p;
        if map(v).contains(p.0, p.1) {
            self.drag = Some(Drag::Map);
            self.pan_map(v, p);
        } else if p.1 < 99. {
            if let Some(tool) = canvas::bar(self.tool_width(v))
                .into_iter()
                .find(|t| t.0.contains(p.0, p.1))
            {
                if tool.2 >= 0 {
                    self.drag = Some(Drag::Palette(tool.2));
                } else {
                    return self.activate_tool(v, tool.2);
                }
            }
        } else if canvas::zoom_bar(v).contains(p.0, p.1) {
            let d = p.0 - canvas::zoom_bar(v).x;
            if d < 36. {
                self.fitted = None;
                self.camera.zoom(center(v), -1.)
            } else if d < 98. {
                self.fit(v)
            } else if d < 134. {
                self.fitted = None;
                self.camera.zoom(center(v), 1.)
            } else {
                self.fit(v)
            }
        } else if p.1 >= v.height - 35. {
            return None;
        } else if let Some(i) = hit(b, self.camera, p) {
            let n = &b.nodes[i];
            let r = self.camera.at(n);
            if double {
                return Some(event(
                    if ctrl { "participant" } else { "edit" },
                    i,
                    0.,
                    0.,
                    0,
                ));
            }
            self.drag = Some(
                if !n.outputs.is_empty() && p.0 >= r.x + r.w - 16. * self.camera.k.max(0.5) {
                    Drag::Link(i, false)
                } else if !n.inputs.is_empty() && n.port_at(r, false, p) > 0. {
                    Drag::Link(i, true)
                } else {
                    Drag::Node(i, ctrl)
                },
            );
        } else if double {
            let (x, y) = self.camera.world(p);
            return Some(event("add", 0, x, y, 0));
        } else if ctrl {
            self.drag = Some(Drag::Band)
        } else if let Some(index) = canvas::wire_at(b, self.camera, p) {
            return Some(event("wire", 0, 0., 0., index));
        } else {
            self.drag = Some(Drag::Pan)
        }
        None
    }
    fn activate_tool(&mut self, v: &Preview, key: i32) -> Option<String> {
        match key {
            -1 => {
                self.fit(v);
                None
            }
            -2 => Some(simple("undo")),
            -3 => Some(simple("redo")),
            -4 => Some(simple("clone")),
            -5 => {
                self.camera.k = 0.;
                Some(simple("arrange"))
            }
            -6 => Some(simple("automate")),
            -7 => Some(simple("inspect")),
            k => Some(event("quick", 0, k as f32, 0., 0)),
        }
    }
    fn release(&mut self, p: Point) -> Option<String> {
        let Some(Data::Board(b)) = &self.data else {
            return None;
        };
        let k = self.camera.k;
        let dx = p.0 - self.start.0;
        let dy = p.1 - self.start.1;
        let moved = dx.abs() + dy.abs() > 4.;
        match self.drag.take()? {
            Drag::Palette(key) if !moved => Some(event("quick", 0, key as f32, 0., 0)),
            Drag::Palette(key) if p.1 >= 99. => {
                let (x, y) = self.camera.world(p);
                Some(event("drop", 0, x, y, key as usize))
            }
            Drag::Palette(_) => None,
            Drag::Pan | Drag::Map => None,
            Drag::Band => {
                let (x, y) = self.start;
                let ids = b
                    .nodes
                    .iter()
                    .enumerate()
                    .filter(|(_, n)| {
                        let r = self.camera.at(n);
                        r.x < x.max(p.0)
                            && r.x + r.w > x.min(p.0)
                            && r.y < y.max(p.1)
                            && r.y + r.h > y.min(p.1)
                    })
                    .map(|(i, _)| i.to_string())
                    .collect::<Vec<_>>();
                Some(if ids.is_empty() || !moved {
                    simple("clear")
                } else {
                    format!("band\t0\t0\t0\t{}", ids.join(","))
                })
            }
            Drag::Node(i, toggle) => Some(event(
                if moved {
                    "move"
                } else if toggle {
                    "toggle"
                } else {
                    "pick"
                },
                i,
                dx / k,
                dy / k,
                0,
            )),
            Drag::Link(i, reverse) => hit(b, self.camera, p).filter(|j| *j != i).map(|j| {
                let (i, j, start, stop) = if reverse {
                    (j, i, p, self.start)
                } else {
                    (i, j, self.start, p)
                };
                let a = &b.nodes[i];
                let z = &b.nodes[j];
                event(
                    "connect",
                    i,
                    a.port_at(self.camera.at(a), true, start),
                    z.port_at(self.camera.at(z), false, stop),
                    j,
                )
            }),
        }
    }
}
impl Window {
    fn graph_event(&mut self, hwnd: HWND, action: Option<String>) {
        match action.as_deref() {
            Some("usage\tdetails") => {
                // When the standard sidebar must remain on screen, let the
                // same control open its full-width F10 view instead.
                if self.width as f32 / self.scale() < 940.
                    || self.height as f32 / self.scale() < 550.
                {
                    self.expand(hwnd);
                    return;
                }
                if let Some(d) = &mut self.desk {
                    d.usage_details = !d.usage_details;
                    self.overlay.pinned = None;
                    let _ = self.layout(hwnd);
                }
                self.redraw(hwnd);
                return;
            }
            Some("usage\tclose") => {
                if self.desk.as_mut().is_some_and(|d| !d.nav(7)) {
                    self.end_stream(hwnd, true)
                }
                self.redraw(hwnd);
                return;
            }
            _ => {}
        }
        if let Some(e) = action
            && let Some(d) = &mut self.desk
            && !d.edit_graph(e)
        {
            self.end_stream(hwnd, true)
        }
        self.redraw(hwnd);
    }
    pub(super) fn overlay_mouse(&mut self, hwnd: HWND, msg: u32, l: LPARAM, x: f32, y: f32) {
        let v = &self.view;
        let o = &mut self.overlay;
        let p = (x, y);
        if o.camera.k == 0. {
            o.fit(v)
        }
        let mut event = None;
        // SAFETY: mouse capture is for this parent only. All child controls use their own input path.
        unsafe {
            match msg {
                WM_RBUTTONUP
                    if p.1 >= 99. && !self.desk.as_ref().is_some_and(desk::Desk::blocks_canvas) =>
                {
                    let Some(Data::Board(board)) = &o.data else {
                        return;
                    };
                    let i = hit(board, o.camera, p);
                    let (x, y) = o.camera.world(p);
                    event = Some(self::event(
                        "context",
                        i.unwrap_or_default(),
                        x,
                        y,
                        usize::from(i.is_some()),
                    ));
                }
                WM_LBUTTONDOWN | WM_LBUTTONDBLCLK => {
                    if self.desk.as_ref().is_some_and(desk::Desk::blocks_canvas) {
                        return;
                    }
                    let _ = SetFocus(Some(hwnd));
                    event = o.press(
                        v,
                        p,
                        GetKeyState(i32::from(VK_CONTROL.0)) < 0
                            || GetKeyState(i32::from(VK_SHIFT.0)) < 0,
                        msg == WM_LBUTTONDBLCLK,
                    );
                    if o.drag.is_some() {
                        SetCapture(hwnd);
                    }
                }
                WM_MOUSEWHEEL => {
                    if let Some(Data::Usage(data)) = &o.data {
                        o.offset = o
                            .offset
                            .saturating_add_signed(if l.0 > 0 { -3 } else { 3 })
                            .min(dashboard::max_offset(data, v.width, v.height));
                        o.pinned = None;
                        self.redraw(hwnd);
                        return;
                    }
                    if !matches!(o.data, Some(Data::Board(_))) {
                        return;
                    }
                    o.fitted = None;
                    if GetKeyState(i32::from(VK_SHIFT.0)) < 0 {
                        o.camera.x += l.0 as f32 * 0.55;
                        self.redraw(hwnd);
                        return;
                    }
                    o.camera.zoom(
                        if o.cursor == (0., 0.) {
                            center(v)
                        } else {
                            o.cursor
                        },
                        l.0 as f32 / 120.,
                    );
                }
                WM_MOUSEMOVE => {
                    let prev = o.cursor;
                    o.cursor = p;
                    if matches!(o.drag, Some(Drag::Map)) {
                        o.pan_map(v, p)
                    }
                    if matches!(o.drag, Some(Drag::Pan)) {
                        o.fitted = None;
                        o.camera.x += x - prev.0;
                        o.camera.y += y - prev.1
                    }
                    if o.drag.is_none()
                        && !matches!(
                            o.data,
                            Some(Data::Chart(_) | Data::Usage(_) | Data::Board(_))
                        )
                    {
                        return;
                    }
                }
                WM_LBUTTONUP if o.drag.is_some() => {
                    event = o.release(p);
                    let _ = ReleaseCapture();
                }
                WM_CAPTURECHANGED => o.drag = None,
                _ => return,
            }
        }
        self.graph_event(hwnd, event)
    }
    pub(super) fn overlay_key(&mut self, hwnd: HWND, key: VIRTUAL_KEY) {
        let o = &mut self.overlay;
        if let Some(Data::Usage(data)) = &o.data {
            if self.desk.as_ref().is_some_and(desk::Desk::blocks_canvas) {
                return;
            }
            match key {
                VK_ESCAPE => {
                    if o.pinned.take().is_none() {
                        return self.graph_event(hwnd, Some("usage\tclose".into()));
                    }
                }
                VK_UP | VK_DOWN => {
                    o.offset = o
                        .offset
                        .saturating_add_signed(if key == VK_UP { -1 } else { 1 })
                        .min(dashboard::max_offset(
                            data,
                            self.view.width,
                            self.view.height,
                        ));
                    o.pinned = None;
                }
                VK_LEFT | VK_RIGHT => {
                    let tab = dashboard::cycle(data, key == VK_RIGHT);
                    return self.graph_event(hwnd, Some(format!("usage\t{tab}")));
                }
                _ => return,
            }
            self.redraw(hwnd);
            return;
        }
        let Some(Data::Board(b)) = &o.data else {
            return;
        };
        // SAFETY: read the calling thread's modifier state.
        let ctrl = unsafe { GetKeyState(i32::from(VK_CONTROL.0)) < 0 };
        // SAFETY: read a modifier, not character data.
        let shift = unsafe { GetKeyState(i32::from(VK_SHIFT.0)) < 0 };
        let selected = b.nodes.iter().position(|n| n.selected);
        let a = match key {
            VK_APPS | VK_F10 => {
                let (x, y) = o.camera.world(center(&self.view));
                let cmd = event(
                    "context",
                    selected.unwrap_or_default(),
                    x,
                    y,
                    usize::from(selected.is_some()),
                );
                return self.graph_event(hwnd, Some(cmd));
            }
            VK_HOME | VK_END if !b.nodes.is_empty() => {
                let i = if key == VK_HOME { 0 } else { b.nodes.len() - 1 };
                return self.graph_event(hwnd, Some(event("pick", i, 0., 0., 0)));
            }
            VK_C if !ctrl => "compare",
            VK_Z if ctrl && shift => "redo",
            VK_A if ctrl => "all",
            VK_A | VK_INSERT => "add",
            VK_D if ctrl => "clone",
            VK_Z if ctrl => "undo",
            VK_Y if ctrl => "redo",
            VK_S if ctrl => "save",
            VK_DELETE => "delete",
            VK_ESCAPE => "clear",
            VK_L if ctrl => "left",
            VK_T if ctrl => "top",
            VK_RETURN if selected.is_some() => {
                return self.graph_event(
                    hwnd,
                    Some(event("edit", selected.unwrap_or_default(), 0., 0., 0)),
                );
            }
            VK_F => {
                o.fit(&self.view);
                ""
            }
            VK_ADD | VK_OEM_PLUS => {
                o.fitted = None;
                o.camera.zoom(center(&self.view), 1.);
                ""
            }
            VK_SUBTRACT | VK_OEM_MINUS => {
                o.fitted = None;
                o.camera.zoom(center(&self.view), -1.);
                ""
            }
            VK_LEFT | VK_RIGHT | VK_UP | VK_DOWN => {
                let amount = if shift { 40. } else { 8. };
                let (x, y) = match key {
                    VK_LEFT => (-amount, 0.),
                    VK_RIGHT => (amount, 0.),
                    VK_UP => (0., -amount),
                    _ => (0., amount),
                };
                if let Some(i) = selected {
                    return self.graph_event(hwnd, Some(event("move", i, x, y, 0)));
                }
                o.fitted = None;
                o.camera.x -= x * 3.;
                o.camera.y -= y * 3.;
                ""
            }
            _ => return,
        };
        self.graph_event(hwnd, (!a.is_empty()).then(|| simple(a)))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    const BOARD: &str =
        "4\tboard\t41\t2\t1\t0\t0\t1\t31\t41\t-\t78\t300\t0\t0\t32\t42\t78\t-\t0\t1";
    #[test]
    fn only_current_complete_overlays() {
        assert!(parse(BOARD, 4).is_some());
        assert!(parse(BOARD, 5).is_none());
        assert!(parse(&format!("{BOARD}7"), 4).is_none());
        assert!(parse("1\tqr\t2\t1010", 1).is_some());
        assert!(parse("1\tqr\t2\t1", 1).is_none());
        assert!(parse("1\theat\t41\t1\t1\t41\t42\t101", 1).is_none());
    }
    #[test]
    fn reverse_port_drag_and_wire_hit_use_the_original_route() {
        let mut o = Overlay::default();
        o.install(&format!("{BOARD}\tports\tx\tx"), 4).unwrap();
        o.camera.k = 1.;
        o.camera.y = 100.;
        let v = Preview::new();
        o.press(&v, (301., 183.), false, false);
        assert_eq!(
            o.release((215., 183.)).as_deref(),
            Some("connect\t0\t1\t1\t1")
        );
        assert_eq!(
            o.press(&v, (255., 183.), false, false).as_deref(),
            Some("wire\t0\t0\t0\t0")
        );
        o.press(&v, (544., 222.), true, false);
        assert_eq!(
            o.release((-10., 110.)).as_deref(),
            Some("band\t0\t0\t0\t0,1")
        );
    }
    #[test]
    fn moves_links_and_zoom_keep_node_identity() {
        let mut o = Overlay::default();
        o.install(BOARD, 4).unwrap();
        let v = Preview::new();
        o.camera.k = 1.;
        o.camera.y = 100.;
        o.press(&v, (214., 120.), false, false);
        assert_eq!(o.release((305., 120.)).unwrap(), "connect\t0\t0\t0\t1");
        o.camera.zoom((50., 120.), 1.);
        o.press(&v, (50., 120.), false, false);
        assert_eq!(o.release((168., 120.)).unwrap(), "move\t0\t100\t0\t0");
    }
    #[test]
    fn named_ports_track_mouse_and_zoom() {
        let mut o = Overlay::default();
        o.install(&format!("{BOARD}\tports\tx\tx"), 4).unwrap();
        let view = Preview::new();
        o.camera.k = 1.;
        o.camera.y = 100.;
        o.press(&view, (215., 183.), false, false);
        assert_eq!(o.release((301., 183.)).unwrap(), "connect\t0\t1\t1\t1");
        o.camera.zoom((215., 183.), 1.);
        o.press(&view, (215., 183.), false, false);
        assert_eq!(o.release((316., 183.)).unwrap(), "connect\t0\t1\t1\t1");
    }
}
