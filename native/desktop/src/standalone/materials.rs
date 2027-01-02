//! PC-only review and explicit, content-pinned role bindings. Only opaque
//! name@hash references go into the saved workflow, never source file paths.
use super::{
    Screen, State,
    graph::{self, MATERIALS},
    live::Reply,
    ui::Page,
};
use crate::prefs::{english, label};
use dd_client::call;
mod versions;
const ERR: &str = "등록할 자료, 파일 경로와 연결할 AI 노드를 확인하세요.";
const LABELS: [&str; 3] = ["스킬", "컨텍스트", "훅 · 실행 전 확인"];
impl graph::Draft {
    /// Mirror the host's effective Settings recipients before allowing a
    /// binding. The host checks again after expanding embedded workflows.
    pub(super) fn can_bind_material(&self, index: usize, kind: usize) -> bool {
        let local =
            |n: &graph::Node| n.agent() && matches!(n.provider.as_str(), "ollama" | "lmstudio");
        let Some(source) = self.nodes.get(index) else {
            return false;
        };
        if !self.local_only
            && !self
                .nodes
                .iter()
                .any(|n| n.agent() && !local(n) || n.kind == "subflow")
        {
            return false;
        }
        if source.kind != "settings" {
            return local(source);
        }
        self.edges
            .iter()
            .filter(|e| e.0 == index)
            .all(|&(_, target)| {
                let Some(n) = self.nodes.get(target) else {
                    return false;
                };
                if local(n) {
                    return true;
                }
                if !n.agent() || (kind == 2 && source.detail["optionalHooks"] != true) {
                    return false;
                }
                let mode = ["skillsMode", "contextMode", "hooksMode", "memoryIdsMode"][kind];
                let setting = n.detail[mode]
                    .as_str()
                    .filter(|s| !matches!(*s, "" | "default"))
                    .or_else(|| n.detail["inheritance"].as_str());
                matches!(setting, Some("empty" | "replace"))
            })
    }
    pub(super) fn material_disclosure(&self) -> String {
        let en = english();
        let mut lines = Vec::new();
        for (index, node) in self.nodes.iter().enumerate() {
            let counts = [
                node.refs[0].len(),
                node.refs[1].len(),
                node.refs[2].len(),
                node.detail["memoryIds"].as_array().map_or(0, Vec::len),
            ];
            if counts.iter().all(|&n| n == 0) {
                continue;
            }
            let recipients = if node.kind == "settings" {
                self.edges
                    .iter()
                    .filter(|e| e.0 == index)
                    .filter_map(|e| self.nodes.get(e.1))
                    .filter(|n| matches!(n.provider.as_str(), "ollama" | "lmstudio"))
                    .map(|n| format!("{} ({})", n.name, n.provider))
                    .collect::<Vec<_>>()
                    .join(", ")
            } else {
                node.provider.clone()
            };
            let names = if en {
                ["skill", "context", "PC hook", "memory"]
            } else {
                ["스킬", "맥락", "PC 훅", "기억"]
            };
            let summary = counts
                .iter()
                .zip(names)
                .filter(|(n, _)| **n > 0)
                .map(|(n, name)| format!("{name} {n}"))
                .collect::<Vec<_>>()
                .join("  ·  ");
            lines.push(format!("{} → {}   {summary}", node.name, recipients));
        }
        if lines.is_empty() {
            return String::new();
        }
        let title = if en {
            "Private PC bindings · local recipients only · remote sharing disabled"
        } else {
            "PC 등록 자료 · 로컬 역할 한정 · 원격 공유 차단"
        };
        let note = if self.local_only {
            ""
        } else if en {
            "External roles can see shared instructions, files and approved results. Review those for sensitive excerpts and summaries before handing off. Mixed continuations omit previous answers and automatic pins."
        } else {
            "외부 역할은 공통 지시문, 선택 파일과 승인한 결과를 읽을 수 있습니다. 인계 전 민감한 발췌·요약까지 확인하세요. 이어서 실행할 때 이전 답변과 핀은 자동 공유하지 않습니다."
        };
        format!("{title}\n{}\n{note}\n\n", lines.join("\n"))
    }
}
#[derive(Default)]
pub(super) struct Materials {
    version: Option<serde_json::Value>,
    roots: Option<Vec<(String, String)>>,
    list: Vec<Item>,
    selected: usize,
    preview: Option<Preview>,
    registering: bool,
    discovery: Option<Vec<Found>>,
    manifests: Option<Vec<(String, String)>>,
    bundle: Option<(String, String)>,
    partial: bool,
}
struct Found {
    kind: usize,
    label: String,
    key: String,
    path: String,
}
struct Preview {
    kind: usize,
    name: String,
    path: String,
    key: String,
    text: String,
}
struct Item {
    kind: usize,
    key: String,
    approved: bool,
    inspect_only: bool,
    disabled: bool,
}
fn index(kind: &str) -> Reply<usize> {
    MATERIALS
        .iter()
        .position(|k| *k == kind)
        .ok_or_else(|| ERR.into())
}
fn caption(i: usize, key: &str) -> String {
    let (name, hash) = key.split_once('@').unwrap_or((key, ""));
    format!(
        "{} · {}  {}",
        label(LABELS[i]),
        name,
        hash.get(..8).unwrap_or("")
    )
}
impl Materials {
    fn discover(&mut self, project: &str) -> Reply<()> {
        let text = call("resource", &["discover", project])?;
        self.read_found(text.lines())?;
        self.bundle = None;
        Ok(())
    }
    fn bundles(&mut self, project: &str) -> Reply<()> {
        let text = call("resource", &["bundles", project])?;
        let mut items = Vec::new();
        let mut partial = false;
        for row in text.lines() {
            if row == "PARTIAL" {
                partial = true;
                continue;
            }
            let mut fields = row.split('\t');
            if fields.next() != Some("plugin") || items.len() >= 256 {
                return Err(ERR.into());
            }
            let label = fields.next().ok_or(ERR)?;
            if fields.next() != Some("manifest") {
                return Err(ERR.into());
            }
            let path = fields.next().ok_or(ERR)?;
            items.push((format!("{label} · {path}"), path.into()));
        }
        self.partial = partial;
        self.manifests = Some(items);
        self.discovery = None;
        self.bundle = None;
        self.preview = None;
        Ok(())
    }
    fn open_bundle(&mut self, index: &str, path: &str) -> Reply<()> {
        let path = if path.is_empty() {
            let i = index.parse::<usize>().map_err(|_| ERR)?;
            self.manifests
                .as_ref()
                .and_then(|list| list.get(i))
                .ok_or(ERR)?
                .1
                .clone()
        } else {
            path.to_owned()
        };
        let payload = call("resource", &["bundle", &path]).map_err(|e| match e.as_str() {
            "INVALID_PLUGIN_MANIFEST" => {
                "지원하는 선언 파일 이름과 플러그인 폴더 안의 상대 경로를 확인하세요.".to_owned()
            }
            _ => e,
        })?;
        let mut lines = payload.lines();
        let digest = lines
            .next()
            .filter(|d| d.len() == 64 && d.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or(ERR)?;
        self.read_found(lines)?;
        self.bundle = Some((path, digest.into()));
        Ok(())
    }
    fn read_found<'a>(&mut self, lines: impl Iterator<Item = &'a str>) -> Reply<()> {
        let mut found = Vec::new();
        self.partial = false;
        for line in lines {
            if line == "PARTIAL" {
                self.partial = true;
                continue;
            }
            let mut fields = line.split('\t');
            let kind = index(fields.next().ok_or(ERR)?)?;
            let label = fields.next().ok_or(ERR)?.to_string();
            let key = fields.next().ok_or(ERR)?.to_string();
            let path = fields.next().ok_or(ERR)?.to_string();
            if fields.next().is_some() || found.len() == 256 {
                return Err(ERR.into());
            }
            found.push(Found {
                kind,
                label,
                key,
                path,
            });
        }
        self.manifests = None;
        self.discovery = Some(found);
        self.registering = false;
        self.preview = None;
        Ok(())
    }
    fn load(&mut self) -> Reply<()> {
        *self = Self::default();
        for line in call("resource", &["list"])?.lines().take(128) {
            let v = line.split('\t').collect::<Vec<_>>();
            let [kind, name, hash, status] = v.as_slice() else {
                return Err(ERR.into());
            };
            let key = format!("{name}@{hash}");
            if !graph::approved(&key) {
                return Err(ERR.into());
            }
            self.list.push(Item {
                kind: index(kind)?,
                key,
                approved: matches!(*status, "approved" | "inspect-only" | "approval-required"),
                inspect_only: *status == "inspect-only",
                disabled: *status == "disabled",
            });
        }
        Ok(())
    }
}
impl State {
    fn unbind_list(&self) -> Vec<(String, String)> {
        let mut all = vec![];
        for (i, n) in self.draft.nodes.iter().enumerate() {
            for (j, items) in n.refs.iter().enumerate() {
                for (k, key) in items.iter().enumerate() {
                    all.push((
                        format!("{} · {}", n.name, caption(j, key)),
                        format!("{i},{j},{k}"),
                    ));
                    if all.len() >= 500 {
                        return all;
                    }
                }
            }
        }
        all
    }
    pub(super) fn material_page(&self) -> Page {
        let m = &self.materials;
        if let Some(q) = m.version_page() {
            return q;
        }
        if let Some(p) = &m.preview {
            let mut q = Page::new(
                "자료 검토",
                format!(
                    "{}\n{}\n{}\n\n{}",
                    caption(p.kind, &p.key),
                    p.path,
                    p.key,
                    p.text
                ),
            );
            if !p.path.is_empty() {
                if let Some((manifest, digest)) = &m.bundle {
                    q.body = format!(
                        "{} · {manifest}\n{digest}\n\n{}",
                        label("플러그인 선언"),
                        q.body
                    );
                }
                q.confirm(
                    "승인 · 등록",
                    "res.save",
                    "이 파일의 표시된 버전을 로컬 자료 목록에 등록할까요? 훅을 등록해도 자동으로 실행되지 않습니다.",
                );
            } else if m.list.get(m.selected).is_some_and(|i| i.disabled) {
                q.confirm("사용 재개","res.enable","원본과 선언이 동일한지 확인하고 기존 노드 연결에서 이 자료를 다시 사용하도록 허용할까요? 훅은 자동 실행되지 않습니다.");
            } else {
                q.confirm("사용 중지","res.disable","이 자료의 다음 사용을 모든 노드에서 중지할까요? 기존 연결과 이미 전달된 작업 내용은 유지됩니다.");
            }
            q.btn("자료 목록", "res.list");
            if m.discovery.is_some() {
                q.btn("발견한 자료", "res.found");
            }
            return q;
        }
        if let Some(manifests) = &m.manifests {
            let mut q = Page::new(
                "플러그인 관리",
                format!(
                    "선언 파일 {}개{}\n\n검토할 플러그인을 선택하거나 선언 파일의 절대 경로를 입력하세요. 포함된 스킬·명령 문서·에이전트·컨텍스트·훅을 하나씩 검토하고 등록합니다.\n\n설치, 외부 통신, 코드 로드는 수행하지 않습니다. 등록한 기능은 자료 목록 → 내용 보기에서 각각 사용을 중지할 수 있습니다.",
                    manifests.len(),
                    if m.partial {
                        " · 일부만 표시"
                    } else {
                        ""
                    }
                ),
            );
            if english() {
                q.body = format!(
                    "{} manifests{}\n\nSelect a plugin or enter the absolute path to its manifest. Review each skill, agent, command, reference and hook before registering it. Discovery uses local files only.\n\nTo disable a resource, choose Resource list → View content → Disable.",
                    manifests.len(),
                    if m.partial { " · Partial results" } else { "" }
                );
            }
            let mut choices = vec![("직접 입력".into(), "-".into())];
            choices.extend(
                manifests
                    .iter()
                    .enumerate()
                    .map(|(i, (label, _))| (label.clone(), i.to_string())),
            );
            q.choice(
                "선언 파일",
                if manifests.is_empty() { "-" } else { "0" },
                &choices,
            );
            q.entry("직접 입력 · plugin.json 등", 'e', "");
            q.btn("포함 자료 보기", "res.bundle");
            q.btn("다시 찾기", "res.bundles");
            q.btn("자료 목록", "res.list");
            return q;
        }
        if let Some(found) = &m.discovery {
            let mut q = Page::new(
                "설치된 자료 찾기",
                format!(
                    "{}개 발견{} · 개인 폴더, 프로젝트, 플러그인에서 찾은 자료입니다.\n에이전트·명령 문서는 로컬 참조용입니다. 설정 JSON은 훅만 열람합니다. 검색만으로 코드를 실행하지 않습니다.",
                    found.len(),
                    if m.partial {
                        " · 일부만 표시"
                    } else {
                        ""
                    }
                ),
            );
            if english() {
                q.body = format!(
                    "{} files{} · Found in your local user, project and plugin folders. Agent and command documents are local references. Only hook sections of settings files can be viewed.",
                    found.len(),
                    if m.partial { " · Partial results" } else { "" }
                );
            }
            if let Some((path, digest)) = &m.bundle {
                q.body = format!(
                    "플러그인 · {path}\n선언 {digest}\n\n검토 가능한 자료 {}개{}\n명령과 에이전트 문서는 로컬 참조용입니다. 코드를 실행하는 선언과 원격 연결은 포함하지 않습니다.",
                    found.len(),
                    if m.partial {
                        " · 일부만 표시"
                    } else {
                        ""
                    }
                );
                if english() {
                    q.body = format!(
                        "Plugin · {path}\nManifest {digest}\n\n{} available resources{}\nAgent and command documents serve as local references. Inline commands and remote connections are ignored.",
                        found.len(),
                        if m.partial { " · Partial results" } else { "" }
                    )
                }
                q.btn("플러그인 관리", "res.bundles");
            }
            if !found.is_empty() {
                q.choice(
                    "자료 · 위치",
                    "0",
                    &found
                        .iter()
                        .enumerate()
                        .map(|(i, item)| {
                            (
                                format!(
                                    "{} · {}  /  {}",
                                    if item.kind == 2
                                        && item.path.to_ascii_lowercase().ends_with(".json")
                                    {
                                        label("훅 설정 · 열람 전용")
                                    } else {
                                        label(LABELS[item.kind])
                                    },
                                    item.key,
                                    label(&item.label)
                                ),
                                i.to_string(),
                            )
                        })
                        .collect::<Vec<_>>(),
                );
                q.entry("별도 등록 이름 · 비워 두면 원래 이름 사용", 'e', "");
                q.btn("내용 확인", "res.found_preview");
            }
            q.btn("다시 찾기", "res.discover");
            q.btn(
                if english() {
                    "Search roots"
                } else {
                    "검색 폴더"
                },
                "res.roots",
            );
            q.btn("자료 목록", "res.list");
            return q;
        }
        if m.registering {
            let mut q = Page::new(
                "새 자료 검토",
                "파일의 전체 경로를 직접 입력하세요. 스킬과 컨텍스트는 로컬 전용 AI 노드에서만 사용합니다. 훅 내용은 모델에 보내지 않습니다. 스크립트는 노드에 연결하고 PC에서 별도 승인해야 실행됩니다.",
            );
            if english() {
                q.body="Enter the full file path. Only local model nodes receive skills and context. Hooks must be reviewed and approved on the PC before each execution.".into()
            }
            q.choice(
                "종류",
                "skill",
                &MATERIALS
                    .iter()
                    .enumerate()
                    .map(|(i, k)| (LABELS[i].into(), k.to_string()))
                    .collect::<Vec<_>>(),
            );
            q.entry("등록 이름", 'e', "");
            q.entry("절대 경로", 'e', "");
            q.btn("내용 확인", "res.inspect");
            q.btn("취소", "res.list");
            return q;
        }
        let roles = self
            .draft
            .nodes
            .iter()
            .enumerate()
            .filter(|(i, _)| (0..3).any(|kind| self.draft.can_bind_material(*i, kind)))
            .map(|(i, n)| {
                (
                    format!("{} · {}   {}", n.name, n.provider, self.draft.node_id(i)),
                    i.to_string(),
                )
            })
            .collect::<Vec<_>>();
        let refs = self.unbind_list();
        let mut q = Page::new(
            "스킬 · 컨텍스트 · 훅",
            format!(
                "{}\n\n선택한 파일의 내용을 승인한 뒤 AI 노드에 연결하세요. 원본이 바뀌면 재등록해야 합니다. 연결한 스크립트는 개입 · 관리의 세션 · Git · 훅에서 실행합니다. 설정 JSON은 열람 전용입니다.\n\n등록 {}개  ·  연결 {}개\n{}",
                if self.draft.local_only {
                    "로컬 전용 · Ollama / LM Studio"
                } else {
                    "혼합 팀에서는 Ollama·LM Studio 역할 또는 해당 역할의 설정에 연결하세요. 외부 역할에는 등록 자료를 보내지 않습니다. 전부 로컬이면 로컬 전용을 켜세요."
                },
                m.list.len(),
                refs.len(),
                refs.iter()
                    .map(|(v, _)| v.as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
        );
        if english() {
            q.body = format!(
                "{}\n\nReview and register a file, then bind it to a local AI node. Changes require reapproval. Scripts require separate approval in Sessions · Git · Hooks. Hook configuration is read-only.\n\n{} registered  ·  {} bindings\n{}",
                if self.draft.local_only {
                    "Local only · Ollama / LM Studio"
                } else {
                    "In a mixed team bind only to Ollama, LM Studio or their settings. External roles do not receive registered materials. Enable local only for fully local teams."
                },
                m.list.len(),
                refs.len(),
                refs.iter()
                    .map(|(name, _)| name.as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            )
        }
        q.btn("설치된 자료 찾기", "res.discover");
        q.btn("플러그인 관리", "res.bundles");
        q.btn("새 자료", "res.new");
        if !m.list.is_empty() {
            q.choice(
                "등록 자료",
                &m.selected.to_string(),
                &m.list
                    .iter()
                    .enumerate()
                    .map(|(i, item)| {
                        (
                            format!(
                                "{}{}",
                                caption(item.kind, &item.key),
                                if item.disabled {
                                    label(" · 사용 중지")
                                } else if !item.approved {
                                    label(" · 재검토 필요")
                                } else if item.inspect_only {
                                    label(" · 설정 열람 전용")
                                } else {
                                    ""
                                }
                            ),
                            i.to_string(),
                        )
                    })
                    .collect::<Vec<_>>(),
            );
            q.btn("내용 보기", "res.show");
            if m.list.iter().any(|item| item.kind == 0) {
                q.btn(
                    if english() {
                        "Skill versions"
                    } else {
                        "스킬 버전 비교"
                    },
                    "res.versions",
                );
            }
            if !roles.is_empty() {
                q.choice(
                    "연결할 노드",
                    &self
                        .selection
                        .first()
                        .filter(|i| roles.iter().any(|r| r.1 == i.to_string()))
                        .map(usize::to_string)
                        .unwrap_or_else(|| roles[0].1.clone()),
                    &roles,
                );
                q.confirm("노드에 연결","res.bind","검토한 버전을 이 노드에 연결할까요? 스킬과 컨텍스트는 로컬 모델의 작업 내용에 포함됩니다.");
            }
            q.confirm("등록 삭제","res.remove","이 PC의 등록을 삭제할까요? 이 자료를 사용하는 워크플로우는 연결을 갱신해야 합니다. 원본 파일은 유지됩니다.");
        }
        if !refs.is_empty() {
            q.choice("해제할 연결", "", &refs);
            q.btn("연결 해제", "res.detach");
        }
        if self.draft.local_only {
            q.btn("로컬 전용 끄기", "res.off");
        } else {
            q.btn("로컬 전용 켜기", "res.on");
        }
        q.btn("새로고침", "res.list");
        q.btn("캔버스", "home");
        q
    }
    pub(super) fn material_action(&mut self, cmd: &str, args: &[String]) -> Reply<()> {
        let field = |i: usize| args.get(i).map(|s| s.trim()).ok_or(ERR);
        match cmd {
            "res.list" => {
                self.screen = Screen::Materials;
                self.materials.load()?;
            }
            "res.new" => self.materials.registering = true,
            "res.bundles" => self.materials.bundles(&self.project.dir)?,
            "res.bundle" => self.materials.open_bundle(field(0)?, field(1)?)?,
            "res.enable" | "res.disable" => {
                let p = self
                    .materials
                    .preview
                    .as_ref()
                    .filter(|p| p.path.is_empty())
                    .ok_or(ERR)?;
                call(
                    "resource",
                    &[
                        if cmd == "res.enable" {
                            "enable"
                        } else {
                            "disable"
                        },
                        MATERIALS[p.kind],
                        &p.key,
                    ],
                )?;
                let key = p.key.clone();
                let kind = p.kind;
                self.materials.load()?;
                self.materials.selected = self
                    .materials
                    .list
                    .iter()
                    .position(|i| i.kind == kind && i.key == key)
                    .ok_or(ERR)?;
            }
            "res.discover" => {
                self.materials.roots = None;
                self.materials.discover(&self.project.dir)?;
            }
            "res.versions"
            | "res.version-select"
            | "res.roots"
            | "res.root-add"
            | "res.root-remove"
            | "res.approve-current"
            | "res.restore" => self.materials.version_action(cmd, args)?,
            "res.found" if self.materials.discovery.is_some() => self.materials.preview = None,
            "res.inspect" | "res.found_preview" => {
                let (kind, name, path) = if cmd == "res.found_preview" {
                    let i = field(0)?.parse::<usize>().map_err(|_| ERR)?;
                    let item = self
                        .materials
                        .discovery
                        .as_ref()
                        .and_then(|list| list.get(i))
                        .ok_or(ERR)?;
                    let key = if field(1)?.is_empty() {
                        item.key.clone()
                    } else {
                        field(1)?.to_owned()
                    };
                    (item.kind, key, item.path.clone())
                } else {
                    (
                        index(field(0)?)?,
                        field(1)?.to_owned(),
                        field(2)?.to_owned(),
                    )
                };
                let payload = call("resource", &["inspect", &path]).map_err(|e| {
                    if e == "NO_HOOKS" {
                        "이 설정 파일에 등록된 훅이 없습니다.".to_owned()
                    } else {
                        e
                    }
                })?;
                let (hash, text) = payload.split_once('\n').ok_or(ERR)?;
                let key = format!("{name}@{hash}");
                if !graph::approved(&key) || text.contains('\0') {
                    return Err(ERR.into());
                }
                self.materials.preview = Some(Preview {
                    kind,
                    name,
                    path,
                    key,
                    text: text.into(),
                });
            }
            "res.save" => {
                let p = self
                    .materials
                    .preview
                    .as_ref()
                    .filter(|p| !p.path.is_empty())
                    .ok_or(ERR)?;
                let (_, hash) = p.key.split_once('@').ok_or(ERR)?;
                let key = if let Some((manifest, version)) = &self.materials.bundle {
                    call(
                        "resource",
                        &[
                            "plugin-add",
                            MATERIALS[p.kind],
                            &p.name,
                            &p.path,
                            hash,
                            manifest,
                            version,
                        ],
                    )?
                } else {
                    call(
                        "resource",
                        &["add", MATERIALS[p.kind], &p.name, &p.path, hash],
                    )?
                };
                let kind = p.kind;
                self.materials.load()?;
                self.materials.selected = self
                    .materials
                    .list
                    .iter()
                    .position(|i| i.kind == kind && i.key == key)
                    .ok_or(ERR)?;
            }
            "res.show" | "res.remove" | "res.bind" => {
                self.materials.selected = field(0)?.parse::<usize>().map_err(|_| ERR)?;
                let item = self
                    .materials
                    .list
                    .get(self.materials.selected)
                    .ok_or(ERR)?;
                let (name, _) = item.key.split_once('@').ok_or(ERR)?;
                let kind = item.kind;
                if cmd == "res.remove" {
                    call("resource", &["remove", MATERIALS[kind], name])?;
                    self.materials.load()?;
                } else {
                    if item.disabled && cmd == "res.bind" {
                        return Err(
                            "사용 중인 자료만 연결할 수 있습니다. 내용 보기에서 사용을 재개하세요."
                                .into(),
                        );
                    }
                    let text = call(
                        "resource",
                        &[
                            if cmd == "res.show" { "audit" } else { "show" },
                            MATERIALS[kind],
                            &item.key,
                        ],
                    )?;
                    if cmd == "res.show" {
                        self.materials.preview = Some(Preview {
                            kind,
                            name: name.into(),
                            path: String::new(),
                            key: item.key.clone(),
                            text,
                        });
                    } else {
                        if item.inspect_only {
                            return Err("설정 JSON은 열람 전용입니다. 실행하려면 훅 스크립트 파일 자체를 검토하고 등록하세요.".into());
                        }
                        if kind != 2 && text.len() >= 16_384 {
                            return Err("이 자료만으로 로컬 요청 한도 16 KiB를 초과합니다. 필요한 부분을 별도 파일로 등록하세요.".into());
                        }
                        let i = field(1)?.parse::<usize>().map_err(|_| ERR)?;
                        if !self.draft.can_bind_material(i, kind) {
                            return Err("외부 역할이 상속할 수 있는 설정입니다. 로컬 역할에 직접 연결하거나 설정 연결을 분리하세요.".into());
                        }
                        let mut next = self.draft.clone();
                        let refs = &mut next.nodes.get_mut(i).ok_or(ERR)?.refs[kind];
                        if refs.contains(&item.key) {
                            return Err("이 노드에는 이미 같은 버전이 연결되어 있습니다.".into());
                        }
                        refs.push(item.key.clone());
                        if let Some(detail) = next.nodes[i].detail.as_object_mut() {
                            detail.remove("snapshot");
                        }
                        self.change(next)?;
                        self.selection = vec![i];
                    }
                }
            }
            "res.detach" => {
                let key = args.last().ok_or(ERR)?;
                if !self.unbind_list().iter().any(|(_, k)| k == key) {
                    return Err(ERR.into());
                }
                let values = key
                    .split(',')
                    .map(str::parse::<usize>)
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| ERR)?;
                let [i, j, k] = values[..] else {
                    return Err(ERR.into());
                };
                let mut next = self.draft.clone();
                next.nodes[i].refs[j].remove(k);
                if let Some(detail) = next.nodes[i].detail.as_object_mut() {
                    detail.remove("snapshot");
                }
                self.change(next)?;
            }
            "res.on" | "res.off" => {
                let mut next = self.draft.clone();
                next.local_only = cmd == "res.on";
                self.change(next)?;
            }
            _ => return Err(ERR.into()),
        }
        Ok(())
    }
}
