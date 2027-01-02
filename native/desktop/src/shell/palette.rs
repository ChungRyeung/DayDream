//! Shared desktop palette. Raw ANSI and QR colors bypass theme mapping.
use std::cell::Cell;
thread_local! {
 static LIGHT:Cell<bool>=const{Cell::new(false)};
}
pub(super) fn select(active: bool) {
    LIGHT.set(active)
}
pub(super) fn light() -> bool {
    LIGHT.get()
}
pub(crate) fn raw<T>(f: impl FnOnce() -> T) -> T {
    struct Restore(bool);
    impl Drop for Restore {
        fn drop(&mut self) {
            select(self.0)
        }
    }
    let _guard = Restore(LIGHT.replace(false));
    f()
}
pub(crate) fn color(n: u32) -> u32 {
    if !light() {
        return n;
    }
    match n {
        0x17181a | 0x1a1b1e | 0x1f2022 | 0x111215 => 0xffffff,
        0x151618 => 0xf3f4f5,
        0xa0a4ab => 0x5e5e66,
        0x1e1f22 | 0x1c1d20 | 0x232427 => 0xf8f8f9,
        0x26282b | 0x222327 => 0xeff0f3,
        0x34363b | 0x35373c => 0xe0e1e5,
        0x44464d | 0x585c65 => 0xbabec5,
        0xecedef | 0xe9eaed => 0x18181b,
        0xbcbfc5 | 0xa7abb4 => 0x45454c,
        0x85878d => 0x61636a,
        0xff8f87 | 0xffacab | 0xf1a6be => 0xb42318,
        0x80dcbc | 0xb9eeda => 0x106344,
        0xefbf78 | 0xefd1a6 => 0x925307,
        0x98bdf5 | 0x96b4ff => 0x285da5,
        0xc6a6fe => 0x734bb2,
        0xa5e4cf | 0x88cab5 | 0x7bd8bc => 0x14614b,
        0x112720 | 0x132621 => 0xffffff,
        _ => {
            // Tint blended headers without changing the port's hue.
            let channels = [n >> 16, (n >> 8) & 255, n & 255];
            let l = (channels[0] * 3 + channels[1] * 6 + channels[2]) / 10;
            let base = if l < 72 {
                274 - l as i32
            } else {
                222 - l as i32
            };
            channels.into_iter().fold(0, |v, c| {
                (v << 8) | (base + c as i32 - l as i32).clamp(0, 255) as u32
            })
        }
    }
}
