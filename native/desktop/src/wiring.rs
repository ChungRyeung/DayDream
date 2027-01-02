//! Screen-space geometry shared by native canvas painting and pointer hits.
type Point = (f32, f32);
/// Left, top, right, bottom.
pub(crate) type Bounds = [f32; 4];
fn crossed((x, y): Point, (u, v): Point, [l, t, r, b]: Bounds) -> bool {
    if x.max(u) <= l || x.min(u) >= r || y.max(v) <= t || y.min(v) >= b {
        return false;
    }
    if (x - u).abs() < 0.001 || (y - v).abs() < 0.001 {
        return true;
    }
    let f = |a: f32| y + (v - y) * (a - x) / (u - x);
    let a = f(l.max(x.min(u)));
    let z = f(r.min(x.max(u)));
    a.max(z) > t && a.min(z) < b
}
fn intersects(points: &[Point], area: Bounds) -> bool {
    points
        .windows(2)
        .any(|pair| crossed(pair[0], pair[1], area))
}
pub(crate) fn route(
    a: Point,
    z: Point,
    from: usize,
    to: usize,
    boxes: &[Bounds],
    lane: usize,
) -> Vec<Point> {
    let (x, y) = a;
    let (u, v) = z;
    let d = ((u - x).abs() * 0.48).clamp(28., 165.);
    let offset = if lane == 0 {
        0.
    } else {
        lane.div_ceil(2) as f32 * 11. * if lane % 2 == 1 { 1. } else { -1. }
    };
    let steps = if (y - v).abs() < 0.5 && u >= x + 56. && offset == 0. {
        1
    } else {
        ((x - u).hypot(y - v).sqrt() * 1.8).round().clamp(14., 64.) as usize
    };
    let direct = (0..=steps)
        .map(|i| {
            let t = i as f32 / steps as f32;
            let s = 1. - t;
            (
                s * s * s * x + 3. * s * s * t * (x + d) + 3. * s * t * t * (u - d) + t * t * t * u,
                y + (v - y) * t * t * (3. - 2. * t) + 4. * s * t * offset,
            )
        })
        .collect::<Vec<_>>();
    let reverse = x >= u;
    let mut top = y.min(v);
    let mut bottom = y.max(v);
    let mut blocked = reverse;
    for (i, &area) in boxes.iter().enumerate() {
        if i == from || i == to {
            if reverse {
                top = top.min(area[1]);
                bottom = bottom.max(area[3]);
            }
            continue;
        }
        if area[0] > x.max(u) + d || area[2] < x.min(u) - d {
            continue;
        }
        if intersects(&direct, area) {
            blocked = true;
            top = top.min(area[1]);
            bottom = bottom.max(area[3]);
        }
    }
    if !blocked {
        return direct;
    }
    let gap = 14. + offset.abs();
    let lead = if reverse {
        16. + offset.abs()
    } else {
        ((u - x) * 0.2).clamp(3., 20.)
    };
    let start = x + lead;
    let finish = u - lead;
    let mut up = top - gap;
    let mut down = bottom + gap;
    // A detour may itself cross an adjacent row. Move it towards the
    // nearest clear lane; the number of rows is bounded by the graph.
    for _ in 0..=boxes.len() {
        let was = (up, down);
        for &[l, t, r, b] in boxes {
            if l >= start.max(finish) || r <= start.min(finish) {
                continue;
            }
            if up >= t - 4. && up <= b + 4. {
                up = t - gap;
            }
            if down >= t - 4. && down <= b + 4. {
                down = b + gap;
            }
        }
        if was == (up, down) {
            break;
        }
    }
    let cost = |row: f32| {
        let collisions = boxes
            .iter()
            .filter(|&&area| {
                crossed((start, y), (start, row), area) || crossed((finish, row), (finish, v), area)
            })
            .count();
        collisions as f32 * 1e6 + (y - row).abs() + (v - row).abs()
    };
    let mid = if cost(up) + offset <= cost(down) {
        up
    } else {
        down
    };
    vec![a, (start, y), (start, mid), (finish, mid), (finish, v), z]
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn the_same_route_avoids_a_card_and_separates_shared_ports() {
        let boxes = [
            [0., 0., 100., 100.],
            [210., 0., 290., 90.],
            [400., 20., 500., 120.],
        ];
        let path = route((100., 50.), (400., 50.), 0, 2, &boxes, 0);
        assert!(!intersects(&path, boxes[1]));
        assert_ne!(path, route((100., 50.), (400., 50.), 0, 2, &boxes, 1));
        let back = route((500., 50.), (0., 50.), 2, 0, &boxes, 0);
        assert!(boxes.iter().all(|&rect| !intersects(&back, rect)));
    }
}
