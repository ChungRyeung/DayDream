[Web v1.0.0 guide](https://github.com/ChungRyeung/DayDream/blob/web/README.en.md) · [Current Windows guide](../README.en.md) · This archive describes the web and transitional builds.

<p align="center">
  <img src="../web/daydream.svg" width="96" height="96" alt="DayDream" />
</p>

<h1 align="center">DayDream</h1>

<p align="center"><a href="legacy.md">한국어</a> · <strong>English</strong> · <a href="migration/m9/changes.md#release-notes">What's new in v1.1.0</a></p>
<p align="center">A Windows workspace for coding with multiple AI agents, from the first plan to the final review.</p>
<p align="center"><a href="https://github.com/ChungRyeung/DayDream/releases/tag/v1.0.0">Windows x64 download</a> · <a href="#installation">Installation</a> · <a href="#your-first-workflow">First workflow</a> · <a href="../SECURITY.md">Security</a> · <a href="../LICENSE">License</a></p>

**Suppose your checkout charges shipping once per item.** Ask a local model to plan the fix, have Codex change the calculation, and let Claude Code write the regression tests. Your PC runs the tests, Codex reviews the changes, and you decide whether to apply them to the project.

## v1.6.0 · Native Windows x64

[Scope and screenshots](../migration/native/PARITY-1.6.md) · [Instructions](../migration/native/portable.md#english) · [Build](../migration/native/README.md)

![DayDream 1.6 canvas](../docs/screenshots/native-canvas-16.png)

Extract the entire local ZIP and start **DayDream.exe**. Open a folder, create a workflow and review it before launch. Drag connections in either direction. Shift-drag selects nodes and Ctrl+D copies their internal wiring. The [live view](../docs/screenshots/native-live-16.png) keeps waiting roles beside participating terminals when space allows. This build adds skill discovery with explicit review, project budgets for direct APIs, multi-case regression checks and batch moves of selected files.

**Explore 1.6** · [Usage dashboard](../docs/screenshots/native-usage-16.png) · [PC resources](../docs/screenshots/native-resources-16.png) · [Live CLI](../docs/screenshots/native-ollama-16.png) · [Previous 1.5 notes](../migration/native/PARITY-1.5.md)

Zoom into live workflows, inspect port labels and follow roles across the graph and terminals. Seven dashboard tabs cover usage, account limits and PC resources. Optional per-run cost plans exclude unmetered interactive terminals. PC users can preview, approve and undo case-only renames, moves and selected binary changes. See [PC control restrictions](../native/host/REMOTE.md).

> **v1.4.0 · Previous native Windows x64 transition build**
>
> [Native canvas](../docs/screenshots/native-canvas-14.png) · [Light editor](../docs/screenshots/native-light-14.png) · [Live branch selection](../docs/screenshots/native-live-14.png)
>
> Build branches, parallel teams, bounded retries, candidate evaluation and reusable subflows on the canvas. Follow the live team and its terminals, review changes by file and undo selected changes. [Native scope and known differences](../migration/native/PARITY-1.4.md)
>
> Extract the locally built `DayDream-1.4.0-native-windows-x64.zip` and run **DayDream.exe**. The desktop, HTTP service, workflow coordinator and ConPTY transport run without Node.js. AI tools and test runners are separate. The native build adds live routing, bounded loops, candidate comparison, usage charts, session continuation, Git imports, approved hooks, post-apply checks and mobile bot controls. [Workflow example](../native/host/WORKFLOW.md) · [Remote guide](../native/host/REMOTE.md) · [Scope and instructions](../migration/native/portable.md#english) · [Build and tests](../migration/native/README.md)

> **v1.1.0 · Previous Windows x64 compatibility package**
> Start `DayDream.exe` to open a project and edit a draft. Choose **전체 작업실** to verify and activate an existing profile, then use the participating terminals, approvals, recovery, phones and automation. The offline desktop runs in Rust. The full workbench uses the included Node adapter. [Quick start and migration](../migration/m9/windows.md#english) · [Release notes](../migration/m9/changes.md#release-notes)

<details><summary>Earlier previews · M5–M8</summary>

> **M8 · Windows preview with mobile controls and automation** — Start `DayDream-M8.cmd` and open **Alt+1 → 모바일 · 자동화** to share the selected run, view schedules or manage bots. Paired devices can answer questions, review eligible changes, approve and undo groups. Direct terminal input stays on the PC. Use `DayDream-M8.cmd tui` and `DayDream-M8.cmd web` for the same profile. Remote access is off by default and needs your own HTTPS proxy. [Quick start](../migration/m8/windows.md) · [Scope](../migration/m8/README.md)

> **M7 · Windows approval and recovery preview** — Launch `DayDream-M7.cmd` and select a project copy under `%LOCALAPPDATA%\DayDream-M7\projects`. Follow the canvas and participating terminal, then open **Alt+1 → 승인 · 파일 · 복구**. Approval writes real files to that copy after backup verification. Reopen the run receipt to undo selected groups or recover an interruption. The regular profile stays separate. [Start and return](../migration/m7/windows.md) · [Scope](../migration/m7/README.md)

> **M6 · Isolated Rust engine** — Start `DayDream-M6.cmd` with a separate project copy in `%LOCALAPPDATA%\DayDream-M6\projects`. The new engine controls workflow dispatch, retries, child processes and participating terminals. You can run checks and review changes. Original writes and Undo are locked until the next migration phase. Use `DayDream-M6.cmd web` for the same run. [Start guide](../migration/m6/windows.md) · [Scope](../migration/m6/README.md)

> **Windows M5 transition build** · Extract the entire transition ZIP and open `DayDream-Native.cmd`. Edit a graph, inspect a swarm, detach a live terminal with F11, type in the main window, review changes, approve, apply and undo. A local Node.js 26.13+ x64 daemon in the 26.x series owns execution and backups. Use **Home (작업실) → 웹 버전으로 복귀** to transfer a live terminal, or open `DayDream-Web.cmd` to return to the same daemon. The original v1.0.0 ZIP predates this build. [Windows guide](../migration/m5/windows.md) · [Scope and limits](../migration/m5/README.md) · [Build from source](../native/README.md)
>
> **Alt+7** opens the resource dashboard in native and web Studio. Inspect queues and limits, then follow a role back to its run. Use the native window to change limits. The Rust helper compares shared rules against the existing engine before each result is accepted.

![Split view showing the selected implementation node on the left, its highlighted Codex terminal in the center, and the shipping policy on the right](../docs/screenshots/live-split.png)

Select a node to find its terminal, or select a terminal to jump back to the node. The project panel keeps the team’s decision in view — charge shipping once per order. [Open the full-size screenshot](../docs/screenshots/live-split.png)

</details>

> **Windows x64 · Personal, non-commercial use only.** Redistribution, hosting for others, organizational use, and commercial use require prior written permission. The screenshots show v0.16.0 with simulated responses and usage. The download link opens Web v1.0.0.

### Previous v1.0.0 source installation

Compare settings across selected nodes and open the matching CLI attempt from a usage record. When rerunning a workflow that is awaiting approval, choose whether to keep the original review open.

Run `.\install-daydream.cmd --check` in the extracted folder for a dependency report. Run `.\install-daydream.cmd` for a per-user installation with Start menu shortcuts or use the existing `.\setup.cmd` in place. The installer needs the prerequisites listed below.

1. Press **Ctrl+K** and search for **English**. Primary controls and common errors are available in English. Some advanced messages and the linked guides remain in Korean. The examples below include Korean labels.
2. Open **Workspace** with **Alt+1**, select a project, and pin its workflow version. Review role assignments and forecasts with **Alt+6**. Changes to a model assignment apply to the draft.
3. Open **Team** from the command palette to see the canvas and participating terminals together. Follow handoffs, pin a role or float a terminal inside the app. When adopting a response, inspect the detected JSON candidate before accepting it. Applying changes still requires a separate review.
4. Save the panel layout in the command palette. Remember the run and role separately in the workspace. Use **Bots** to queue work under a goal and review recurring jobs. On mobile, select **EN** to follow shared roles, reported tokens, checks and approvals.

See the [desktop guide](../docs/desktop-24.md), [usage notes](../docs/usage-planning.md) and [Windows setup guide](../docs/windows-install.md).

The [v1.0.0 release notes](../docs/release-candidate.md#english) covers live CLI selection, canvas group editing, partial Undo, phone receipts and Windows version switching. See [acceptance status](../docs/v1-readiness.md#english-summary) for outstanding hardware and provider checks and the [v2.4 design comparison in Korean](../docs/design-gap-review.md) for implementation priorities.

| I want to… | Start here |
|---|---|
| Assign coding and test writing to different models | [Connect models](#connect-models) → [Fix the shipping bug](#your-first-workflow) |
| Step in during a run | [Canvas and live terminals](#canvas-and-live-terminals) |
| See who assigned each task | [Swarms and delegation](#swarms-and-delegation) |
| Carry decisions forward or retry part of a run | [Project context](#project-context) |
| Review a diff, apply it, or restore files | [Checks, approval, and Undo](#checks-approval-and-undo) |
| Find a slow or expensive call | [Usage and costs](#usage-and-costs) |
| Schedule reviews and answer questions away from the PC | [Bots and automation](#bots-and-automation) · [Review from your phone](#review-from-your-phone) |

## Installation

Clone the **web** branch or extract the [Windows x64 source ZIP](https://github.com/ChungRyeung/DayDream/releases/tag/v1.0.0) to a regular NTFS folder on a trusted PC. The source package requires a one-time setup.

| Requirement | Supported setup |
| --- | --- |
| Node.js | Windows x64, 26.13.0 or later in the 26.x series, with built-in `node:sqlite` |
| Package manager | pnpm 11.25.0 |
| System tools | Git for Windows in its default location, 64-bit PowerShell, and `csc.exe` from .NET Framework 4.x |
| AI connections | An official CLI signed in to your own account or a local model server. Supply your own accounts and model files. |

Run these commands in PowerShell from the DayDream folder.

~~~powershell
.\setup.cmd --check
.\setup.cmd
.\daydream.cmd ui
~~~

The first command checks prerequisites. The second installs the locked dependencies, checks TypeScript, and runs connection diagnostics. Official CLIs may check authentication or retrieve model lists during diagnostics.

For later launches, double-click **DayDream** or `daydream.cmd` in the installation folder.

| Shortcut | PowerShell command |
|---|---|
| Explore a multi-level swarm draft without calling a model | `.\daydream.cmd ui --swarm` |
| Check account limits and local activity | `.\daydream.cmd ui --usage` |
| Open the terminal dashboard | `.\daydream.cmd tui` |
| Stop the daemon after finishing your work | `.\daydream.cmd down` |

## Connect models

In **Focus view** (집중 화면), open **Assign roles → Check connections** (역할 배정 → 연결 확인). On the canvas, select an agent and choose **Find model** (모델 찾기) to change that role’s model.

| Connection | What to prepare |
|---|---|
| Codex and Claude Code | Sign in to each official CLI on your PC. Supported logins let you start work on your own PC without a separate API key, subject to your account permissions and provider terms. |
| Ollama and LM Studio | Start the local server and select an available model. The sample uses Ollama with `gemma4:12b`. Change each role if you use another model. |
| Gemini CLI | Automated roles require an eligible organizational connection. Personal accounts can [import assignments manually](#swarms-and-delegation). |
| [Optional paid APIs](../docs/guide.md#선택형-프론티어-api) | Off by default. PC requests require separate credentials and billing consent. [Paid canvas roles](../docs/merge-paid.md) also require explicit enablement, a cost plan, and per-request approval. |

To work locally, choose **Local Gemma team** (Gemma 로컬 협업), check every agent’s model, and select **Allow local models only** (로컬 모델만 허용). Keep credentials out of prompts, project files, and source control. [Model selection](../docs/guide.md#모델-고르기)

## Your first workflow

### Fix the shipping bug

Copy the entire `templates\금액 계산` folder to a separate location. The [calculation](../templates/금액%20계산/total.mjs) adds shipping to each item. Three items at 10 each, plus shipping of 3, come to **39**. The [existing test](../templates/금액%20계산/total.test.mjs) expects **33**.

1. Open **Workflow canvas → New workflow** (워크플로우 캔버스 → 새 흐름). Pick **Three AI agents** (세 AI 협업) or **Local Gemma team** (Gemma 로컬 협업).
2. Select **Working folder** (작업 폴더), enter the path to your copy, and select **Check folder** (폴더 확인). Assign `total.mjs` as the source file and `total.test.mjs` as the test file.
3. Paste the request below into **Request** (요청). Start with **Proposal only** (제안만 받기) to keep the original files unchanged.

> Charge shipping once per order. Preserve the function name and argument order. Make the existing single-item and multi-item tests pass. Add a test that expects 85 for four items at 20 each with a shipping fee of 5.

![Proposal-only workflow connecting the request and project files to planning, implementation, test writing, checks, and review](../docs/canvas.png)

The **Three AI agents** template gives Codex two separate roles.

| Stage | Default owner | Output |
|---|---|---|
| Plan (계획) | Ollama · Gemma | The calculation to change and cases to check |
| Implement (구현) | Codex | Proposed edits to `total.mjs` |
| Write tests (테스트) | Claude Code | A regression test for the shipping rule |
| Check (검사) | Your PC | Test results from a working copy with the proposed changes |
| Review (리뷰) | Codex | Findings and a verdict on the changes |

4. The template already connects the nodes. To change a connection, drag between ports or use **Wiring** (배선). Check **Proposed changes → Reference changes** (변경안 → 참고 변경) if the test writer should see the implementation.
5. Open **Execution plan** (실행 계획) to see the order and estimated calls. In **Run review** (실행 검토), check which files, instructions, skills, and hooks each role receives. Select **Participating CLI** (참여 CLI) for any role you want to operate yourself.
6. Choose **Confirm and run** (확인하고 실행). Review any request to run checks. Inspect the calculation in **Changes** (변경) and test results under **History and checks** (기록·검사).

For a quicker start, choose **Focus view → Implementation + tests** (집중 화면 → 구현 + 테스트). This runs implementation and test writing in parallel after planning. Switch to the canvas to control the order or share results between roles.

<details>
<summary><strong>Troubleshoot your first run</strong></summary>

| Symptom | First thing to check |
|---|---|
| No local models appear | Check that the server is running and the model is installed or loaded. Run `.\daydream.cmd doctor --local-only` to check both local servers. |
| A node blocks the start | Look in **Execution plan** (실행 계획) for an unconnected port or missing write permission. If **Allow local models only** is on, every role needs a local model. |
| The CLI has replied but the next node is waiting | Select the response JSON and finish **Accept result** (결과 채택). Look under **History and checks** (기록·검사) for a pending check request. |
| The files still look the same | **Proposal only** preserves the originals. See [how to apply changes](#checks-approval-and-undo). |

</details>

## Canvas and live terminals

Select only the implementation role under **Participating CLI** (참여 CLI) during run review. DayDream waits for your input when that role’s turn arrives. Other roles run automatically. Choose **Split view** (CLI 분할) to follow the workflow alongside the terminals.

![The run review picker with only the Codex implementation role checked for manual participation](../docs/screenshots/cli-picker.png)

1. Select **Implementation** (구현) to highlight its terminal. Select a terminal title to locate its node.
2. Choose **Open CLI → Insert task** (CLI 열기 → 작업 넣기). Check the account and make sure you are at the normal input prompt. Review or edit the instructions and press Enter yourself.
3. Select a complete JSON object in the response. Choose **Accept result** (결과 채택) to inspect it and pass the accepted proposal to the next step. For a review role, use **Review feedback** (의견 검토). An independent review follows.
4. To step away, choose **Keep CLI for 5 minutes** (CLI 유지 · 5분). Use **Reconnect saved CLI** (보관한 CLI 다시 연결) in the same tab to resume. Time limits continue to run.

| View | Effect on the workflow |
|---|---|
| Participating CLI (참여 CLI) | You control the assigned role. Sending the request, accepting the response, and approving file changes are separate actions. |
| Run input and output (실행 입출력) | Follow the progress an automatic role reports. **Switch to CLI** (CLI 전환) discards the in-progress response and starts a new attempt. Both attempts can count toward usage. |
| Independent CLI (독립 CLI) | Experiment in a separate temporary folder. The output stays outside the workflow. |

To ask a teammate before the next assignment, open **Collaboration → Pause** (협업 흐름 → 일시정지) in Live Studio. Calls already in progress continue. Choose **Ask a teammate** (동료에게 질문 · 추가 업무 제안), then **Import as draft → Register instruction → Resume assignments** (지시 초안으로 가져오기 → 지시 등록 → 배정 재개). Asking for advice uses a separate call.

[Live controls](../docs/live.md) · [Sessions and handoffs](../docs/session-extensions.md) · [Shared instructions](../docs/collaboration-controls.md)

## Swarms and delegation

Open `.\daydream.cmd ui --swarm` to explore a draft without calling a model. The compact tree shows the team structure while you work on one part of the canvas.

![Gemini delegates to a Claude Code implementation lead and a Codex test lead, with a separate Codex reviewer receiving both results](../docs/screenshots/swarm.png)

A crown marks a planner. Solid lines show assignments and dotted lines show prerequisites. The **2** on the reviewer means it waits for both implementation and test results. Expand `+N` to reveal more roles. During a run, select a role to find its node and participating view.

- **Build a team.** Open **New workflow** (새 흐름) and pick **Codex swarm** (Codex 스웜) or **Gemini swarm** (Gemini 스웜). In a planner, enable **Assign tasks to individual agents** (하위 에이전트별로 업무 배정). Use **Add subagent** (하위 에이전트 추가) to connect 1–8 direct reports, including other planners.
- **Divide the files.** Give one writer `total.mjs` and another `total.test.mjs`. Check recipients in run review. Each role receives its assignment and the data you authorized. A planner cannot add recipients or grant permissions.
- **With a personal Gemini account**, use **Import Gemini assignments** (Gemini 분담표 직접 가져오기) on the top-level node of the single-level Gemini swarm. Try `{"fix":"Correct the total","spec":"Test multi-item orders"}`. Match the keys to the direct child IDs. Importing removes the top-level Gemini node and places each task on its selected child.

### Change the execution order

| Goal | How to configure it |
|---|---|
| Route work using an answer | Choose **Branch review by answer** (답변으로 리뷰 분기). Connect the answer to a condition. The run history explains which path was skipped. |
| Retry a failed check | Set a retry limit in the loop policy and review the expected calls before starting. |
| Compare two proposals | Select competing candidates in **Checks** (검사). Compare the diffs and test results before choosing one. |
| Reuse a workflow | Connect a saved version as a subflow. Check its inputs and outputs in the parent workflow. |

[Delegation](../docs/workbench.md#하네스-간-위임과-스웜) · [Branches and loops](../docs/guide.md#고급-노드와-합류) · [Candidates and merged plans](../docs/workflow-extensions.md) · [Review routing](../docs/review-routing.md)

## Project context

In **Decisions and tasks** (결정·업무), record “One shipping charge per order.” Select **Turn into task** (작업으로) and set “Three items total 33” as the acceptance criterion. Once the prerequisite decision is final, open **Review draft** (초안 검토).

<details>
<summary><strong>See the shipping rule and its dependent task</strong></summary>

![Project panel showing a regression task with an acceptance criterion and the shipping policy as its prerequisite](../docs/screenshots/project-board.png)

</details>

| Resource | What to check |
|---|---|
| Files | In **Working folder → Project search** (작업 폴더 → 프로젝트 검색), search for a file and use **Related** (관련) to find its tests. Check **Selected files only** (담은 파일만) before **Use selected files** (선택한 파일 담기) replaces the draft’s file list. |
| Skills and hooks | Inspect sources and permissions in **Manage skills** (스킬 관리). The optional [order-check skill](../templates/금액%20계산/.agents/skills/order-check/SKILL.md) explains the calculation. The [local-model-only hook](../templates/금액%20계산/.agents/hooks/local-model-only.mjs) blocks calls to external providers. Enable each deliberately. |
| Memory | Project cards stay on the PC. To share a decision with a model, review the content, evidence, recipients, and expiry in **Review pinned memory** (기억 고정 검토), then connect it to the canvas. |
| History | Use **Flow and recovery** (흐름·복구) to trace a reused result back to the original run and role. **Cumulative review** (누적 리뷰) compares changes across runs in the same folder. |

To [rerun part of a workflow](../docs/guide.md#부분-재실행), pick a starting node. If the test writer needs another attempt, open **Rerun review** (재실행 검토) to see whether DayDream can reuse the plan and implementation and which checks and reviews will run again. Changes to inputs or models can affect downstream steps.

[Project search](../docs/project-index.md) · [Canvas files](../docs/canvas-files.md) · [Skills](../docs/guide.md#프로젝트별-스킬-관리) · [Checkpoints](../docs/guide.md#대화-체크포인트와-기억) · [Project panel](../docs/workbench.md)

## Checks, approval, and Undo

**Proposal only** (제안만 받기) removes the approval and application nodes. To write files, start a new run with **Apply after approval** (승인 후 적용) and both nodes connected.

1. Under **Review checks** (검사 내용 검토), inspect the commands before allowing them. A temporary working copy alone cannot isolate test code from your PC or network. Run only commands you trust.
2. In **Review final changes** (최종본 검토), check the target folder, baseline failures, final test results, and file diffs. The example below runs just the two original tests. A one-line fix takes the result from **one pass to two**.
3. If the changes look right, confirm consent and choose **Back up and apply to N files** (백업 후 N개 파일에 적용). Open **Receipt** (영수증) to see the result.

![Final approval dialog showing both original tests passing after moving shipping outside the multiplication in total.mjs](../docs/screenshots/approval.png)

<details>
<summary><strong>Undo a change or recover from an interruption</strong></summary>

Open **Undo** (되돌리기), review the change groups, and choose **Undo selected changes** (선택한 변경 되돌리기). Inspect any conflicts with later edits. If application or recovery stopped partway through, use **Review recovery** (복구 검토) to compare the current files with the backup.

![Undo dialog with the change group for total.mjs selected for restoration](../docs/screenshots/undo.png)

[Test isolation](../docs/validation.md) · [Group recovery](../docs/group-recovery.md) · [Backup retention](../docs/backup-policy.md)

</details>

## Usage and costs

Open **Usage** (사용량) or run `.\daydream.cmd ui --usage`. The top section shows reported account limits and local usage. The lower section shows DayDream activity on this PC. Filtering by project, connection, model, or role leaves account-wide limits unchanged.

![Sample dashboard comparing Codex and Claude Code five-hour and weekly usage with local Ollama tokens and usage trends](../docs/screenshots/dashboard.png)

Here **66%** means Codex has used that share of its five-hour allowance. The weekly limit is separate. Pin a point on the graph and use the arrow keys to compare observations.

| Question | Where to look |
|---|---|
| Which call took the longest? | Compare durations in **Timeline** (타임라인·간트). Select a row to reopen its run. |
| When did token use spike? | Compare models and times in **Token matrix** (토큰 매트릭스). Select a day and hour on the **35-day heatmap** (35일 히트맵) to narrow the list of calls. |
| Which model cost the most? | Expand a connection in **Telemetry** (텔레메트리), sort by cost, and select a model to open its timeline. |

<details>
<summary><strong>See the heatmap and timeline</strong></summary>

![The 35-day heatmap shows hourly token use with a breakdown by provider below](../docs/screenshots/heatmap.png)

![The timeline lists calls by role and model with start times, durations, and token counts](../docs/screenshots/timeline.png)

</details>

- **Codex** may report only a weekly allowance. For Claude Code’s **`/usage`** view, create an empty `claude-usage` folder under the DayDream data directory (default `%LOCALAPPDATA%\ac\claude-usage`). Open Claude Code there yourself and decide whether to trust the folder.
- **Ollama** shows local calls recorded by DayDream. Local runs have no subscription quota.
- **Unreported** (미보고) means unknown. DayDream uses reported costs first and falls back to estimates when you supply unit prices. These can differ from your bill. [Dashboard guide](../docs/workbench.md#사용량-대시보드) · [Budgets](../docs/budget.md)

## Bots and automation

Set up a weekday review of multi-item orders and let your bot ask whether to test free shipping.

1. Choose **New workflow → Local Gemma team** (새 흐름 → Gemma 로컬 협업). Select the project folder and files, then save a version.
2. In **Personal bots → New bot** (개인 봇 → 새 봇), assign the same folder, a reviewer role, skills, and a memory such as “All amounts are in won.” The bot model handles conversation and memory. The saved workflow’s models handle coding and tests.
3. In **Automation → Add automation** (자동화 → 자동화 추가), select the version and a schedule or external event. Use `0 9 * * 1-5` for 9 a.m. on weekdays. Check the next three occurrences, file permissions, daily limits, and memory sharing.
4. Try **Run now** (지금 실행). In **Conversation and tasks → Needs my response** (대화와 업무 → 내 응답 필요), answer questions and open the linked run.

![The order review bot asks whether to add a free-shipping test and waits for an answer](../docs/screenshots/bot.png)

Schedules need the PC daemon running. Bots and automation require verified local models for inference. Applying changes to original files still requires your approval.

[Personal bots](../docs/guide.md#개인-봇과-자동화) · [Triggers and stopping](../docs/guide.md#자동화-조건과-중지) · [GitHub events](../docs/guide.md#github-연결)

## Review from your phone

Remote control is off by default. Save a **regular workflow** (일반 흐름) with a verified local model in every role. Choose a version to share from the PC. After pairing, open that version under **New run** (새 실행) on your phone. **Needs my response** (내 응답 필요) collects questions and check requests. Read the final diff under **Review approval** (승인 검토). If you choose **Back up and apply** (백업 후 적용), the PC writes the files.

<details>
<summary><strong>See the pairing setup on the PC</strong></summary>

![Phone connection settings with remote control off, a Tailscale Serve HTTPS address field, and no registered devices](../docs/screenshots/mobile-setup.png)

Follow the [pairing guide](../docs/guide.md#처음-연결하기) to prepare a private Tailscale network and a dedicated Serve HTTPS address. Open **Connect phone** (휴대폰 연결) on the PC, issue a one-time QR code, and compare the device name and six-digit number. Choose which workflow versions to share separately.

</details>

Phone-initiated inference requires verified local models on the PC. Direct terminal access and work using personal subscription CLIs stay on the PC. **Local only** also blocks device sharing and external events. Never expose PC management ports `8765` or `8768`. [Mobile PWA guide](../docs/guide.md#휴대폰-연결과-모바일-pwa) · [Notifications and revocation](../docs/remote-updates.md)

## Further reading

| Topic | Guides |
|---|---|
| Running and resuming work | [Project setup and runs](../docs/workflow-operations.md) · [Recovery and handoffs](../docs/workflow-continuity.md) · [Revising a plan](../docs/plan-revisions.md) |
| Local models and permissions | [Local tools](../docs/local-turns.md) · [Isolated agents](../docs/managed-tools.md) · [PC controls](../docs/owner-controls.md) |
| Files and data | [File operations](../docs/file-operations.md) · [Project recovery](../docs/project-recovery.md) · [Security](../SECURITY.md) |

Keep profiles, backups, and `%LOCALAPPDATA%\ac` outside repositories and synced folders. Report vulnerabilities privately using the [security guide](../SECURITY.md).

## Upgrading and development

Finish active work and run `.\ac.cmd down` in the old folder before starting the new version. Existing profiles, recipes, `AC_*` variables, and `ac.cmd` remain supported. `live.cmd` opens a separate profile for participating CLI trials.

~~~powershell
pnpm run typecheck
pnpm run test
node tools/release.mjs
~~~

The release script writes a Windows ZIP and SHA-256 checksum to `dist`. DayDream requires a local daemon and filesystem access, so GitHub Pages cannot run it. [Build and release guide](../docs/release.md) · [User guide](../docs/guide.md)

## License

The [DayDream Personal Non-Commercial License 1.0](../LICENSE) permits personal study, hobby projects, backups, and private modifications. Keep the copyright, license, and [third-party notices](../THIRD_PARTY_NOTICES.md). You may share links to the official project. Distributing copies, including free or modified versions, requires prior written permission from the applicable copyright holder. The Korean license text governs.
