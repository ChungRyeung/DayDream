//! Searchable secondary navigation. The editor/combobox remains the sole
//! source of truth. Card clicks only select an entry, never invoke an action.
use super::*;
use crate::work::Collection;
use std::cell::Cell;
const COUNT: usize = 9;
pub(super) struct Shelf {
    data: Collection,
    query: HWND,
    count: HWND,
    prev: HWND,
    next: HWND,
    buttons: Vec<HWND>,
    page: Cell<usize>,
    rows: Cell<[Option<usize>; COUNT]>,
    last: Cell<usize>,
}
impl Shelf {
    pub(super) fn new(parent: HWND, data: Collection) -> Result<Self> {
        Ok(Self {
            data,
            query: edit(parent, 'e', "")?,
            count: create(parent, 's', "")?,
            prev: create(parent, 'b', "‹")?,
            next: create(parent, 'b', "›")?,
            buttons: (0..COUNT)
                .map(|_| create(parent, 'b', ""))
                .collect::<Result<_>>()?,
            page: Cell::new(usize::MAX),
            last: Cell::new(0),
            rows: Cell::new([None; COUNT]),
        })
    }
    fn handles(&self) -> impl Iterator<Item = HWND> + '_ {
        self.buttons
            .iter()
            .copied()
            .chain([self.query, self.count, self.prev, self.next])
    }
    pub(super) fn contains(&self, h: HWND) -> bool {
        h == self.prev || h == self.next || self.buttons.contains(&h)
    }
    pub(super) fn changed(&self, d: &Desk, h: HWND) -> bool {
        if h == self.query {
            self.page.set(0);
            return true;
        }
        if d.rows[self.data.field].input == h {
            self.page.set(usize::MAX);
            return true;
        }
        false
    }
    pub(super) fn hide(&self) {
        for b in self.handles() {
            compose::hide(b)
        }
    }
    pub(super) fn destroy(self) -> Result<()> {
        for h in self.handles() {
            // SAFETY: these controls belong to this form and are destroyed before the next revision.
            unsafe {
                DestroyWindow(h)?;
            }
        }
        Ok(())
    }
    pub(super) fn pick(&self, d: &Desk, h: HWND) {
        if h == self.prev {
            self.page.set(self.page.get().saturating_sub(1));
            return;
        }
        if h == self.next {
            self.page
                .set(self.page.get().saturating_add(1).min(self.last.get()));
            return;
        }
        let Some(index) = self
            .buttons
            .iter()
            .position(|b| *b == h)
            .and_then(|k| self.rows.get()[k])
        else {
            return;
        };
        let field = self.data.field;
        let input = d.rows[field].input;
        if d.form.fields[field].kind == 'c' {
            // SAFETY: item order is fixed for this revision of the control.
            unsafe {
                SendMessageW(input, CB_SETCURSEL, Some(WPARAM(index)), None);
            }
        } else {
            set(input, &self.data.items[index].1);
        }
    }
    pub(super) fn layout(&self, d: &Desk, rect: [f32; 4], scale: f32, font: HFONT) {
        let [x, y, w, h] = rect;
        let pos = |button, dx, dy, ww, hh| place(button, font, scale, [x + dx, y + dy, ww, hh]);
        let f = &d.form.fields[self.data.field];
        let input = d.rows[self.data.field].input;
        let current = if f.kind == 'c' {
            controls::choice(input, f)
        } else {
            read(input)
        };
        let q = read(self.query).unwrap_or_default().trim().to_lowercase();
        let matches = self
            .data
            .items
            .iter()
            .enumerate()
            .filter(|(_, (name, _))| {
                q.is_empty()
                    || name.to_lowercase().contains(&q)
                    || crate::prefs::label(name).to_lowercase().contains(&q)
            })
            .collect::<Vec<_>>();
        let capacity = (((h - 106.) / 56.) as usize).clamp(1, COUNT);
        let pages = matches.len().div_ceil(capacity).max(1);
        self.last.set(pages - 1);
        let center = matches
            .iter()
            .position(|(_, (_, v))| Some(v) == current.as_ref())
            .unwrap_or_default()
            / capacity;
        let page = if self.page.get() == usize::MAX {
            center
        } else {
            self.page.get().min(pages - 1)
        };
        self.page.set(page);
        pos(self.query, 0., 28., w, 33.);
        let mut visible = [None; COUNT];
        for (i, b) in self.buttons.iter().enumerate() {
            if i < capacity
                && let Some((index, (name, value))) = matches.get(page * capacity + i)
            {
                visible[i] = Some(*index);
                let selected = Some(value) == current.as_ref();
                let display = crate::prefs::label(name).replace(['\r', '\n', '\t'], " ");
                let (title, meta) = if f.label == "대상 파일" {
                    display
                        .rsplit_once('/')
                        .map_or((display.as_str(), "."), |(a, b)| (b, a))
                } else {
                    display
                        .split_once(" · ")
                        .unwrap_or((&display, crate::prefs::label(&f.label)))
                };
                let icon = if selected { "●" } else { "○" };
                let label = if f.label == "시작 템플릿" {
                    format!(
                        "{icon}    {title}\n{:02}  /  {}",
                        index + 1,
                        self.data.items.len()
                    )
                } else {
                    format!("{icon}    {title}\n{meta}")
                };
                set(*b, &label);
                pos(*b, 0., 70. + 56. * i as f32, w, 50.);
            } else {
                compose::hide(*b)
            }
        }
        self.rows.set(visible);
        let summary = if matches.is_empty() {
            crate::prefs::label("검색 결과 없음").into()
        } else {
            format!("{} / {}   ·   {}", page + 1, pages, matches.len())
        };
        set(self.count, &summary);
        pos(self.count, 2., h - 30., w - 72., 28.);
        for (i, b) in [self.prev, self.next].into_iter().enumerate() {
            if pages > 1 {
                pos(b, w - 66. + 34. * i as f32, h - 30., 30., 28.);
                // SAFETY: these are the sheet's own paging buttons.
                unsafe {
                    let _ = EnableWindow(b, if i == 0 { page > 0 } else { page + 1 < pages });
                }
            } else {
                compose::hide(b)
            }
        }
    }
}
