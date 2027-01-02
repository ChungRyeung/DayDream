use super::{Runner, State, Tab};
use crate::standalone::{live::Step, ui::Page};

pub(in crate::standalone) fn phase(s: &str) -> &str {
    if crate::prefs::english() {
        return match s {
            "waiting_selection" => "choose candidate",
            "recovery_required" => "recovery required",
            other => other,
        };
    }
    match s {
        "queued" => "대기",
        "ready" => "실행 가능",
        "running" => "실행 중",
        "waiting" => "결과 확인",
        "question" => "질문 대기",
        "failed" => "실패",
        "done" => "완료",
        "cancelled" => "취소",
        "skipped" => "건너뜀",
        "review" => "변경 검토",
        "reject_pending" => "반려 철회 가능",
        "rejected" => "반려 확정",
        "applied" => "적용됨",
        "completed" => "완료",
        "selection" | "waiting_selection" => "후보 선택",
        "undone" => "실행 취소됨",
        "recovery_required" => "복구 필요",
        _ => s,
    }
}
impl State {
    pub(in crate::standalone) fn prepare_run(&self) -> Page {
        if let Some(q) = self.route_review() {
            return q;
        }
        let draft = &self.draft;
        let stages = draft.order();
        let roster = draft.roster().join("\n");
        let en = crate::prefs::english();
        let paths = |files: &[String], new: &[String], hint: &str| {
            files
                .iter()
                .cloned()
                .chain(new.iter().map(|p| format!("+ {p} · {hint}")))
                .collect::<Vec<_>>()
                .join("\n")
        };
        let (sources, tests, added, new_test, check, warning) = if en {
            (
                "Source files",
                "Tests",
                "New path",
                "New test",
                "Check node connections.",
                "DayDream creates a work copy from the selected files. Review the task for each agent before sending. Review and approve the changes before applying them.",
            )
        } else {
            (
                "코드 파일",
                "테스트 파일",
                "새 경로",
                "새 테스트",
                "노드 연결을 확인하세요.",
                "선택한 파일로 작업 사본을 만듭니다. 에이전트마다 작업 내용을 확인하고 직접 보내세요. 원본 적용 전 변경 검토와 승인이 필요합니다.",
            )
        };
        let mut q = Page::new(
            "실행 준비",
            format!(
                "{}\n{}\n\n{}\n\n{roster}\n\n{sources}\n{}\n\n{tests}\n{}\n\n{warning}",
                draft.name,
                self.project.dir,
                stages.as_deref().unwrap_or(check),
                paths(&draft.files, &draft.targets, added),
                paths(&draft.tests, &draft.new_tests(), new_test)
            ),
        );
        if let Ok(summary) = dd_client::cost::summary(&draft.cost_plan) {
            q.body.insert_str(
                0,
                &format!("{summary}\n대화형 CLI 제외 · 직접 API에 프로젝트 예산도 적용합니다.\n\n"),
            );
            q.btn("역할별 비용 계획", "au.prices");
        }
        if self.project.dir.is_empty() {
            q.btn("폴더 열기", "project");
        } else if stages.is_ok() {
            q.btn(
                if en {
                    "Run through node"
                } else {
                    "여기까지 실행"
                },
                "rt.output",
            );
            q.entry("봇 이름", 'e', "");
            q.btn(
                if en {
                    "Role participation"
                } else {
                    "역할별 실행 방식"
                },
                "rt.routes",
            );
            q.btn("프로젝트 권한", "au.policy.open");
            q.confirm(
                "실행 시작",
                "rt.start",
                "이 폴더에 지정한 파일로 새 워크플로우를 시작할까요?",
            );
        }
        if let Some(id) = &draft.stop_at {
            q.body
                .insert_str(0, &format!("선택 출력 · {id} · 승인 및 적용 없음\n"));
        }
        if !self.project.dir.is_empty()
            && stages.is_ok()
            && !draft.has_paid()
            && draft.stop_at.is_none()
            && !draft
                .nodes
                .iter()
                .any(|n| n.detail.get("localSteps").is_some())
        {
            q.confirm(
                "봇으로 저장",
                "rt.bot_create",
                "현재 캔버스와 작업 파일 경로를 개인 봇에 저장할까요? 일정은 별도로 켜야 합니다.",
            );
        }
        if draft.local_only {
            q.body.insert_str(0, "로컬 전용 · 원격 공유 차단\n");
        }
        q.body.insert_str(0, &self.role_summary());
        q.body.insert_str(0, &draft.material_disclosure());
        q.btn("실행 계획 확인", "au.inspect");
        q.btn("자료 · 로컬", "res.list");
        q.btn("파일 선택", "files");
        q.btn("실행 목록", "rt.list");
        q.btn("현황 · 기록", "rt.reports");
        q.btn("캔버스", "home");
        q
    }
}

impl Runner {
    pub(in crate::standalone) fn page(&self) -> Page {
        match self.tab {
            Tab::Runs => {
                let mut q = Page::new(
                    "실행 목록",
                    if self.choices.is_empty() {
                        "저장된 실행이 없습니다. 프로젝트 폴더에서 캔버스를 구성한 뒤 실행 준비를 누르세요."
                    } else {
                        "실행을 열면 해당 그래프와 참여 CLI가 함께 표시됩니다. 편집 중인 초안은 캔버스에서 이어서 작업할 수 있습니다."
                    },
                );
                if !self.choices.is_empty() {
                    q.choice("실행", &self.snap.run, &self.choices);
                    q.btn("실행 열기", "rt.open");
                }
                q.btn("새로고침", "rt.list");
                q.btn("중단 지점 복구", "rt.interruptions");
                q.btn("요청 기록 · 응답 복구", "rt.outbox");
                q.btn("독립 CLI", "rt.studio");
                q.btn("사용량", "rt.usage");
                q.btn("현황 · 기록", "rt.reports");
                q.btn("캔버스", "home");
                q.btn("저장한 초안", "library");
                q.btn("버전 · 이전 실행", "rt.desk_archive");
                q.btn("작업 폴더", "rt.rv_projects");
                q
            }
            Tab::Interrupted => {
                let mut q = Page::new(
                    "중단 지점 복구",
                    if self.choices.is_empty() {
                        "서비스 재시작으로 중단된 역할이 없습니다. 질문, 변경 검토와 대기 중인 작업은 실행 목록에 있습니다."
                    } else {
                        "서비스가 종료될 때 실행 중이던 역할입니다. 선택한 노드만 새 시도로 준비할 수 있습니다. 기존 사본과 완료한 단계는 유지합니다.\n\nCLI와 유료 호출은 자동으로 다시 시작하지 않습니다. 미확정 비용이 있으면 비용 내역에서 먼저 정산하세요."
                    },
                );
                if !self.choices.is_empty() {
                    q.choice("중단된 역할", "", &self.choices);
                    q.btn("중단 지점 보기", "rt.resume_pick");
                    q.confirm("재개 준비","rt.resume_prepare","선택한 역할만 새 시도로 준비할까요? 모델 호출과 CLI 시작은 별도로 확인합니다.");
                }
                q.btn("새로고침", "rt.interruptions");
                q.btn("실행 목록", "rt.list");
                q
            }
            Tab::Reports if self.report == "usage" => self.usage_page(),
            Tab::Reports => {
                let mut q = Page::new("현황 · 기록", &self.data);
                q.choice("항목", &self.report, &self.choices);
                q.btn("조회", "rt.show");
                q.btn("사용량", "rt.usage");
                q.btn("원격 연결", "rt.mobile");
                q.btn("백업 보관 관리", "rt.rv_ret");
                q.btn("봇 · 일정", "rt.bots");
                q.btn("자료 · 로컬", "res.list");
                if !self.snap.run.is_empty() {
                    q.btn("현재 실행", "rt.node");
                }
                q.btn("실행 목록", "rt.list");
                q.btn("캔버스", "home");
                q
            }
            Tab::Mobile | Tab::Pair | Tab::Share => self.mobile_page(),
            Tab::Bots => self.bot_page(),
            Tab::Outbox => self.outbox_page(),
            Tab::Desk => self.desk_page(),
            Tab::Projects => self.projects_page(),
            Tab::Review => self.review_page(),
            Tab::Team => self.team_page(),
            Tab::Output => self.output_page(),
            Tab::Replay => self.replay_page(),
            _ => {
                let Ok(step) = self.step() else {
                    let mut q = Page::new("실행 연결", "목록에서 작업을 다시 열어 주세요.");
                    q.btn("실행 목록", "rt.list");
                    return q;
                };
                self.bound_page(step)
            }
        }
    }
    fn summary(&self, s: &Step) -> String {
        let parents = s
            .parents
            .iter()
            .filter_map(|p| self.snap.steps.iter().find(|st| *p == st.id))
            .map(|n| n.label.as_str())
            .collect::<Vec<_>>()
            .join(" + ");
        let roster = self
            .snap
            .steps
            .iter()
            .filter(|n| n.available())
            .map(|n| format!("{} · {}", n.label, phase(&n.state)))
            .collect::<Vec<_>>()
            .join("   /   ");
        if crate::prefs::english() {
            return format!(
                "{}  ·  {}\n{}  {}\n\nInputs\n{}\n\nReady now\n{}\n\nRun  ·  {}\n{}\n{}\n\nNode  {}   Attempt  #{}",
                s.label,
                phase(&s.state),
                s.provider,
                s.model,
                if parents.is_empty() {
                    "Start".into()
                } else {
                    format!("{parents} → {}", s.label)
                },
                if roster.is_empty() {
                    "Waiting"
                } else {
                    &roster
                },
                phase(&self.snap.state),
                self.snap.message,
                self.snap.cost_summary,
                s.id,
                s.attempt.chars().take(8).collect::<String>()
            );
        }
        format!(
            "{}  ·  {}\n{}\n\n{}\n\n지금 할 수 있는 작업\n{}\n\n실행 상태    {}\n{}\n\n노드  {}    시도  #{}",
            s.label,
            phase(&s.state),
            format_args!("{}  {}", s.provider, s.model),
            if parents.is_empty() {
                "시작 노드".into()
            } else {
                format!("입력 경로\n{parents}  →  {}", s.label)
            },
            if roster.is_empty() {
                "대기 중"
            } else {
                &roster
            },
            phase(&self.snap.state),
            format_args!("{}\n{}", self.snap.message, self.snap.cost_summary),
            s.id,
            s.attempt.chars().take(8).collect::<String>()
        )
    }
    fn bound_page(&self, s: &Step) -> Page {
        let mut q = match self.tab {
            Tab::Studio => return self.studio_page(s),
            Tab::Handoff => return self.handoff_page(s),
            Tab::LocalTools => return self.local_tool_page(s),
            Tab::Turn => return self.turn_page(),
            Tab::Focus => return self.focus_page(s),
            Tab::Cost => {
                let mut q = Page::new("실행 비용 내역", &self.data);
                if !self.choices.is_empty() {
                    q.body.insert_str(0,"제공사에서 확인한 청구 금액만 입력하세요. 무료 호출은 0입니다. 직접 API의 프로젝트 예산은 별도로 정산합니다.\n\n");
                    q.choice("미확정 호출", "", &self.choices);
                    q.entry("확인한 금액 · USD", 'e', "");
                    q.confirm("실행별 정산","rt.cost_settle","선택한 호출의 예약을 확인한 금액으로 영구 정산할까요? 한도 도달 시 새 호출은 계속 차단되며 자동 재시도하지 않습니다.");
                }
                q.btn("갱신", "rt.cost");
                q
            }
            Tab::Node => {
                let mut q = Page::new(
                    "실행 · 참여 CLI",
                    format!(
                        "{}\n\n{}",
                        self.summary(s),
                        if crate::prefs::english() {
                            "Click a node or terminal to focus its role.\nF9 Team   F10 Expand   F11 Float CLI"
                        } else {
                            "캔버스 노드와 터미널을 클릭해 이동합니다.\nF9 팀 구조   F10 확대   F11 CLI 창"
                        }
                    ),
                );
                if s.advisory
                    && s.kind == "review"
                    && matches!(s.state.as_str(), "ready" | "waiting" | "failed")
                    && !s.cli()
                {
                    q.confirm("참고 리뷰 생략","rt.skip_review","이 참고 리뷰만 생략할까요? 필수 리뷰와 검사, 적용 승인은 그대로 유지됩니다.");
                }
                if !s.route.is_empty() {
                    q.body.insert_str(
                        0,
                        &format!("{} · {}\n\n", s.provider, super::routes::label(&s.route)),
                    );
                }
                if s.held > 0 {
                    q.body.insert_str(
                        0,
                        &format!(
                            "참여 CLI 보관 중 · {:02}:{:02} 남음\n\n",
                            s.held / 60,
                            s.held % 60
                        ),
                    );
                    q.btn("다시 연결", "rt.reattach");
                    q.confirm("작업 중지", "rt.stop", "보관한 CLI를 종료할까요?");
                    q.btn("실행 목록", "rt.list");
                    return q;
                }
                if s.available() && !s.provider.is_empty() {
                    if s.cli() {
                        q.btn("직접 입력", "rt.input");
                    } else if s.launchable()
                        && s.native_provider()
                        && self.snap.cost_summary.is_empty()
                    {
                        launch(&mut q, &s.provider);
                    }
                    if s.state == "question" {
                        q.btn("질문 응답", "rt.prompt");
                    } else if s.state != "failed" {
                        q.btn("작업 내용", "rt.task");
                    }
                }
                if !self.snap.cost_summary.is_empty() {
                    q.btn("비용 내역", "rt.cost");
                }
                if s.paid() {
                    q.btn("프로젝트 예산", "rt.budget");
                }
                if s.state == "question" && s.provider.is_empty() {
                    q.btn("분기 응답", "rt.prompt");
                }
                if s.state == "failed" {
                    q.confirm("재시도", "rt.retry", "새 시도로 다시 진행할까요?");
                }
                if s.kind == "check" && s.launchable() {
                    q.btn("검사 실행", "rt.check");
                }
                if self.snap.competing && s.kind == "check" && s.state != "running" {
                    q.btn("후보별 변경", "rt.desk_candidates");
                }
                if s.can_finish() {
                    q.btn("결과 전달", "rt.finish");
                }
                if s.cli() || s.state == "waiting" && !s.provider.is_empty() {
                    q.btn(
                        if crate::prefs::english() {
                            "Adopt output"
                        } else {
                            "출력 채택"
                        },
                        "rt.handoff_capture",
                    );
                }
                if s.local_steps > 0 && s.generates() && s.available() {
                    q.btn(
                        if crate::prefs::english() {
                            "Local tools"
                        } else {
                            "로컬 도구"
                        },
                        "rt.local_tools",
                    );
                }
                q.btn(
                    if crate::prefs::english() {
                        "Transfers"
                    } else {
                        "전달 기록"
                    },
                    "rt.handoff_log",
                );
                if matches!(s.kind.as_str(), "code" | "test") && s.can_finish() {
                    q.btn("사본 편집", "rt.files");
                }
                q.btn("다음 노드", "rt.next");
                if self.can_replay() {
                    q.btn(
                        if crate::prefs::english() {
                            "Partial replay"
                        } else {
                            "부분 재실행"
                        },
                        "rt.replay",
                    );
                }
                q.btn("팀 협업", "rt.team");
                q.btn("변경 검토", "rt.diff");
                q.btn("개입 · 관리", "rt.tools");
                q.btn("실행 목록", "rt.list");
                return q;
            }
            Tab::Input => {
                let mut q = Page::new(
                    "참여 CLI · 직접 입력",
                    format!(
                        "{}\n\n아래 입력란을 클릭하면 키가 선택한 터미널로 즉시 전달됩니다. Enter는 제출, Ctrl+C는 인터럽트입니다. 비밀번호와 키를 입력하지 마세요.",
                        self.summary(s)
                    ),
                );
                q.entry("직접 입력", 't', "");
                q.confirm("CLI 유지 · 5분","rt.park","현재 프로세스와 입력을 최대 5분간 보관할까요? 실행 제한 시간이 더 짧으면 먼저 종료됩니다.");
                q.btn("독립 CLI", "rt.studio");
                q.btn(
                    if crate::prefs::english() {
                        "Adopt output"
                    } else {
                        "출력 채택"
                    },
                    "rt.handoff_capture",
                );
                q.btn(
                    if crate::prefs::english() {
                        "Intervene"
                    } else {
                        "추가 지시"
                    },
                    "rt.handoff_input",
                );
                q.btn(
                    if crate::prefs::english() {
                        "Transfers"
                    } else {
                        "전달 기록"
                    },
                    "rt.handoff_log",
                );
                q.btn("작업 내용", "rt.task");
                q.btn("팀 협업", "rt.team");
                if s.can_finish() {
                    q.btn("결과 전달", "rt.finish");
                }
                q.btn("개입 · 관리", "rt.tools");
                q
            }
            Tab::Budget => self.budget_page(),
            Tab::Quote => {
                let mut q = Page::new(
                    "유료 API · 전송 전 검토",
                    format!("{}   {}\n{}\n\n{}", s.provider, s.model, s.label, self.data),
                );
                if !self.ticket.is_empty() {
                    q.confirm("유료 호출 승인","rt.paid","표시된 자료를 선택한 외부 API로 한 번 보내고 사용료가 발생할 수 있음에 동의하십니까?");
                }
                q.btn("프로젝트 예산", "rt.budget");
                q
            }
            Tab::Task => {
                let mut q = Page::new(
                    "작업 내용 확인",
                    format!(
                        "{} · {}   {}\n작업에 포함된 파일, 이전 결과와 지시를 검토하세요. 전송할 자료에서 비밀값을 제거하세요.\n\n{}",
                        s.label, s.provider, s.model, self.data
                    ),
                );
                if s.cli() {
                    let initial = if let Some(buf) = &self.buffer {
                        buf.as_str()
                    } else if self.data.len() <= 65536 {
                        &self.data
                    } else {
                        ""
                    };
                    q.entry("보낼 내용", 'm', initial);
                    q.confirm("입력만 준비","rt.place","현재 CLI가 입력 대기 중인지 확인하세요. 편집한 내용을 붙여 넣고 Enter는 직접 누르시겠어요?");
                    q.confirm("CLI에 보내기","rt.send","편집한 내용을 이 CLI에 입력하고 Enter를 보낼까요? 제공사로 전송될 수 있습니다.");
                    q.btn("직접 입력", "rt.input");
                } else if s.launchable() {
                    if s.generates() && s.local_steps > 0 && s.state == "waiting" {
                        q.btn(
                            if crate::prefs::english() {
                                "Review local tool"
                            } else {
                                "로컬 요청 검토"
                            },
                            "rt.local_tools",
                        );
                    } else if s.generates() && s.route != "auto" {
                        q.confirm(
                            "로컬 모델 실행",
                            "rt.generate",
                            "표시한 작업 자료를 로컬 모델에 보내 응답을 생성할까요?",
                        );
                    }
                    if s.native_provider() {
                        if self.snap.cost_summary.is_empty() {
                            launch(&mut q, &s.provider);
                        } else {
                            q.body.insert_str(0,"비용 계획이 있어 사용량을 정산할 수 없는 대화형 CLI를 열지 않습니다.\n\n");
                        }
                    } else if s.paid() {
                        q.btn("유료 호출 검토", "rt.quote");
                        q.btn("프로젝트 예산", "rt.budget");
                    } else if !s.local() || s.route == "manual" {
                        q.body.insert_str(
                            0,
                            "이 제공사는 공식 앱에서 직접 처리한 뒤 결과를 전달하세요.\n\n",
                        );
                    }
                }
                if s.can_finish() {
                    q.btn("결과 전달", "rt.finish");
                }
                q
            }
            Tab::Result => {
                let mut q = Page::new(
                    "전체 출력 · 현재 시도",
                    format!("{}   {}\n\n{}", s.label, s.attempt, self.data),
                );
                q.btn("다시 읽기", "rt.result");
                if s.can_finish() && !s.provider.is_empty() {
                    q.btn(
                        if crate::prefs::english() {
                            "Adopt output"
                        } else {
                            "출력 채택"
                        },
                        "rt.handoff_capture",
                    );
                }
                q.btn(
                    if crate::prefs::english() {
                        "Transfers"
                    } else {
                        "전달 기록"
                    },
                    "rt.handoff_log",
                );
                if s.can_finish() {
                    q.btn("결과 전달", "rt.finish");
                }
                q
            }
            Tab::Finish => {
                let mut q = Page::new(
                    "결과 검토 · 다음 단계",
                    format!(
                        "{}\n\n선택한 결과를 다음 노드가 읽습니다. 파일 변경은 사본 편집에서 별도로 반영하세요. 검사 결과를 직접 기록할 때는 수행한 명령과 성공 여부를 적으세요.",
                        self.summary(s)
                    ),
                );
                q.entry(
                    if s.kind == "review" {
                        "리뷰 의견"
                    } else {
                        "채택할 결과"
                    },
                    'm',
                    self.buffer.as_deref().unwrap_or_default(),
                );
                q.confirm(
                    "확정 · 전달",
                    "rt.accept",
                    if s.local() && !self.snap.local_only {
                        if crate::prefs::english() {"External roles can read the result and working files. Have you removed private excerpts and summaries and approved this handoff?"}
                        else {"후속 외부 역할은 전달 결과와 작업 파일을 읽을 수 있습니다. 비공개 자료의 발췌·요약을 제거하고 전달할까요?"}
                    } else { "이 노드의 작업을 마치고 입력한 결과를 다음 단계로 전달할까요?" },
                );
                q.btn("사본 확인", "rt.files");
                q.btn("변경 검토", "rt.diff");
                q
            }
            Tab::Control => {
                let mut q = Page::new("로컬 자동 진행 · 부분 재실행", self.summary(s));
                if self.can_auto() {
                    q.body.push_str("\n\n준비된 로컬 모델을 순서대로 호출하고 파일 제안을 작업 사본에 반영합니다. 검사와 원본 승인은 직접 진행하세요.");
                    q.confirm("로컬 자동 진행","rt.auto","현재 실행의 로컬 모델에 작업 내용을 전송하고 제안 파일을 작업 사본에 반영할까요? 검사와 원본 적용 전 멈춥니다.");
                }
                if self.can_rewind() {
                    q.body.push_str("\n\n선택한 단계부터 하위 노드의 결과를 다시 받습니다. 작업 사본은 유지되며 기존 승인 대상은 무효화됩니다.");
                    q.confirm(
                        "여기부터 다시",
                        "rt.rewind",
                        "기존 사본에서 다시 진행할 영향을 먼저 확인할까요?",
                    );
                }
                q.btn("변경 검토", "rt.diff");
                q
            }
            Tab::Tools => {
                let mut q = Page::new("개입 · 실행 관리", self.summary(s));
                if s.cli() {
                    q.entry("가로 칸", 'e', &s.cols.to_string());
                    q.confirm("CLI 유지 · 5분","rt.park","현재 프로세스를 최대 5분간 보관할까요? 실행 제한 시간이 더 짧으면 먼저 종료됩니다.");
                    q.entry("세로 줄", 'e', &s.rows.to_string());
                    q.btn("크기 변경", "rt.resize");
                }
                if s.state == "running" {
                    q.confirm(
                        "작업 중지",
                        "rt.stop",
                        "선택한 노드의 현재 작업을 중지할까요?",
                    );
                }
                if !s.provider.is_empty() && (s.launchable() || s.state == "question") {
                    q.btn("질문 · 응답", "rt.prompt");
                }
                if self.can_auto() || self.can_rewind() {
                    q.btn("자동 · 재실행", "rt.control");
                }
                q.btn("전체 출력", "rt.result");
                q.btn("세션 · Git · 훅", "rt.desk");
                q.btn("작업 사본", "rt.files");
                q.btn("변경 검토", "rt.diff");
                if !matches!(
                    self.snap.state.as_str(),
                    "applied" | "undone" | "cancelled" | "done" | "recovery_required"
                ) {
                    q.confirm(
                        "실행 취소",
                        "rt.cancel",
                        "워크플로우 전체를 취소하고 참여 작업을 중지할까요?",
                    );
                }
                q
            }
            Tab::Advice => self.advice_page(),
            Tab::Prompt => {
                let mut q = Page::new(
                    "질문 · 응답",
                    format!(
                        "{}\n\n질문은 같은 실행을 보는 PC와 연결된 기기에서 확인할 수 있습니다.",
                        self.summary(s)
                    ),
                );
                q.entry("내용", 'm', self.buffer.as_deref().unwrap_or_default());
                if s.state != "question" {
                    q.confirm("질문 등록", "rt.question", "선택 노드에 질문을 등록할까요?");
                } else {
                    q.confirm(
                        "응답 등록",
                        "rt.answer",
                        "열려 있는 질문에 답변을 등록할까요?",
                    );
                    if s.kind == "human" && !self.snap.local_only && !s.advisor.is_empty() {
                        q.btn("외부 자문 · PC", "rt.advice");
                        q.btn("자문 결과", "rt.advice_result");
                    }
                }
                q
            }
            Tab::Check => {
                let mut q = Page::new(
                    "작업 사본 검사",
                    format!(
                        "{}\n\n기본 검사는 PC 권한으로 실행됩니다. 이미지가 지정된 검사기는 오프라인 컨테이너에서만 실행합니다. Docker를 선택하면 설치·이미지 다운로드·PC 대체 실행이 없습니다. 적용 후 검사도 같은 방식을 사용합니다.\n{}",
                        self.summary(s),
                        self.data
                    ),
                );
                q.choice(
                    "검사 명령",
                    "cargo",
                    &[
                        ("cargo test --offline --locked".into(), "cargo".into()),
                        ("python -m unittest".into(), "python".into()),
                        ("python -m pytest".into(), "pytest".into()),
                        ("Vitest · DAYDREAM_VITEST 경로".into(), "vitest".into()),
                        ("Docker · Node.js".into(), "docker-node".into()),
                        ("Docker · pytest".into(), "docker-pytest".into()),
                        ("Docker · Vitest".into(), "docker-vitest".into()),
                        (
                            "node --test · 프로젝트에 Node.js 필요".into(),
                            "node".into(),
                        ),
                    ],
                );
                q.confirm(
                    "검사 실행",
                    "rt.test",
                    "신뢰하는 프로젝트입니다. 선택한 검사 명령을 실행할까요?",
                );
                q.btn("직접 기록", "rt.finish");
                q
            }
            Tab::Diff => {
                let mut q = Page::new(
                    "변경 검토 · 원본 관리",
                    format!(
                        "{}   {}\n{}\n{}\n\n{}",
                        self.snap.run,
                        phase(&self.snap.state),
                        self.digest,
                        self.snap.message,
                        self.data
                    ),
                );
                self.decision
                    .controls(&mut q, &self.snap.state, self.digest == self.snap.digest);
                if self.can_apply() {
                    q.confirm(
                        "승인 · 적용",
                        "rt.apply",
                        "표시된 변경 전체를 승인하고 백업 후 원본에 적용할까요?",
                    );
                }
                if self.snap.state == "applied" {
                    q.btn("적용 후 검사", "rt.desk_jobs");
                    q.confirm(
                        "Undo",
                        "rt.undo",
                        "적용 이후 원본이 바뀌지 않았으면 적용 전 상태로 되돌릴까요?",
                    );
                }
                if self.snap.state == "recovery_required" {
                    q.confirm(
                        "복구",
                        "rt.recover",
                        "기록된 백업과 파일 상태를 대조해 중단된 적용을 복구할까요?",
                    );
                }
                q.btn("파일별 검토", "rt.rv_changes");
                q.btn("누적 리뷰", "rt.rv_series");
                q.btn("작업 폴더", "rt.rv_projects");
                q.btn("백업 · 검사", "rt.rv_backup");
                q.btn("다시 읽기", "rt.diff");
                q.btn("작업 사본", "rt.files");
                q.btn("현황 · 기록", "rt.reports");
                q
            }
            Tab::Files => {
                let mut q = Page::new(
                    "작업 사본",
                    format!(
                        "{}\n\n현재 실행에 지정한 파일을 열어 확인합니다. 코드·테스트 담당 노드는 사본에 변경을 제안할 수 있습니다.",
                        self.summary(s)
                    ),
                );
                if !self.choices.is_empty() {
                    q.choice("파일", &self.path, &self.choices);
                    q.btn("파일 열기", "rt.read");
                }
                if matches!(s.kind.as_str(), "code" | "test") && s.can_finish() {
                    q.btn("파일 이동 · 삭제", "rt.rv_files");
                    q.btn("JSON 제안", "rt.propose");
                }
                q.btn("변경 검토", "rt.diff");
                q
            }
            Tab::Edit => {
                if self.editable() {
                    let mut q = Page::new(
                        "코드 제안",
                        format!(
                            "{}\n작업 사본에 전체 파일 내용을 반영합니다. 원본은 승인 후에 변경됩니다.",
                            self.path
                        ),
                    );
                    q.entry("파일 내용", 'm', self.buffer.as_deref().unwrap_or_default());
                    q.confirm(
                        "사본에 반영",
                        "rt.edit",
                        "현재 작업 사본에 편집한 전체 내용을 저장할까요?",
                    );
                    q.btn("파일 목록", "rt.files");
                    q
                } else {
                    let mut q = Page::new(
                        "작업 사본 · 읽기 전용",
                        format!("{}\n\n{}", self.path, self.data),
                    );
                    q.btn("파일 목록", "rt.files");
                    q
                }
            }
            Tab::Propose => {
                let mut q = Page::new(
                    "여러 파일 제안",
                    format!(
                        "{} · {}\n\n에이전트가 제안한 JSON을 붙여 넣고 검토하세요. content는 파일 전체 내용입니다.\n\n{{\"files\":[{{\"path\":\"src/main.rs\",\"content\":\"...\"}}]}}",
                        s.label, s.provider
                    ),
                );
                q.entry("JSON", 'm', self.buffer.as_deref().unwrap_or_default());
                q.confirm(
                    "사본에 반영",
                    "rt.json",
                    "제안된 JSON의 파일 내용을 작업 사본에 반영할까요?",
                );
                q.btn("파일 목록", "rt.files");
                q
            }
            Tab::Team
            | Tab::Outbox
            | Tab::Output
            | Tab::Replay
            | Tab::Review
            | Tab::Projects
            | Tab::Desk
            | Tab::Reports
            | Tab::Runs
            | Tab::Interrupted
            | Tab::Mobile
            | Tab::Pair
            | Tab::Share
            | Tab::Bots => {
                unreachable!()
            }
        };
        q.btn("노드로", "rt.node");
        q
    }
}
fn launch(q: &mut Page, provider: &str) {
    if provider == "claude" {
        q.confirm("CLI 열기", "rt.launch", super::CLAUDE_PERMISSION);
        return;
    }
    q.confirm("CLI 열기","rt.launch","이 실행만 사용하는 별도 폴더에서 제공사의 CLI를 시작할까요? 직접 입력한 자료가 제공사로 전송될 수 있습니다.");
}
