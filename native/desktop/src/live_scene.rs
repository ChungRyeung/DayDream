//! PC observation view. Scene and hit tests share the same fitted node rectangles.
#![forbid(unsafe_code)]
use super::{Area, Focus, Grid, Painter, Preview};
use crate::live::{Live, Tool, Wiring, short};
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
fn blend(a: u32, b: u32, t: u32) -> u32 {
    [0, 8, 16]
        .into_iter()
        .map(|shift| {
            (((((a >> shift) & 255) * (100 - t)) + ((b >> shift) & 255) * t) / 100) << shift
        })
        .sum()
}
fn status(s: &str) -> u32 {
    match s {
        "ready" => 0xa5e4cf,
        "skipped" => 0x85878d,
        "running" | "executing" | "active" | "working" => 0x98bdf5,
        "failed" | "rejected" | "blocked" | "error" => 0xff8f87,
        "completed" | "approved" | "succeeded" | "done" => 0x80dcbc,
        "question" | "held" | "waiting_approval" | "waiting_selection" => 0xefbf78,
        _ => 0xa0a4ab,
    }
}
pub(super) fn paint(p: &Painter, m: &Preview, l: &Live) -> Result<()> {
    let (bg, surface, ink, muted, edge, accent, terminal) = if m.contrast {
        (0, 0, 0xffffff, 0xffffff, 0xffffff, 0xffff00, 0)
    } else {
        (
            0x17181a, 0x1e1f22, 0xecedef, 0xbcbfc5, 0x34363b, 0xa5e4cf, 0x101317,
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
    p.rect(0., 0., mid - 4., 52., bg);
    p.rect(mid + 4., 0., (m.width - mid - 4.).max(0.), 52., surface);
    p.rect(0., 52., m.width, 1., edge);
    p.rounded(10., 10., 31., 31., 8., 0x26282b);
    p.rounded(17., 16., 18., 19., 9., ink);
    p.rect(17., 16., 9., 19., ink);
    text(Area::new(18., 13., 19., 24.), "✦", 14., true, bg);
    text(
        Area::new(51., 0., (mid - 59.).min(86.), 52.),
        "DayDream",
        15.,
        true,
        ink,
    );
    let first_button = m.live_buttons()[0].1.x;
    let title = if graph.run == "studio" {
        tr("독립 CLI", "Independent CLI")
    } else if graph.saved {
        tr("저장본 · 읽기 전용", "Saved · Read only")
    } else if l.control {
        tr("라이브 스튜디오", "Live studio")
    } else {
        tr("참여 CLI · 읽기 전용", "PC · Read only")
    };
    let title_area = Area::new(146., 0., mid.min(first_button) - 154., 52.);
    let right = first_button - mid - 24.;
    if right > 90. && !graph.title.is_empty() {
        text(title_area, title, 13., true, accent);
        let pick = Area::new(mid + 12., 9., right, 34.);
        card(pick, edge, bg);
        text(
            Area::new(pick.x + 10., pick.y, pick.w - 18., pick.h),
            &graph.title,
            12.,
            true,
            ink,
        );
    } else {
        text(
            title_area,
            if graph.title.is_empty() {
                title
            } else {
                &graph.title
            },
            13.,
            true,
            accent,
        );
    }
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
    p.rect(g.x, 53., g.w, 39., surface);
    p.rect(g.x, 91., g.w, 1., edge);
    text(
        Area::new(g.x + 13., 54., g.w - 19., 37.),
        &format!(
            "▣  {}   ·   {}   /   {}",
            tr("실행 당시 배선", "Run wiring"),
            tr("읽기 전용", "Read only"),
            node.name
        ),
        12.,
        true,
        if m.focus == Focus::Canvas && !m.contrast {
            0x98bdf5
        } else {
            muted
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
    let label = if graph.run == "studio" {
        tr("독립 CLI", "Solo CLI")
    } else if graph.saved {
        tr("저장된 구성", "Saved graph")
    } else if l.roster {
        tr("스웜", "Swarm")
    } else {
        tr("참여 CLI", "Sessions")
    };
    let width: f32 = if graph.saved { 103. } else { 92. };
    let tab = Area::new(
        m.cli_left() + 12.,
        61.,
        width.min((rb.x - m.cli_left() - 18.).max(0.)),
        27.,
    );
    card(
        tab,
        if m.focus == Focus::Terminals {
            accent
        } else {
            edge
        },
        surface,
    );
    text(
        Area::new(tab.x + 8., tab.y, tab.w - 12., tab.h),
        &format!("▣  {label}"),
        12.,
        true,
        accent,
    );
    let x = tab.x + tab.w + 11.;
    let selected = if let Some(s) = linked {
        format!("CLI {} · {}", s + 1, node.name)
    } else {
        format!("{} · {}", node.name, state_label(&node.state, m.english))
    };
    let details = if graph.saved {
        short(&graph.run)
    } else {
        format!("{}   /   {selected}", l.mirror.slots().count())
    };
    text(
        Area::new(x, 56., rb.x - x - 6., 37.),
        &details,
        12.,
        true,
        muted,
    );
    p.rect(mid - 4., 53., 8., m.height - 100., edge);
    p.rounded(mid - 1.5, m.height * 0.5 - 19., 3., 38., 2., muted);
    let swarm = m.swarm();
    if !swarm.is_empty() {
        let r = Area::new(g.x + 46., 94., g.w - 53., g.y - 99.);
        card(r, edge, if m.contrast { bg } else { 0x202124 });
        text(
            Area::new(g.x + 10., r.y + r.h * 0.5 - 20., 35., 22.),
            tr("스웜", "Team"),
            11.,
            true,
            muted,
        );
        let visible = swarm
            .iter()
            .map(|(i, _)| *i)
            .collect::<std::collections::BTreeSet<_>>()
            .len();
        let clipped = l.tree.agents.saturating_sub(visible);
        let count = if clipped > 0 {
            format!("+{clipped}")
        } else {
            l.tree.agents.to_string()
        };
        text(
            Area::new(g.x + 15., r.y + r.h * 0.5, 31., 22.),
            &count,
            12.,
            true,
            accent,
        );
        for &(i, a) in &swarm {
            if a.y > 140.
                && let Some((_, b)) = swarm
                    .iter()
                    .find(|(j, b)| b.y < 140. && Some(*j) == l.tree.parent[i])
            {
                let c = if i == m.selected { accent } else { 0x85878d };
                let y = (b.y + b.h + a.y) * 0.5;
                p.line(b.x + 17., b.y + b.h, b.x + 17., y, 1.3, c);
                p.line(b.x + 17., y, a.x + 17., y, 1.3, c);
                p.line(a.x + 17., y, a.x + 17., a.y, 1.3, c);
            }
        }
        for (i, a) in swarm {
            let n = &graph.nodes[i];
            let (badge, hue) = match n.provider.as_str() {
                "codex" => ("Co", 0xe5e9ec),
                "claude" => ("Cl", 0xbd6d4d),
                "gemini" => ("Ge", 0x9eb4fe),
                "ollama" => ("Ol", 0xb5d7ed),
                "lmstudio" => ("LM", 0xd2baff),
                "agy" => ("Ag", 0xa3cbff),
                "openai-api" => ("OA", 0x91dbbf),
                "anthropic-api" => ("An", 0xf0bc9e),
                "gemini-api" => ("GA", 0xbbbcff),
                "xai-api" => ("xA", 0xc7c9d0),
                _ => ("AI", 0xd5d5d9),
            };
            let tint = if m.contrast { accent } else { status(&n.state) };
            if i == m.selected {
                card(a.inset(-3.), ink, bg)
            }
            card(a, tint, bg);
            let inset = a.inset(3.6);
            crate::shell::palette::raw(|| {
                p.rounded(
                    inset.x,
                    inset.y,
                    inset.w,
                    inset.h,
                    6.,
                    if m.contrast { bg } else { hue },
                );
                text(
                    Area::new(inset.x + 4., inset.y, inset.w - 4., inset.h),
                    badge,
                    12.5,
                    true,
                    if m.contrast || badge == "Cl" {
                        0xffffff
                    } else {
                        0x1a222c
                    },
                );
            });
            let chip = Area::new(a.x + 23., a.y + 22., 16., 16.);
            card(chip, edge, bg);
            let mark = match n.state.as_str() {
                "succeeded" | "done" | "completed" | "approved" => "✓",
                "question" | "waiting_approval" | "waiting_selection" => "?",
                "failed" | "blocked" | "rejected" | "error" => "!",
                "running" | "executing" | "active" => "▶",
                "skipped" => "–",
                _ => "•",
            };
            text(
                Area::new(chip.x + 4., chip.y, 11., chip.h),
                mark,
                10.5,
                true,
                tint,
            );
            if let Some(slot) = l.slot_for(i) {
                let r = Area::new(a.x - 5., a.y - 6., 18., 15.);
                card(r, edge, bg);
                text(
                    Area::new(r.x + 5., r.y, 12., r.h),
                    &(slot + 1).to_string(),
                    10.,
                    true,
                    accent,
                );
            }
        }
    }
    // Keep the live canvas in the editor's coordinate system. The same
    // geometry is used by live_hit, keyboard reveal, dragging and the minimap.
    p.rect(g.x, g.y, g.w, g.h, bg);
    let areas = l.nodes(g.inset(10.));
    let wire_tint = |name: &str| {
        if m.contrast {
            ink
        } else {
            match name {
                "workspace" | "settings" | "answer" => 0x98bdf5,
                "yes" | "no" | "when" | "retry" | "policy" => 0xc6a6fe,
                "approval" => 0xefbf78,
                _ => accent,
            }
        }
    };
    let role_tint = |i: usize| {
        let n = &graph.nodes[i];
        if m.contrast {
            return ("·", ink);
        }
        match n.name.as_str() {
            "계획" | "Plan" => ("≡", 0x98bdf5),
            "요청" | "Input" => ("▤", 0x98bdf5),
            "테스트" | "Test" => ("⊙", 0xc6a6fe),
            "리뷰" | "Review" => ("◇", 0xf1a6be),
            "작업 폴더" | "Workspace" => ("▱", 0xefbf78),
            "사람 승인" | "Approval" => ("◇", 0xefbf78),
            "적용" | "Apply" => ("↑", accent),
            "검사" | "Check" => ("✓", accent),
            "질문" | "사용자 질문" | "Question" => ("?", 0xefbf78),
            "조건 분기" | "Condition" => ("⑂", 0xc6a6fe),
            _ if !n.provider.is_empty() => ("‹›", accent),
            _ => ("·", accent),
        }
    };
    p.clipped(g, || {
        for x in 0..(g.w / 16.).ceil() as usize {
            for y in 0..(g.h / 16.).ceil() as usize {
                p.rect(
                    g.x + 8. + l.pan.0 % 16. + 16. * x as f32,
                    g.y + 8. + l.pan.1 % 16. + 16. * y as f32,
                    1.6,
                    1.6,
                    edge,
                );
            }
        }
        let connect = |a: usize, output: usize, b: usize, input: usize, parent: bool| {
            let left = areas[a];
            let right = areas[b];
            if (left.x + left.w).max(right.x + right.w) < g.x
                || left.x.min(right.x) > g.x + g.w
                || (left.y + left.h).max(right.y + right.h) < g.y
                || left.y.min(right.y) > g.y + g.h
            {
                return;
            }
            let label = if parent {
                "when"
            } else {
                &l.wiring.rows[a][1][output]
            };
            let start = Wiring::anchor(left, 1, output);
            let end = Wiring::anchor(right, 0, input);
            let delivered = !parent && l.wiring.delivered.contains(&(a, output, b, input));
            let primary = delivered || a == m.selected || b == m.selected;
            let c = if delivered {
                0x59d6ae
            } else {
                wire_tint(label)
            };
            let color = if primary || m.contrast {
                c
            } else {
                blend(c, bg, 32)
            };
            crate::shell::wire(
                p,
                start,
                end,
                color,
                parent || matches!(label, "workspace" | "settings" | "answer"),
                if delivered {
                    3.4
                } else if primary {
                    2.2
                } else {
                    1.45
                },
            );
        };
        for &(a, output, b, input) in &l.wiring.links {
            connect(a, output, b, input, false)
        }
        for &(a, b) in &l.tree.indirect {
            connect(a, 0, b, 0, true)
        }
        for (i, n) in graph.nodes.iter().enumerate() {
            let a = areas[i];
            if a.x + a.w < g.x || a.x > g.x + g.w || a.y + a.h < g.y || a.y > g.y + g.h {
                continue;
            }
            let selected = i == m.selected;
            let (symbol, base) = role_tint(i);
            let state = state_label(&n.state, m.english);
            let tint = if m.contrast { ink } else { status(&n.state) };
            let border = if m.contrast {
                if selected { accent } else { ink }
            } else if selected {
                base
            } else {
                blend(0x44464d, base, 21)
            };
            if selected {
                let r = a.inset(-3.);
                p.rounded(
                    r.x,
                    r.y,
                    r.w,
                    r.h,
                    10.,
                    if m.contrast {
                        accent
                    } else {
                        blend(bg, base, 20)
                    },
                );
            }
            card(a, border, surface);
            let k = a.w / 216.;
            if a.w < 96. || a.h < 42. {
                let label = if a.w < 49. {
                    (i + 1).to_string()
                } else {
                    n.name.clone()
                };
                if a.w > 34. {
                    p.rounded(a.x + 5., a.y + a.h / 2. - 3., 6., 6., 3., tint);
                }
                let pad = if a.w > 34. { 15. } else { 3. };
                text(
                    Area::new(a.x + pad, a.y, a.w - pad - 3., a.h),
                    &label,
                    11.,
                    true,
                    if selected { base } else { ink },
                );
                continue;
            }
            let heading = (k * 70.).min(a.h - 4.);
            let shade = if m.contrast {
                bg
            } else {
                blend(surface, base, if selected { 13 } else { 6 })
            };
            p.rounded(a.x + 1., a.y + 1., a.w - 2., heading - 1., 6., shade);
            p.rect(a.x + 1., a.y + heading - 7., a.w - 2., 7., shade);
            let size = (15. * k).clamp(11., 16.);
            let name_height = heading * 0.55;
            let show_state = a.w >= 142. && heading > 36.;
            let badge = if show_state {
                if m.english { 64. } else { 51. }
            } else {
                0.
            };
            text(
                Area::new(a.x + 8., a.y, 15., name_height),
                symbol,
                size,
                true,
                base,
            );
            text(
                Area::new(a.x + 24., a.y, a.w - 32. - badge, name_height),
                &n.name,
                size,
                true,
                ink,
            );
            if show_state {
                let r = Area::new(
                    a.x + a.w - badge - 7.,
                    a.y + (name_height - 18.) / 2.,
                    badge,
                    18.,
                );
                p.rounded(
                    r.x,
                    r.y,
                    r.w,
                    r.h,
                    4.,
                    if m.contrast {
                        bg
                    } else {
                        blend(shade, tint, 12)
                    },
                );
                text(
                    Area::new(r.x + 4., r.y, r.w - 6., r.h),
                    state,
                    10.4,
                    true,
                    tint,
                );
            }
            let detail = if !n.provider.is_empty() {
                format!("{}  {}", provider(&n.provider), n.model)
            } else if !show_state {
                state.to_owned()
            } else {
                n.id.clone()
            };
            text(
                Area::new(
                    a.x + 8.,
                    a.y + name_height - 2.,
                    a.w - 13.,
                    heading - name_height,
                ),
                &detail,
                (k * 12.).clamp(10., 13.),
                false,
                muted,
            );
            for (side, ports) in l.wiring.rows[i].iter().enumerate() {
                let other = l.wiring.rows[i][1 - side].len();
                for (row, name) in ports.iter().take(8).enumerate() {
                    let (cx, cy) = Wiring::anchor(a, side, row);
                    let radius = (5. * k).clamp(2.8, 5.5);
                    p.rounded(
                        cx - radius,
                        cy - radius,
                        radius * 2.,
                        radius * 2.,
                        radius,
                        wire_tint(name),
                    );
                    let label = if row == 7 && ports.len() > 8 {
                        format!("+{}", ports.len() - 7)
                    } else if name.is_empty() {
                        if side == 0 {
                            tr("입력", "Input")
                        } else {
                            tr("출력", "Output")
                        }
                        .to_owned()
                    } else {
                        port(name, m.english)
                    };
                    let tw = if other > row {
                        a.w * 0.5 - 11.
                    } else {
                        a.w - 20.
                    };
                    let sz = (12.5 * k).clamp(10., 13.);
                    let width = label
                        .chars()
                        .map(|c| if c.is_ascii() { 0.61 } else { 1.05 })
                        .sum::<f32>()
                        * sz;
                    let x = if side == 0 {
                        a.x + 9.
                    } else {
                        cx - width.min(tw) - 9.
                    };
                    text(
                        Area::new(x, cy - 12. * k, tw, 24. * k),
                        &label,
                        sz,
                        true,
                        if selected { ink } else { muted },
                    );
                }
            }
        }
    });
    if let Some(map) = m.minimap() {
        card(map, edge, surface);
        let inner = map.inset(5.);
        let world = g.inset(10.);
        let w = inner.w / world.w;
        let h = inner.h / world.h;
        let z = l.zoom.max(1.);
        p.clipped(inner, || {
            for (i, a) in areas.iter().enumerate() {
                let tint = role_tint(i).1;
                p.rounded(
                    inner.x + (a.x - world.x - l.pan.0) * w / z,
                    inner.y + (a.y - world.y - l.pan.1) * h / z,
                    (a.w * w / z).max(2.),
                    (a.h * h / z).max(2.),
                    1.,
                    if i == m.selected {
                        tint
                    } else {
                        blend(tint, bg, 32)
                    },
                );
            }
            let x = inner.x - l.pan.0 * w / z;
            let y = inner.y - l.pan.1 * h / z;
            let right = x + inner.w / z - 1.;
            let bottom = y + inner.h / z - 1.;
            for (a, b, c, d) in [
                (x, y, right, y),
                (x, y, x, bottom),
                (right, y, right, bottom),
                (x, bottom, right, bottom),
            ] {
                p.line(a, b, c, d, 1.3, muted)
            }
        })
    }
    let controls = m.zoom_controls();
    if let Some((_, first)) = controls.first() {
        card(
            Area::new(first.x - 3., first.y - 3., 161., 38.),
            edge,
            surface,
        );
    }
    for (tool, r) in controls {
        let label = match tool {
            Tool::GraphZoom(-1) => "−".to_owned(),
            Tool::GraphZoom(1) => "+".into(),
            Tool::GraphFit => "⛶".into(),
            _ => format!("{:.0}%", areas.first().map_or(1., |r| r.w / 216.) * 100.),
        };
        if r.contains(l.cursor.0, l.cursor.1) {
            p.rounded(r.x, r.y, r.w, r.h, 5., 0x26282b);
        }
        let wide = r.w > 40.;
        text(
            Area::new(r.x + if wide { 12. } else { 9. }, r.y, r.w - 10., r.h),
            &label,
            if wide { 12. } else { 16. },
            true,
            ink,
        );
    }
    let foot = g.y + g.h;
    p.rect(g.x, foot, g.w, 42., surface);
    p.rect(g.x, foot, g.w, 1., edge);
    let legend = [
        (tr("자료", "Data"), accent),
        (tr("설정", "Config"), 0x98bdf5),
        (tr("실행 조건", "Control"), 0xc6a6fe),
    ];
    let mut pad = 12.;
    if g.w > 378. {
        for (name, c) in legend {
            p.line(
                pad,
                foot + 20.,
                pad + 20.,
                foot + 20.,
                1.7,
                if m.contrast { ink } else { c },
            );
            text(
                Area::new(pad + 26., foot, 60., 41.),
                name,
                11.5,
                false,
                muted,
            );
            pad += if m.english { 76. } else { 66. };
        }
        pad += 15.;
    }
    text(
        Area::new(pad, foot, g.w - pad - 8., 41.),
        &format!(
            "{} {} · {} {}",
            graph.nodes.len(),
            tr("개 노드", "nodes"),
            l.wiring.links.len(),
            tr("개 연결", "links")
        ),
        12.,
        false,
        muted,
    );
    // A role keeps its header and zoom target as a real terminal binds or exits.
    let pane_chrome = |i: usize, r: Area, state: &str, tint: u32| {
        let n = &graph.nodes[i];
        let selected = i == m.selected;
        let linked = l.slot_for(i).is_some();
        let frame = if selected {
            accent
        } else if linked && !m.contrast {
            blend(edge, 0x80dcbc, 58)
        } else {
            edge
        };
        card(r, frame, terminal);
        let h = crate::live::pane_heading(r);
        let shade = if selected && !m.contrast {
            0x22302f
        } else {
            surface
        };
        p.rounded(r.x + 1., r.y + 1., r.w - 2., h - 1., 7., shade);
        p.rect(r.x + 1., r.y + h - 8., r.w - 2., 8., shade);
        p.rect(r.x + 1., r.y + h, r.w - 2., 1., edge);
        let mut end = r.x + r.w - 7.;
        if let Some(solo) = Preview::pane_solo(r) {
            if solo.contains(l.cursor.0, l.cursor.1) {
                p.rounded(solo.x, solo.y, solo.w, solo.h, 5., edge);
            }
            let (x, y) = (solo.x + (solo.w - 12.) / 2., solo.y + (solo.h - 12.) / 2.);
            for u in [0., 12.] {
                for v in [0., 12.] {
                    p.line(x + u, y + v, x + u + (6. - u) * 0.73, y + v, 1.3, muted);
                    p.line(x + u, y + v, x + u, y + v + (6. - v) * 0.73, 1.3, muted)
                }
            }
            p.rounded(
                x + 4.,
                y + 4.,
                4.,
                4.,
                1.,
                if l.single { accent } else { muted },
            );
            end = solo.x - 3.;
        }
        if r.w > 151. {
            let label_width = state
                .chars()
                .map(|ch| if ch.is_ascii() { 6.3 } else { 11.8 })
                .sum::<f32>()
                .min(r.w * 0.25);
            end -= 14. + label_width;
            p.rounded(end, r.y + h * 0.5 - 3., 6., 6., 3., tint);
            text(
                Area::new(end + 11., r.y, label_width + 3., h),
                state,
                11.2,
                true,
                tint,
            );
        }
        let name = format!("{}{}", if l.pinned(i) { "◆  " } else { "" }, n.name);
        let width = (end - r.x - 12.).max(0.);
        let name_width = (name
            .chars()
            .map(|ch| if ch.is_ascii() { 8. } else { 13.5 })
            .sum::<f32>()
            + 3.)
            .min(if width > 100. { width * 0.5 } else { width });
        text(
            Area::new(r.x + 10., r.y, name_width, h),
            &name,
            13.,
            true,
            if selected { accent } else { ink },
        );
        text(
            Area::new(r.x + 15. + name_width, r.y, width - name_width - 7., h),
            &format!("{} {}", provider(&n.provider), n.model),
            11.5,
            false,
            muted,
        );
    };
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
            pane_chrome(i, rect, state_label(&n.state, m.english), color);
            if rect.h > 135. {
                let hint = match n.state.as_str() {
                    "ready" if n.provider == "manual" => {
                        tr("결과를 직접 입력하세요.", "Submit your result manually.")
                    }
                    "ready" if graph.run == "studio" => tr(
                        "카드에서 CLI를 시작하세요.",
                        "Start this console on its card.",
                    ),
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
                    Area::new(rect.x + 11., rect.y + 47., rect.w - 18., 36.),
                    hint,
                    12.,
                    false,
                    muted,
                )
            }
            if rect.h >= 207. {
                let mut y = rect.y + 90.;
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
            let bottom = rect.y + rect.h - 39.;
            p.rounded(rect.x + 1., bottom, rect.w - 2., 38., 8., surface);
            p.rect(rect.x + 1., bottom, rect.w - 2., 9., surface);
            p.rect(rect.x + 1., bottom, rect.w - 2., 1., edge);
            let count = graph.edges.iter().filter(|e| e.to == i).count();
            text(
                Area::new(rect.x + 11., bottom, rect.w - 96., 39.),
                &format!("{}   ·   {} {}", n.id, count, tr("개 입력", "inputs")),
                12.,
                false,
                muted,
            );
            let button = Area::new(rect.x + rect.w - 82., bottom + 6., 74., 27.);
            card(
                button,
                if selected { accent } else { edge },
                if active && !m.contrast {
                    accent
                } else {
                    surface
                },
            );
            text(
                Area::new(button.x + 8., button.y, 64., button.h),
                if selected {
                    tr("선택됨", "Selected")
                } else {
                    tr("역할 보기", "Inspect")
                },
                12.,
                true,
                if active && !m.contrast {
                    0x112720
                } else {
                    color
                },
            )
        }
    } else if panes.is_empty() {
        let r = Area::new(
            m.cli_left() + 10.,
            97.,
            m.cli_width() - 24.,
            m.height - 159.,
        );
        card(r, edge, terminal);
        text(
            Area::new(r.x + 19., r.y + 16., r.w - 35., 31.),
            if graph.saved {
                tr("저장된 워크플로우", "Saved workflow")
            } else if graph.run == "studio" {
                tr(
                    "독립 CLI · 카드를 선택하세요",
                    "Independent CLI · Choose a card",
                )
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
        pane_chrome(index, a, state, c);
        let h = crate::live::pane_heading(a);
        let f = crate::live::pane_footer(a);
        if f > 0. {
            let bottom = a.y + a.h - f;
            p.rounded(a.x + 1., bottom, a.w - 2., f - 1., 8., surface);
            p.rect(a.x + 1., bottom, a.w - 2., 12., surface);
            p.rect(a.x + 1., bottom, a.w - 2., 1., edge);
            let mut right = a.x + a.w - 10.;
            if let Some(button) = m.pane_float(index, a) {
                right = button.x - 6.;
                card(button, edge, if m.contrast { bg } else { 0x26282b });
                text(
                    Area::new(button.x + 8., button.y, button.w - 9., button.h),
                    tr("분리  F11", "Float F11"),
                    11.5,
                    true,
                    ink,
                );
            }
            let mode = if selected && l.typing {
                tr("직접 입력", "Typing")
            } else {
                ""
            };
            let caption = format!(
                "CLI {}   {mode}  #{}  /  {}",
                s + 1,
                short(&role.attempt),
                short(&pane.target().call.0)
            );
            text(
                Area::new(a.x + 10., bottom, right - a.x - 10., f),
                &caption,
                11.5,
                false,
                if selected && l.typing { accent } else { muted },
            );
        }
        let scale = l.role_scale(index, m.zoom);
        let grid = Grid {
            area: Area::new(a.x + 8., a.y + h + 3., a.w - 16., a.h - h - f - 6.),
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
                (a.h - h - f - 3.).max(0.),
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
