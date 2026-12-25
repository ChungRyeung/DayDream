<p align="center">
  <img src="web/daydream.svg" width="104" height="104" alt="DayDream" />
</p>

<h1 align="center">DayDream</h1>
<p align="center">A personal Windows workspace for planning, writing, testing, and reviewing code with multiple AI agents.</p>
<p align="center"><a href="README.md">한국어</a> · <strong>English</strong> · <a href="#installation">Installation</a> · <a href="#your-first-workflow">First workflow</a> · <a href="CHANGELOG.md#english">What's new in v0.16.0</a> · <a href="SECURITY.md">Security</a> · <a href="LICENSE">License</a></p>

![DayDream canvas showing the planning, implementation, test, check, and review steps for a shipping fee calculation](docs/canvas.png)

**Windows x64 · Personal, non-commercial use only.** Redistribution, hosting for others, organizational use, and commercial use require prior written permission. Read the [license](LICENSE) before installing.

DayDream connects the official CLIs you use on your PC with local models. Choose a project folder, give each role access to specific files, and connect the roles on a canvas. Watch the workflow and its participating terminals side by side. You decide whether to apply the changes.

The interface and detailed guides are in Korean. The steps below include the labels to look for.

## Installation

Clone the repository or extract the source ZIP to a regular NTFS folder on a trusted Windows PC.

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

For later launches, double-click **DayDream** or `daydream.cmd` in the installation folder. Use `.\daydream.cmd tui` for the terminal dashboard and `.\daydream.cmd down` to stop the daemon.

## Your first workflow

1. Open **Connections** (연결 상태). Codex and Claude Code can use existing CLI logins without a separate API key. The default Ollama model is `gemma4:12b`. To use another local model, start Ollama or LM Studio and choose a model in **Find model** (모델 찾기).
2. Copy the entire `templates/금액 계산` folder to a separate location. Open **Workflow canvas → New workflow** (워크플로우 캔버스 → 새 흐름). Pick **Three AI agents** (세 AI 협업) or **Local Gemma team** (Gemma 로컬 협업). Select your copy and its two files, [total.mjs](templates/금액%20계산/total.mjs) and [total.test.mjs](templates/금액%20계산/total.test.mjs).
3. Set **Proposal only** (제안만 받기). Ask the team to charge shipping once per order and add a regression test. For a unit price of 20, quantity of 4, and shipping fee of 5, the expected total is 85.
4. In **Run review** (실행 검토), check the models, files and prior outputs each role will receive, skills, hooks, and call limits. Start the run and inspect the proposed diff and test results.

The three-agent template uses Ollama for planning, Codex for implementation, and Claude Code for test writing. The PC runs checks and Codex reviews the result. To change the originals, start a workflow that allows application. **Running checks and applying changes require separate decisions.** After applying a change, use its receipt to inspect recovery and Undo options.

## Work with the agents

Use branches, retries, and reusable subflows to control execution. You can merge plans or compare competing changes before choosing a candidate.

- **Split view** (CLI 분할) links the selected canvas node and its terminal in both directions. Choose **Participating CLI** (참여 CLI) during run review. Open the CLI, inspect the prepared task, and press Enter yourself at the regular prompt. Select the response JSON and choose **Accept result** (결과 채택). Switching an active automatic call to a terminal interrupts it and starts another attempt. Both can count toward usage. [Live controls](docs/live.md)
- **Swarms** let a planner assign individual tasks to 1–8 connected roles, including other planners. Open `.\daydream.cmd ui --swarm` to inspect a multi-level draft without calling a model. Assign separate files to parallel writers. Each child receives its own assignment and the data you authorized. A lead cannot add recipients or grant permissions. [Delegation](docs/workbench.md#하네스-간-위임과-스웜)
- **Project panel** links decisions, questions, and dependent tasks to runs. Trace reused results, compare changes across runs, or return to a role’s CLI. In Live Studio, pause new assignments, ask a teammate for advice, and review a follow-up instruction before resuming. [Project panel](docs/workbench.md) · [Workflow extensions](docs/workflow-extensions.md)

## Usage and costs

Open `.\daydream.cmd ui --usage` to compare reported five-hour and weekly limits with elapsed time. Pin a point and use the arrow keys to move between observations. The timeline, token matrix, and 35-day heatmap show DayDream activity on this PC. Filter by project, provider, model, or role.

Account data depends on what Codex and Claude Code report. For Claude Code’s `/usage` view, create an empty `claude-usage` folder under the DayDream data directory (default `%LOCALAPPDATA%\ac\claude-usage`). Open Claude Code there yourself and decide whether to trust the folder. Ollama shows local activity. Missing values mean unknown, and cost estimates can differ from your bill. [Dashboard guide](docs/workbench.md#사용량-대시보드) · [Budgets](docs/budget.md)

## Connections and data safety

- Use signed-in CLIs for work you initiate on your own PC, within your provider’s terms and account entitlements. Automated Gemini CLI roles require an eligible organizational connection. With a personal account, you can manually import a task map from Gemini into the draft. This removes the top-level Gemini node and places each task on its selected child.
- [Optional paid APIs](docs/guide.md#선택형-프론티어-api) are off by default. PC requests require separate credentials and billing consent. [Paid canvas roles](docs/merge-paid.md) also require explicit enablement, a cost plan, and per-request approval. Keep credentials out of prompts, project files, and source control.
- Bots, scheduled jobs, and phone-initiated inference require verified local models. Remote access is off by default. **Local only** also blocks device sharing and external events. For phone access, follow the [mobile PWA guide](docs/guide.md#휴대폰-연결과-모바일-pwa). Never expose PC management ports `8765` or `8768`.
- Review test commands before allowing them. A temporary working copy alone cannot isolate code from your PC or network. See [test isolation](docs/validation.md). Keep profiles, backups, and `%LOCALAPPDATA%\ac` outside repositories and synced folders. Report vulnerabilities privately using the [security guide](SECURITY.md).

## Upgrading and development

Finish active work and run `.\ac.cmd down` in the old folder before starting the new version. Existing profiles, recipes, `AC_*` variables, and `ac.cmd` remain supported. `live.cmd` opens a separate profile for participating CLI trials.

~~~powershell
pnpm run typecheck
pnpm run test
node tools/release.mjs
~~~

The release script writes a Windows ZIP and SHA-256 checksum to `dist`. DayDream requires a local daemon and filesystem access, so GitHub Pages cannot run it. [Build and release guide](docs/release.md) · [User guide](docs/guide.md)

## License

The [DayDream Personal Non-Commercial License 1.0](LICENSE) permits personal study, hobby projects, backups, and private modifications. Keep the copyright, license, and [third-party notices](THIRD_PARTY_NOTICES.md). You may share links to the official project. Distributing copies, including free or modified versions, requires prior written permission from the applicable copyright holder. The Korean license text governs.
