//! PC observation view. Scene and hit tests share the same fitted node rectangles.
#![forbid(unsafe_code)]
use super::{Area, Focus, Grid, Painter, Preview};
use crate::live::{Live, short};
use dd_observer::State;
use windows::core::Result;

fn state_label(raw: &str, english: bool) -> &str {
    if english {
        return raw;
    }
    match raw {
        "ready" => "실행 가능",
        "skipped" => "건너뜀",
        "queued" | "pending" | "waiting" => "대기 중",
        "done" | "completed" | "succeeded" => "완료",
        "question" => "답변 대기",
        "running" | "executing" | "active" => "실행 중",
        "approved" => "승인 완료",
        "failed" => "실패",
        "review" => "검토 중",
        "cancelled" | "canceled" => "취소됨",
        "blocked" => "차단됨",
        "held" => "보류",
        "rejected" => "반려",
        "waiting_approval" => "승인 대기",
        "waiting_selection" => "선택 대기",
        other => other,
    }
}
fn provider(raw: &str) -> &str {
    match raw {
        "claude" => "Claude Code",
        "codex" => "Codex",
        "ollama" => "Ollama",
        "lmstudio" => "LM Studio",
        "gemini" => "Gemini CLI",
        other => other,
    }
}
fn port(s: &str, english: bool) -> String {
    if english {
        return s.into();
    }
    s.split(' ')
        .map(crate::shell::port_label)
        .collect::<Vec<_>>()
        .join(" ")
}
fn status(s: &str) -> u32 {
    match s {
        "ready" => 0xa5e4cf,
        "skipped" => 0x85878d,
        "running" | "executing" | "active" | "working" => 0x57d9ca,
        "failed" | "rejected" | "blocked" | "error" => 0xff928b,
        "completed" | "approved" | "succeeded" | "done" => 0x93d49a,
        v if v.starts_with("waiting") => 0xffc378,
        _ => 0xa5b6ce,
    }
}
pub(super) fn paint(p: &Painter, m: &Preview, l: &Live) -> Result<()> {
    let (bg, surface, ink, muted, edge, accent, terminal) = if m.contrast {
        (0, 0, 0xffffff, 0xffffff, 0xffffff, 0xffff00, 0)
    } else {
        (
            0x17181a, 0x1e1f22, 0xecedef, 0xbcbfc5, 0x393b40, 0xa5e4cf, 0x101316,
        )
    };
    let tr = |a: &'static str, b: &'static str| m.tr(a, b);
    let text = |r: Area, s: &str, size: f32, bold: bool, c: u32| {
        p.text(s, r.x, r.y, r.w, r.h, size, bold, false, c)
    };
    let card = |r: Area, border: u32, fill: u32| {
        p.rounded(r.x, r.y, r.w, r.h, 7., border);
        let b = r.inset(1.3);
        p.rounded(b.x, b.y, b.w, b.h, 6., fill);
    };
    p.begin(surface);
    p.rect(0., 0., m.width, m.height, bg);
    if m.width < 100. {
        return p.end();
    }
    let graph = l.mirror.graph();
    let mid = m.boundary();
    p.rect(0., 0., m.width, 56., surface);
    p.rounded(15., 11., 31., 31., 8., 0x26282b);
    p.rounded(22., 17., 18., 19., 9., ink);
    p.rect(22., 17., 9., 19., ink);
    text(Area::new(23., 14., 19., 24.), "✦", 14., true, bg);
    text(Area::new(55., 0., 90., 53.), "DayDream", 15., true, ink);
    text(
        Area::new(169., 0., m.width - 530., 56.),
        &format!(
            "{}{}{}",
            if graph.saved {
                tr("저장본 · 읽기 전용", "Saved · Read only")
            } else if l.control {
                tr("작업실", "Workbench")
            } else {
                tr("참여 CLI · 읽기 전용", "PC · Read only")
            },
            if graph.title.is_empty() { "" } else { "  /  " },
            graph.title
        ),
        13.,
        true,
        accent,
    );
    let labels = [
        (tr("정렬 보기", "Grid"), l.compact),
        (
            if graph.saved {
                tr("인접 노드", "Neighbors")
            } else {
                tr("선택 확대", "Solo")
            },
            l.single,
        ),
        (tr("대비", "B/W"), m.contrast),
        (tr("EN", "한"), false),
    ];
    for ((_, b), (s, active)) in m.live_buttons().into_iter().zip(labels) {
        card(
            b,
            if active { accent } else { edge },
            if active { accent } else { bg },
        );
        text(
            Area::new(b.x + 11., b.y, b.w - 12., b.h),
            s,
            13.,
            true,
            if active { 0x111722 } else { ink },
        );
    }
    let Some(node) = graph.nodes.get(m.selected) else {
        if l.control {
            let w = m.width - 80.;
            text(
                Area::new(40., 109., w, 27.),
                "DAYDREAM    /    WINDOWS",
                13.,
                true,
                accent,
            );
            text(
                Area::new(40., 142., w, 53.),
                tr("워크플로우 작업실", "Workflow workbench"),
                30.,
                true,
                ink,
            );
            text(
                Area::new(40., 195., w, 32.),
                tr(
                    "오른쪽에서 새 작업을 시작하거나 실행을 선택하세요.",
                    "Start a new task or open a run from the panel.",
                ),
                15.,
                false,
                muted,
            );
            for (i, (title, hint)) in [
                (
                    tr("작업 설정", "Set up"),
                    tr(
                        "폴더 · 허용 파일 · 역할 · 전송 범위",
                        "Folder, files, roles and recipients",
                    ),
                ),
                (
                    tr("참여 CLI", "Live terminals"),
                    tr(
                        "노드 선택 · 직접 입력 · 질문 응답",
                        "Select nodes, type into a CLI and answer questions",
                    ),
                ),
                (
                    tr("변경 검토", "Review"),
                    tr(
                        "검사 · 차이 확인 · 승인과 적용 · Undo",
                        "Checks, diff, approval, apply and Undo",
                    ),
                ),
            ]
            .iter()
            .enumerate()
            {
                let y = 255. + i as f32 * 78.;
                card(Area::new(40., y, w, 67.), edge, surface);
                text(
                    Area::new(58., y, 43., 67.),
                    &format!("0{}", i + 1),
                    16.,
                    true,
                    accent,
                );
                text(Area::new(108., y + 7., w - 85., 24.), title, 15., true, ink);
                text(
                    Area::new(108., y + 31., w - 85., 24.),
                    hint,
                    13.,
                    false,
                    muted,
                );
            }
            text(
                Area::new(40., m.height - 50., w, 35.),
                tr(
                    "F10  설정·검토 영역 확대 또는 복원",
                    "F10  Expand or restore the inspector",
                ),
                13.,
                false,
                accent,
            );
            return p.end();
        }
        text(
            Area::new(28., 82., m.width - 56., 44.),
            tr("현재 실행을 불러오는 중…", "Waiting for workflow…"),
            16.,
            true,
            ink,
        );
        return p.end();
    };
    let g = m.live_graph();
    let panes = m.live_panes();
    let highlight = |i| if i == m.selected { accent } else { edge };
    let linked = l.slot_for(m.selected);
    text(
        Area::new(16., 58., g.w, 37.),
        &format!(
            "{}   {}  ·  #{}",
            tr("워크플로우", "Workflow"),
            graph.nodes.len(),
            short(&graph.run)
        ),
        15.,
        true,
        if m.focus == Focus::Canvas {
            accent
        } else {
            ink
        },
    );
    let rb = m.roster_button();
    card(rb, if l.roster { accent } else { edge }, surface);
    text(
        Area::new(rb.x + 9., rb.y, rb.w - 12., rb.h),
        if graph.saved {
            tr("F8  노드 목록", "F8  Nodes")
        } else if l.roster {
            tr("F9  CLI 보기", "F9  Sessions")
        } else {
            tr("F9  스웜 요약", "F9  Swarm")
        },
        12.,
        true,
        accent,
    );
    let heading = if graph.saved {
        tr("저장된 구성", "Saved graph").to_owned()
    } else {
        format!(
            "{}   {}   /   {}   ·   {}",
            tr("참여 CLI", "Sessions"),
            l.mirror.slots().count(),
            node.name,
            linked.map_or_else(
                || tr("대기", "Standby").to_owned(),
                |s| format!("{}  {}", tr("패널", "Pane"), s + 1)
            )
        )
    };
    text(
        Area::new(mid + 11., 58., m.width - mid - 147., 37.),
        &heading,
        15.,
        true,
        if m.focus == Focus::Terminals {
            accent
        } else {
            ink
        },
    );
    p.rect(mid - 1., 65., 2., m.height - 123., edge);
    p.rounded(mid - 2., m.height * 0.5 - 19., 4., 38., 2., muted);
    let swarm = m.swarm();
    if !swarm.is_empty() {
        card(Area::new(g.x, 97., g.w, 92.), edge, surface);
        text(
            Area::new(22., 105., 42., 28.),
            tr("스웜", "Team"),
            12.,
            true,
            ink,
        );
        let total = l.tree.agents;
        let visible = swarm
            .iter()
            .map(|(i, _)| i)
            .collect::<std::collections::BTreeSet<_>>()
            .len();
        text(
            Area::new(25., 136., 40., 30.),
            &if visible < total {
                format!("+{}", total - visible)
            } else {
                total.to_string()
            },
            13.,
            true,
            accent,
        );
        for &(i, a) in &swarm {
            if a.y > 140.
                && let Some((_, b)) = swarm
                    .iter()
                    .find(|(j, b)| b.y < 140. && Some(*j) == l.tree.parent[i])
            {
                let c = if i == m.selected { accent } else { muted };
                p.line(b.x + 16., 135., b.x + 16., 143., 1., c);
                p.line(b.x + 16., 143., a.x + 16., 143., 1., c);
                p.line(a.x + 16., 143., a.x + 16., 151., 1., c);
            }
        }
        for (i, a) in swarm {
            let n = &graph.nodes[i];
            let (badge, hue) = match n.provider.as_str() {
                "codex" => ("Co", 0xe2e3e5),
                "claude" => ("Cl", 0xe19b78),
                "gemini" => ("Ge", 0x98bdf5),
                "ollama" => ("Ol", 0x9fdcef),
                "lmstudio" => ("LM", 0xd3acf6),
                "agy" => ("Ag", 0xa5c3fa),
                _ => ("AI", 0xbfc7db),
            };
            let border = if i == m.selected {
                accent
            } else {
                status(&n.state)
            };
            if i == m.selected {
                card(a.inset(-3.), ink, edge)
            }
            card(a, border, if m.contrast { bg } else { hue });
            text(
                Area::new(a.x + 7., a.y, 25., a.h),
                badge,
                13.,
                true,
                if m.contrast { ink } else { 0x13161a },
            );
            p.rounded(a.x + 21., a.y + 20., 13., 13., 7., surface);
            p.rounded(a.x + 24., a.y + 23., 7., 7., 4., status(&n.state));
        }
    }
    card(g, edge, bg);
    for x in 0..(g.w / 16.) as usize {
        for y in 0..(g.h / 16.) as usize {
            p.rect(
                g.x + 9. + 16. * x as f32,
                g.y + 9. + 16. * y as f32,
                1.5,
                1.5,
                edge,
            )
        }
    }
    let areas = l.nodes(g.inset(10.));
    p.clipped(g.inset(1.), || {
        let connect = |a: usize, b: usize, parent: bool, label: &str| {
            let x = areas[a];
            let y = areas[b];
            if (x.x + x.w).max(y.x + y.w) < g.x
                || x.x.min(y.x) > g.x + g.w
                || (x.y + x.h).max(y.y + y.h) < g.y
                || x.y.min(y.y) > g.y + g.h
            {
                return;
            }
            let (sx, sy) = (x.x + x.w / 2., x.y + x.h / 2.);
            let (tx, ty) = (y.x + y.w / 2., y.y + y.h / 2.);
            let active = a == m.selected || b == m.selected;
            let c = if !m.contrast
                && (label.starts_with("workspace") || label.starts_with("settings"))
            {
                0x98bdf5
            } else if !m.contrast
                && (label.contains("when") || label.starts_with("yes") || label.starts_with("no"))
            {
                0xc6a6fe
            } else if active {
                accent
            } else if parent && !m.contrast {
                0xc6a6fe
            } else {
                edge
            };
            let sign = if tx >= sx { 1. } else { -1. };
            let vertical = (ty - sy).abs() >= 0.52 * (x.h + y.h)
                && (graph.nodes[a].x < graph.nodes[b].x && ty > sy || (tx - sx).abs() < x.w);
            let dir = (ty - sy).signum();
            let start = if vertical {
                (sx, sy + x.h * 0.5 * dir)
            } else {
                (sx + x.w * 0.5 * sign, sy)
            };
            let end = if vertical {
                (tx, ty - y.h * 0.5 * dir)
            } else {
                (tx - y.w * 0.5 * sign, ty)
            };
            let c = if c == edge && !m.contrast {
                0x718d86
            } else {
                c
            };
            let thick = if active { 2.1 } else { 1.3 };
            if vertical {
                let mut prev = start;
                for j in 1..=32 {
                    let t = j as f32 / 32.;
                    let next = (
                        sx + (tx - sx) * t * t * (3. - 2. * t),
                        start.1 + (end.1 - start.1) * t,
                    );
                    if !parent || j % 3 != 0 {
                        p.line(prev.0, prev.1, next.0, next.1, thick, c)
                    }
                    prev = next;
                }
            } else {
                crate::shell::wire(
                    p,
                    start,
                    end,
                    c,
                    parent || label.starts_with("workspace") || label.starts_with("settings"),
                    thick,
                )
            }
            for (cx, cy) in [start, end] {
                p.rounded(cx - 4., cy - 4., 8., 8., 4., c)
            }
        };
        for e in &graph.edges {
            connect(e.from, e.to, false, &e.label)
        }
        for &(parent, child) in &l.tree.indirect {
            connect(parent, child, true, "")
        }
        for (i, n) in graph.nodes.iter().enumerate() {
            let a = areas[i];
            if a.x + a.w < g.x || a.x > g.x + g.w || a.y + a.h < g.y || a.y > g.y + g.h {
                continue;
            }
            let active = i == m.selected;
            let c = if m.contrast { ink } else { status(&n.state) };
            card(
                a,
                highlight(i),
                if active && !m.contrast {
                    0x24332f
                } else {
                    surface
                },
            );
            if a.w >= 109. && a.h >= 60. {
                let shade = if m.contrast {
                    bg
                } else if active {
                    0x263a35
                } else {
                    match n.name.as_str() {
                        "계획" | "요청" => 0x262b32,
                        "리뷰" => 0x30272d,
                        "테스트" => 0x2b2936,
                        "작업 폴더" | "사람 승인" => 0x302c28,
                        _ => 0x232d2b,
                    }
                };
                let heading = if a.h >= 86. { 46. } else { a.h * 0.48 };
                p.rounded(a.x + 1., a.y + 1., a.w - 2., heading, 6., shade);
                p.rect(a.x + 1., a.y + heading - 7., a.w - 2., 8., shade);
                p.rounded(a.x + 9., a.y + heading / 2. - 3., 6., 6., 3., c);
                text(
                    Area::new(a.x + 20., a.y, a.w - 26., heading),
                    &n.name,
                    13.,
                    true,
                    ink,
                );
                let role = if n.provider.is_empty() {
                    state_label(&n.state, m.english)
                } else {
                    provider(&n.provider)
                };
                text(
                    Area::new(a.x + 10., a.y + heading, a.w - 16., 24.),
                    role,
                    11.6,
                    true,
                    if n.provider.is_empty() { c } else { muted },
                );
                if a.h >= 91. && !n.provider.is_empty() {
                    let label = format!("{}   {}", state_label(&n.state, m.english), n.model);
                    text(
                        Area::new(a.x + 10., a.y + heading + 19., a.w - 16., 21.),
                        &label,
                        11.,
                        false,
                        c,
                    )
                }
                if a.h > 113. {
                    for (j, e) in graph.edges.iter().filter(|e| e.to == i).enumerate() {
                        let y = a.y
                            + heading
                            + if n.provider.is_empty() { 23. } else { 42. }
                            + j as f32 * 19.;
                        if y + 19. >= a.y + a.h {
                            break;
                        }
                        let label = if e.label.is_empty() {
                            graph.nodes[e.from].name.clone()
                        } else {
                            port(&e.label, m.english)
                        };
                        p.rounded(a.x - 3., y + 6., 7., 7., 3.5, accent);
                        text(
                            Area::new(a.x + 10., y, a.w - 14., 19.),
                            &label,
                            11.2,
                            false,
                            muted,
                        )
                    }
                }
                continue;
            }
            let title = if a.w < 73. {
                format!("{}", i + 1)
            } else {
                format!("{}  {}", i + 1, n.name)
            };
            let h = if a.h >= 42. { a.h / 2. } else { a.h };
            let offset = if a.w >= 73. { 16. } else { 3. };
            if a.w >= 73. {
                p.rounded(a.x + 5., a.y + h / 2. - 3., 6., 6., 3., c);
            }
            text(
                Area::new(a.x + offset, a.y, a.w - offset - 2., h),
                &title,
                if a.w < 88. { 11. } else { 13. },
                true,
                if active { accent } else { ink },
            );
            if a.h >= 42. {
                let session = l
                    .slot_for(i)
                    .map(|s| format!("CLI {} · ", s + 1))
                    .unwrap_or_default();
                text(
                    Area::new(a.x + 8., a.y + h - 1., a.w - 13., h),
                    &format!(
                        "{session}{}{}",
                        state_label(&n.state, m.english),
                        if n.provider.is_empty() {
                            String::new()
                        } else {
                            format!(" · {}", provider(&n.provider))
                        }
                    ),
                    11.,
                    false,
                    c,
                )
            }
        }
    });
    if g.w > 248. {
        let width = if l.zoom > 1. { 179. } else { 98. };
        let bar = Area::new(g.x + g.w - width - 6., g.y + g.h - 30., width, 25.);
        card(bar, edge, surface);
        let hint = if l.zoom > 1. {
            tr("더블 클릭 맞춤", "Double click to fit")
        } else {
            tr("휠 확대", "Zoom")
        };
        text(
            Area::new(bar.x + 8., bar.y, bar.w - 10., bar.h),
            &format!("{:.0}%    {hint}", 100. * l.zoom.max(1.)),
            11.,
            true,
            muted,
        );
    }
    text(
        Area::new(16., g.y + g.h + 2., g.w, 21.),
        &format!(
            "{}  ·  {}  {}  {}",
            node.name,
            state_label(&node.state, m.english),
            provider(&node.provider),
            node.model
        ),
        12.,
        true,
        ink,
    );
    let path = graph
        .edges
        .iter()
        .filter(|e| e.from == m.selected || e.to == m.selected)
        .map(|e| {
            format!(
                "{} → {} {}",
                graph.nodes[e.from].name,
                graph.nodes[e.to].name,
                port(&e.label, m.english)
            )
        })
        .collect::<Vec<_>>()
        .join("   ");
    let parent = if node.parent.is_empty() {
        String::new()
    } else {
        format!("↑ {}  ·  ", node.parent)
    };
    text(
        Area::new(16., g.y + g.h + 22., g.w, 20.),
        &format!("{parent}{path}"),
        12.,
        false,
        muted,
    );
    let roles = m.role_cards();
    if !roles.is_empty() {
        for (i, rect) in roles {
            let n = &graph.nodes[i];
            let selected = i == m.selected;
            let active = matches!(n.state.as_str(), "ready" | "running" | "question");
            let color = if m.contrast {
                ink
            } else if active {
                accent
            } else {
                status(&n.state)
            };
            card(rect, highlight(i), terminal);
            let bg = if selected && !m.contrast {
                0x24332f
            } else {
                surface
            };
            p.rounded(rect.x + 1., rect.y + 1., rect.w - 2., 33., 7., bg);
            p.rect(rect.x + 1., rect.y + 25., rect.w - 2., 9., bg);
            text(
                Area::new(rect.x + 11., rect.y, rect.w - 25., 34.),
                &format!(
                    "{}{}    {}",
                    if l.pinned(i) { "◆  " } else { "" },
                    n.name,
                    provider(&n.provider)
                ),
                13.,
                true,
                if selected { accent } else { ink },
            );
            text(
                Area::new(rect.x + 11., rect.y + 38., rect.w - 20., 23.),
                &format!("●  {}    {}", state_label(&n.state, m.english), n.model),
                (12. * l.role_scale(i, m.zoom)).clamp(10., 16.),
                false,
                color,
            );
            if rect.h > 135. {
                let hint = match n.state.as_str() {
                    "ready" if n.provider == "manual" => {
                        tr("결과를 직접 입력하세요.", "Submit your result manually.")
                    }
                    "ready" if matches!(n.provider.as_str(), "ollama" | "lmstudio") => tr(
                        "선택 후 작업 내용에서 모델을 실행하세요.",
                        "Select this role to run the local model.",
                    ),
                    "ready" if n.provider.ends_with("-api") => tr(
                        "전송 전에 API 요청을 검토하세요.",
                        "Review the API request before sending.",
                    ),
                    "ready" => tr(
                        "노드를 선택하고 참여 CLI를 여세요.",
                        "Select a node to open its terminal.",
                    ),
                    "question" => tr(
                        "사용자의 답변을 기다리고 있습니다.",
                        "Waiting for an answer.",
                    ),
                    "done" => tr("작업이 완료됐습니다.", "Task completed."),
                    "skipped" => tr("선택하지 않은 경로입니다.", "Inactive branch."),
                    "queued" | "pending" => tr(
                        "선행 작업을 기다리고 있습니다.",
                        "Waiting for dependencies.",
                    ),
                    _ => tr(
                        "선택하면 실행 내역을 확인할 수 있습니다.",
                        "Select to inspect this role.",
                    ),
                };
                text(
                    Area::new(rect.x + 11., rect.y + 65., rect.w - 18., 46.),
                    hint,
                    12.,
                    false,
                    muted,
                )
            }
            if rect.h >= 207. {
                let mut y = rect.y + 121.;
                let mut header = true;
                for edge in graph.edges.iter().filter(|e| e.to == i) {
                    if y + 45. > rect.y + rect.h - 36. {
                        break;
                    }
                    if header {
                        text(
                            Area::new(rect.x + 12., y, rect.w - 23., 21.),
                            tr("연결된 입력", "Incoming"),
                            11.,
                            true,
                            muted,
                        );
                        y += 22.;
                        header = false;
                    }
                    let prev = &graph.nodes[edge.from];
                    let label = format!(
                        "{}   ·   {}   {}",
                        prev.name,
                        state_label(&prev.state, m.english),
                        port(&edge.label, m.english)
                    );
                    text(
                        Area::new(rect.x + 12., y, rect.w - 23., 21.),
                        &label,
                        12.,
                        false,
                        if m.contrast { ink } else { status(&prev.state) },
                    );
                    y += 22.;
                }
            }
            let bottom = rect.y + rect.h - 34.;
            p.rect(rect.x + 1., bottom, rect.w - 2., 31., surface);
            let count = graph.edges.iter().filter(|e| e.to == i).count();
            text(
                Area::new(rect.x + 11., bottom, rect.w - 86., 31.),
                &format!("{}  ·  {}", tr("입력", "Inputs"), count),
                12.,
                false,
                muted,
            );
            let button = Area::new(rect.x + rect.w - 79., bottom + 4., 71., 23.);
            card(button, if selected { accent } else { edge }, bg);
            text(
                Area::new(button.x + 8., button.y, 63., 23.),
                if selected {
                    tr("선택됨", "Selected")
                } else {
                    tr("역할 보기", "Inspect")
                },
                12.,
                true,
                color,
            )
        }
    } else if panes.is_empty() {
        let r = Area::new(mid + 10., 97., m.width - mid - 24., m.height - 159.);
        card(r, edge, terminal);
        text(
            Area::new(r.x + 19., r.y + 16., r.w - 35., 31.),
            if graph.saved {
                tr("저장된 워크플로우", "Saved workflow")
            } else if l.roster {
                tr("스웜 · 역할과 하위 작업", "Swarm · Roles and delegates")
            } else {
                tr(
                    "현재 선택에 연결된 참여 CLI가 없습니다",
                    "No linked terminal in this view",
                )
            },
            15.,
            true,
            ink,
        );
        text(
            Area::new(r.x + 19., r.y + 37., r.w - 35., 25.),
            if graph.saved {
                tr(
                    "PC 캔버스와 선택 동기화 · 실행되지 않음",
                    "Linked to canvas · No execution",
                )
            } else if l.roster {
                tr(
                    "연결된 역할을 선택하면 CLI로 이동합니다.",
                    "Select a linked role to open its pane.",
                )
            } else if l.control {
                tr(
                    "역할을 선택한 다음 작업 내용을 여세요",
                    "Choose a role and open CLI on the right",
                )
            } else {
                tr(
                    "PC Studio에서 연결하면 이곳에 표시됩니다.",
                    "Connect a role in PC Studio to see it here.",
                )
            },
            13.,
            false,
            muted,
        );
        let members = m.members();
        if members.is_empty() && l.roster {
            text(
                Area::new(r.x + 18., r.y + 92., r.w - 36., 30.),
                tr(
                    "현재 필터에 맞는 역할이 없습니다.",
                    "No roles match this filter.",
                ),
                13.,
                false,
                muted,
            );
        }
        for (id, b) in members {
            let n = &graph.nodes[id];
            let parent = l.tree.parent[id]
                .map_or(String::new(), |j| format!("{}  →  ", graph.nodes[j].name));
            let can_fold = l.roster && l.tree.descendants[id] > 0;
            let pad = if can_fold { 30. } else { 11. };
            let closed = can_fold && l.tree.hidden.contains(&id);
            let link = l
                .slot_for(id)
                .map_or(String::new(), |slot| format!("CLI {}   ", slot + 1));
            let c = if m.contrast { ink } else { status(&n.state) };
            card(b, highlight(id), surface);
            if can_fold {
                let a = Preview::fold_area(b);
                text(
                    Area::new(a.x + 9., a.y, a.w - 8., a.h),
                    if closed { "▸" } else { "▾" },
                    15.,
                    true,
                    accent,
                );
            }
            if l.tree.depth[id] > 0 {
                p.line(b.x - 9., b.y - 5., b.x - 9., b.y + 23., 1.3, muted);
                p.line(b.x - 9., b.y + 23., b.x, b.y + 23., 1.3, muted);
            }
            let count = if closed {
                format!("  +{} ", l.tree.descendants[id])
            } else {
                String::new()
            };
            text(
                Area::new(b.x + pad, b.y + 2., b.w - pad - 7., 22.),
                &format!("{}  {count}{parent}{}", id + 1, n.name),
                13.,
                true,
                if id == m.selected { accent } else { ink },
            );
            text(
                Area::new(b.x + pad, b.y + 23., b.w - pad - 7., 21.),
                &format!(
                    "{link}{}  ·  {}  {}",
                    state_label(&n.state, m.english),
                    provider(&n.provider),
                    n.model
                ),
                12.,
                false,
                c,
            );
        }
    }
    for (s, a) in panes {
        let Some(pane) = l.mirror.pane(s) else {
            continue;
        };
        let Some(index) = l.mirror.node(s) else {
            continue;
        };
        let role = &graph.nodes[index];
        let selected = index == m.selected;
        let state = if pane.truncated() {
            tr("출력 누락", "Gap")
        } else if pane.replaying() {
            tr("복원 중", "Replay")
        } else if l.vertical[s] > 0 || pane.terminal().screen().scrollback() != 0 {
            tr("이력", "History")
        } else {
            match pane.state() {
                State::Running => tr("실행", "Live"),
                State::Exited => tr("종료", "Exited"),
                State::Failed => tr("실패", "Failed"),
                State::Starting => tr("시작", "Starting"),
            }
        };
        let c = if m.contrast {
            ink
        } else if pane.truncated() {
            0xff967b
        } else if selected {
            accent
        } else {
            muted
        };
        card(a, highlight(index), terminal);
        let h = crate::live::pane_heading(a);
        let badge = if a.w >= 150. { 62. } else { 0. };
        let caption = format!(
            "{}{}  {} · {}  #{}  /  {}",
            if l.pinned(index) { "◆  " } else { "" },
            s + 1,
            role.name,
            provider(&role.provider),
            short(&role.attempt),
            short(&pane.target().call.0)
        );
        text(
            Area::new(a.x + 8., a.y, a.w - 13. - badge, h),
            &caption,
            12.5,
            true,
            if selected { accent } else { ink },
        );
        text(
            Area::new(a.x + a.w - badge, a.y, badge, h),
            state,
            11.,
            true,
            c,
        );
        p.rect(a.x + 2., a.y + h, a.w - 4., 1., edge);
        let scale = l.role_scale(index, m.zoom);
        let grid = Grid {
            area: Area::new(a.x + 8., a.y + h + 3., a.w - 16., a.h - h - 6.),
            width: 7.65 * scale,
            height: 18. * scale,
            font: 12.5 * scale,
            ink,
            paper: terminal,
            contrast: m.contrast,
        };
        crate::shell::palette::raw(|| {
            p.rect(
                a.x + 2.,
                a.y + h + 1.,
                (a.w - 4.).max(0.),
                (a.h - h - 4.).max(0.),
                terminal,
            );
            grid.draw(
                p,
                pane.terminal(),
                selected,
                l.horizontal[s],
                l.vertical[s],
                l.typing,
            );
        });
    }
    p.rect(0., m.height - 47., m.width, 1., edge);
    let mut hint_x = 16.;
    for button in m.live_tools() {
        let b = button.area;
        card(
            b,
            if button.active { accent } else { edge },
            if button.active { accent } else { surface },
        );
        text(
            Area::new(b.x + 9., b.y, b.w - 12., b.h),
            &button.label,
            12.,
            true,
            if button.active { 0x112720 } else { ink },
        );
        hint_x = b.x + b.w + 16.;
    }
    if m.width - hint_x < 100. {
        return p.end();
    }
    text(
        Area::new(hint_x, m.height - 46., m.width - hint_x - 12., 45.),
        if graph.saved {
            tr(
                "방향키로 이동   ·   F4 정렬   ·   F7 인접 노드   ·   F8 노드·연결 목록",
                "Arrows to select   ·   F4 Grid   ·   F7 Neighbors   ·   F8 Nodes",
            )
        } else if l.roster {
            tr(
                "휠로 탐색   ·   ▾  하위 역할 접기",
                "Wheel to scroll   ·   ▾  Collapse branch",
            )
        } else if m.width - hint_x < 490. {
            tr("F7 확대   ·   F9 스웜", "F7 Solo   ·   F9 Swarm")
        } else if l.control {
            tr(
                "F6 영역 이동   ·   F7 선택 확대   ·   F8 노드   ·   F9 팀   ·   F10 검토 영역 확대",
                "F6 Focus   ·   F7 Solo   ·   F8 Nodes   ·   F9 Team   ·   F10 Inspector",
            )
        } else {
            tr(
                "F6 영역   ·   F7 선택 확대   ·   F8 노드 목록   ·   F9 팀   ·   휠 이력   ·   Shift ← → 가로 이동   ·   입력·승인은 PC Studio",
                "F6 Switch   ·   F7 Solo   ·   F8 Nodes   ·   Wheel History   ·   Shift ← → Pan   ·   Input and approvals in PC Studio",
            )
        },
        12.,
        false,
        muted,
    );
    p.end()
}
