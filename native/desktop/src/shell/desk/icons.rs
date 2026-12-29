//! Small line symbols in a 16×16 logical grid. No icon fonts or image files.
use super::*;
pub(super) fn draw(dc: HDC, id: usize, x: i32, cy: i32, scale: f32, ink: COLORREF) -> bool {
    let strokes: &[&[(i32, i32)]] = match id {
        0 => &[
            &[(1, 12), (1, 3), (6, 3), (8, 5), (14, 5), (14, 7)],
            &[(1, 13), (4, 7), (15, 7), (13, 13), (1, 13)],
        ],
        1 | 9 => &[&[(8, 2), (8, 14)], &[(2, 8), (14, 8)]],
        2 => &[
            &[(2, 2), (10, 2), (14, 6), (14, 14), (2, 14), (2, 2)],
            &[(10, 2), (10, 6), (14, 6)],
            &[(5, 10), (11, 10)],
        ],
        3 => &[&[(2, 3), (14, 3)], &[(2, 8), (14, 8)], &[(2, 13), (14, 13)]],
        4 => &[
            &[(2, 14), (2, 2), (11, 2), (14, 5), (14, 14), (2, 14)],
            &[(5, 2), (5, 6), (10, 6), (10, 2)],
            &[(5, 14), (5, 9), (11, 9), (11, 14)],
        ],
        5 | 12 | 16 => &[
            &[(1, 5), (8, 2), (15, 5), (8, 8), (1, 5)],
            &[(1, 8), (8, 11), (15, 8)],
            &[(1, 11), (8, 14), (15, 11)],
        ],
        6 => &[
            &[(1, 3), (15, 3), (15, 13), (1, 13), (1, 3)],
            &[(4, 6), (6, 8), (4, 10)],
            &[(8, 10), (12, 10)],
        ],
        10 => &[&[(3, 2), (14, 8), (3, 14), (3, 2)]],
        13 => &[
            &[(8, 2), (8, 5)],
            &[(2, 5), (14, 5), (14, 13), (2, 13), (2, 5)],
            &[(6, 8), (6, 10)],
            &[(10, 8), (10, 10)],
        ],
        14 => &[
            &[(4, 1), (12, 1), (12, 15), (4, 15), (4, 1)],
            &[(7, 12), (9, 12)],
        ],
        15 => &[
            &[(2, 2), (2, 14), (15, 14)],
            &[(6, 11), (6, 7)],
            &[(10, 11), (10, 3)],
            &[(14, 11), (14, 6)],
        ],
        _ => return false,
    };
    // SAFETY: the surrounding owner-draw callback owns the DC during this
    // call and restores its stock objects before returning to the system.
    unsafe {
        SelectObject(dc, GetStockObject(DC_PEN));
        SetDCPenColor(dc, ink);
        for points in strokes {
            for (index, &(a, b)) in points.iter().enumerate() {
                let u = x + (a as f32 * scale).round() as i32;
                let v = cy + ((b - 8) as f32 * scale).round() as i32;
                if index == 0 {
                    let _ = MoveToEx(dc, u, v, None);
                } else {
                    let _ = LineTo(dc, u, v);
                }
            }
        }
    }
    true
}
