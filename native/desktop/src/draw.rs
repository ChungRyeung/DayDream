//! Direct2D window target and DirectWrite labels owned by one UI thread.
//! The caller pairs begin/end within WM_PAINT and drops this object before
//! destroying the window. A failed end or resize means the target can be
//! discarded and rebuilt; no device-dependent resources escape this module.
#![allow(clippy::too_many_arguments)]

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::marker::PhantomData;
use std::rc::Rc;
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Direct2D::Common::{D2D_RECT_F, D2D_SIZE_U, D2D1_COLOR_F};
use windows::Win32::Graphics::Direct2D::{
    D2D1_DRAW_TEXT_OPTIONS_CLIP, D2D1_FACTORY_TYPE_SINGLE_THREADED,
    D2D1_HWND_RENDER_TARGET_PROPERTIES, D2D1_RENDER_TARGET_PROPERTIES, D2D1_ROUNDED_RECT,
    D2D1CreateFactory, ID2D1Factory, ID2D1HwndRenderTarget, ID2D1SolidColorBrush,
};
use windows::Win32::Graphics::DirectWrite::{
    DWRITE_FACTORY_TYPE_SHARED, DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL,
    DWRITE_FONT_WEIGHT_BOLD, DWRITE_FONT_WEIGHT_NORMAL, DWRITE_MEASURING_MODE_NATURAL,
    DWRITE_PARAGRAPH_ALIGNMENT_CENTER, DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_WORD_WRAPPING_NO_WRAP,
    DWriteCreateFactory, IDWriteFactory, IDWriteTextFormat,
};
use windows::core::{Error, Result, w};
use windows_numerics::Vector2;

fn rgb(color: u32) -> D2D1_COLOR_F {
    D2D1_COLOR_F {
        r: ((color >> 16) & 255) as f32 / 255.0,
        g: ((color >> 8) & 255) as f32 / 255.0,
        b: (color & 255) as f32 / 255.0,
        a: 1.0,
    }
}

fn pixels(width: u32, height: u32) -> D2D_SIZE_U {
    // Minimized windows can briefly have a zero-sized client rectangle.
    D2D_SIZE_U {
        width: width.max(1),
        height: height.max(1),
    }
}

fn bounds(x: f32, y: f32, width: f32, height: f32) -> D2D_RECT_F {
    D2D_RECT_F {
        left: x,
        top: y,
        right: x + width,
        bottom: y + height,
    }
}

type Style = (u32, bool, bool);

/// Width and height passed to the target are physical pixels. All drawing
/// parameters are DIPs and all colors are opaque 0xRRGGBB values.
pub(crate) struct Painter {
    // COM smart pointers release in field order, resources before factories.
    brush: ID2D1SolidColorBrush,
    target: ID2D1HwndRenderTarget,
    formats: RefCell<HashMap<Style, IDWriteTextFormat>>,
    write: IDWriteFactory,
    ink: Cell<u32>,
    utf16: RefCell<Vec<u16>>,
    error: Cell<Option<Error>>,
    _ui_thread: PhantomData<Rc<()>>,
}

impl Painter {
    /// Attach a target to the calling thread's live client window.
    pub(crate) fn new(hwnd: HWND, width: u32, height: u32, dpi: u32) -> Result<Self> {
        let dpi = if dpi == 0 { 96.0 } else { dpi as f32 };
        let props = D2D1_RENDER_TARGET_PROPERTIES {
            dpiX: dpi,
            dpiY: dpi,
            ..Default::default()
        };
        let window = D2D1_HWND_RENDER_TARGET_PROPERTIES {
            hwnd,
            pixelSize: pixels(width, height),
            ..Default::default()
        };
        // SAFETY: the HWND is borrowed from the owning window. The property
        // pointers and color are live throughout the synchronous factory calls.
        // The target retains the resources it needs after the factory drops.
        let (target, brush, write) = unsafe {
            let factory: ID2D1Factory = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)?;
            let target = factory.CreateHwndRenderTarget(&props, &window)?;
            let brush = target.CreateSolidColorBrush(&rgb(0), None)?;
            let write: IDWriteFactory = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED)?;
            (target, brush, write)
        };
        Ok(Self {
            brush,
            target,
            write,
            formats: RefCell::new(HashMap::new()),
            ink: Cell::new(u32::MAX),
            utf16: RefCell::new(Vec::with_capacity(128)),
            error: Cell::new(None),
            _ui_thread: PhantomData,
        })
    }

    /// Call between frames on client size or monitor DPI changes.
    pub(crate) fn resize(&mut self, width: u32, height: u32, dpi: u32) -> Result<()> {
        let dpi = if dpi == 0 { 96.0 } else { dpi as f32 };
        // SAFETY: the size is borrowed for Resize only. Formats use DIPs,
        // so changing target DPI does not invalidate the format cache.
        unsafe {
            self.target.Resize(&pixels(width, height))?;
            self.target.SetDpi(dpi, dpi);
        }
        Ok(())
    }

    pub(crate) fn begin(&self, bg: u32) {
        // SAFETY: the target belongs to this thread. Clear copies the color.
        unsafe {
            self.target.BeginDraw();
            self.target.Clear(Some(&rgb(crate::shell::color(bg))));
        }
    }

    /// Always finish the frame, including when creating a text format failed.
    pub(crate) fn end(&self) -> Result<()> {
        let error = self.error.take();
        // SAFETY: this closes the frame begun by begin(). No output tags.
        unsafe { self.target.EndDraw(None, None)? };
        error.map_or(Ok(()), Err)
    }

    fn brush(&self, color: u32) -> &ID2D1SolidColorBrush {
        // ANSI and logo swatches bypass the light palette. Cache the rendered
        // value so toggling raw colors cannot reuse a theme-mapped brush.
        let color = crate::shell::color(color);
        if self.ink.replace(color) != color {
            // SAFETY: a single target-local brush is reused only on this thread.
            unsafe { self.brush.SetColor(&rgb(color)) };
        }
        &self.brush
    }

    pub(crate) fn clipped(&self, r: crate::model::Area, draw: impl FnOnce()) {
        if r.w <= 0. || r.h <= 0. {
            return;
        }
        // SAFETY: a bounded clip on this UI thread within the existing draw pass.
        unsafe {
            self.target.PushAxisAlignedClip(
                &bounds(r.x, r.y, r.w, r.h),
                windows::Win32::Graphics::Direct2D::D2D1_ANTIALIAS_MODE_ALIASED,
            );
            draw();
            self.target.PopAxisAlignedClip();
        }
    }
    pub(crate) fn backdrop(&self, w: f32, h: f32) {
        // SAFETY: the brush belongs to the target and is used only on this UI thread.
        crate::shell::palette::raw(|| unsafe {
            let brush = self.brush(0x08090b);
            brush.SetOpacity(0.62);
            self.target.FillRectangle(&bounds(0., 0., w, h), brush);
            brush.SetOpacity(1.);
        });
    }
    pub(crate) fn rect(&self, x: f32, y: f32, w: f32, h: f32, color: u32) {
        if w > 0.0 && h > 0.0 {
            // SAFETY: bounds live through the call and the brush is target-local.
            unsafe {
                self.target
                    .FillRectangle(&bounds(x, y, w, h), self.brush(color))
            };
        }
    }

    pub(crate) fn rounded(&self, x: f32, y: f32, w: f32, h: f32, r: f32, color: u32) {
        if w <= 0.0 || h <= 0.0 {
            return;
        }
        let r = r.max(0.0).min(w.min(h) * 0.5);
        let shape = D2D1_ROUNDED_RECT {
            rect: bounds(x, y, w, h),
            radiusX: r,
            radiusY: r,
        };
        // SAFETY: the stack geometry and brush remain live through the call.
        unsafe { self.target.FillRoundedRectangle(&shape, self.brush(color)) };
    }

    pub(crate) fn line(&self, x1: f32, y1: f32, x2: f32, y2: f32, thick: f32, color: u32) {
        let a = Vector2 { X: x1, Y: y1 };
        let b = Vector2 { X: x2, Y: y2 };
        // SAFETY: both endpoints are passed by value, brush owned by this target.
        unsafe { self.target.DrawLine(a, b, self.brush(color), thick, None) };
    }

    fn format(&self, size: f32, bold: bool, mono: bool) -> Result<IDWriteTextFormat> {
        let family = if mono { w!("Consolas") } else { w!("Segoe UI") };
        let weight = if bold {
            DWRITE_FONT_WEIGHT_BOLD
        } else {
            DWRITE_FONT_WEIGHT_NORMAL
        };
        // SAFETY: font and locale are static NUL-terminated literals. Use
        // the system font collection and Korean locale for fallback glyphs.
        unsafe {
            let format = self.write.CreateTextFormat(
                family,
                None,
                weight,
                DWRITE_FONT_STYLE_NORMAL,
                DWRITE_FONT_STRETCH_NORMAL,
                size,
                w!("ko-KR"),
            )?;
            format.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_LEADING)?;
            format.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER)?;
            format.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP)?;
            Ok(format)
        }
    }

    /// Draw a single clipped line with reusable UTF-16 storage. Hard line
    /// breaks are flattened so a label cannot paint a second terminal row.
    pub(crate) fn text(
        &self,
        text: &str,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        size: f32,
        bold: bool,
        mono: bool,
        color: u32,
    ) {
        if text.is_empty() || w <= 0.0 || h <= 0.0 || !size.is_finite() || size <= 0.0 {
            return;
        }
        let text = if mono {
            text
        } else {
            crate::prefs::label(text)
        };
        let key = (size.to_bits(), bold, mono);
        let mut formats = self.formats.borrow_mut();
        if formats.len() >= 128 && !formats.contains_key(&key) {
            formats.clear();
        }
        let format = match formats.entry(key) {
            std::collections::hash_map::Entry::Occupied(v) => v.into_mut(),
            std::collections::hash_map::Entry::Vacant(v) => match self.format(size, bold, mono) {
                Ok(f) => v.insert(f),
                Err(err) => {
                    self.error.set(Some(err));
                    return;
                }
            },
        };
        let mut buf = self.utf16.borrow_mut();
        buf.clear();
        buf.extend(text.encode_utf16().map(|u| match u {
            0x0a..=0x0d | 0x85 | 0x2028 | 0x2029 => 0x20,
            _ => u,
        }));
        // SAFETY: DrawText takes the explicit code-unit count and consumes
        // the borrowed UTF-16 buffer and layout bounds synchronously.
        unsafe {
            self.target.DrawText(
                &buf,
                &*format,
                &bounds(x, y, w, h),
                self.brush(color),
                D2D1_DRAW_TEXT_OPTIONS_CLIP,
                DWRITE_MEASURING_MODE_NATURAL,
            );
        }
        if buf.capacity() > 8192 {
            *buf = Vec::new();
        }
    }
}
