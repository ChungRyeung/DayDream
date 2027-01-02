<p align="center">
  <img src="web/daydream.svg" width="96" height="96" alt="DayDream" />
</p>

<h1 align="center">DayDream · v1.19.0</h1>

<p align="center"><a href="README.md">한국어</a> · <strong>English</strong> · <a href="CHANGELOG.md">Release notes</a></p>
<p align="center">A workspace for coding with multiple AI agents, from the first plan to the final review.</p>

[Linux installation and usage](#linux-installation-and-usage) · [Windows setup](#getting-started) · [Portable build guide](migration/native/portable.md#english) · [Previous web and transitional builds](docs/legacy.en.md)

## Choose an edition

| Platform and edition | Download | Start |
|---|---|---|
| **Windows x64 Native v1.19.0** · [main](https://github.com/ChungRyeung/DayDream/tree/main) | [Windows ZIP](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-native-windows-x64.zip) · [SHA-256](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-native-windows-x64.zip.sha256) | Extract the entire ZIP and run `DayDream.exe`. |
| **Linux x86-64 Preview v1.19.0** | [Linux tar.gz](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-linux-preview-x86_64.tar.gz) · [SHA-256](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-linux-preview-x86_64.tar.gz.sha256) | [Verify and extract](#linux-installation-and-usage), then run `./daydream`. |
| **Windows Web v1.19.0** · [web](https://github.com/ChungRyeung/DayDream/tree/web) | [Web ZIP](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-web-windows-x64.zip) · [SHA-256](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-web-windows-x64.zip.sha256) | Follow the [Node.js and pnpm setup](https://github.com/ChungRyeung/DayDream/blob/web/README.en.md#installation), then run `daydream.cmd ui`. |

The three editions share a release number and 15 Web workflow templates. Web runs a local service on Windows with Node.js 26.13+ (26.x x64) and pnpm 11.25.0. Native Windows and Linux run without Node.js. Extract each edition into its own folder and stop the previous service before switching. Keep profiles separate. Recheck project paths, models and permissions when moving a graph.

## Follow a live workflow

Open **Live Studio** with **Alt+3**. Selecting a role highlights its node and participant pane. **Alt+5** keeps pending questions and the review alongside the graph. In this local sample the plan has been handed off manually and the implementation role is ready. No provider account was used.

![Windows focus view with the active implementation role, team tree and review steps](docs/screenshots/v119-windows-focus.png)

**F7** enlarges a participant, **F9** shows the team, **F10** expands the inspector and **F11** floats a terminal. Web floats the terminal inside the workspace. In a browser, use the on-screen control if a function key is reserved. Open **Ctrl+K** to find a command or restore a saved layout.

[Live Studio example](docs/screenshots/v119-windows-live.png) · [26 workflows and controls mapped to source](migration/native/WEB-PARITY-1.19.md) · [Change log](CHANGELOG.md)

## New run in v1.19.0

Launch DayDream without a project to open **New run**. Search previous runs on the left, enter the working folder, files and instructions in the center, and assign models using the role cards on the right. Open **Canvas** to edit the nodes and connections in the same draft.

![Recent runs, task inputs and role cards on the Windows New run screen](docs/screenshots/v119-windows-home.png)

[First workflow](#first-workflow) · [Canvas and terminals](#canvas-and-terminals) · [Usage and budgets](#usage-and-budgets) · [Settings and management](#settings-and-management)

## Getting started

Save the Windows ZIP and the matching `.sha256` file from the [v1.19.0 release](https://github.com/ChungRyeung/DayDream/releases/tag/v1.19.0) in the same folder. This build is unsigned. Open PowerShell in that folder and compare the two values.

```powershell
(Get-FileHash -Algorithm SHA256 -LiteralPath .\DayDream-1.19.0-native-windows-x64.zip).Hash
(Get-Content -LiteralPath .\DayDream-1.19.0-native-windows-x64.zip.sha256).Split(' ')[0]
```

If the hashes match, ignoring letter case, extract the entire ZIP into a fresh folder and run **DayDream.exe**. The app runs without Node.js, Electron or WebView. Provider CLIs and external test tools can have their own prerequisites.

## Linux installation and usage

The **GNU/Linux x86-64 preview** connects an egui canvas and Linux PTYs to the same Rust engine as the Windows edition. DayDream runs without Node.js or a Rust toolchain. We recommend glibc 2.31 or newer. You need system SQLite 3 with JSON support, `/proc` and devpts. The desktop uses Wayland or X11 with OpenGL. ARM64 and musl builds are unavailable.

Save the [Linux archive](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-linux-preview-x86_64.tar.gz) and [checksum](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-linux-preview-x86_64.tar.gz.sha256) **in the same directory**. From that directory, run these commands as a regular user. They check both the archive and the extracted files before launching DayDream. Extract to a fresh location and keep the files together. This build is unsigned.

```sh
sha256sum -c DayDream-1.19.0-linux-preview-x86_64.tar.gz.sha256 &&
  tar -xzf DayDream-1.19.0-linux-preview-x86_64.tar.gz &&
  cd DayDream-1.19.0-linux-preview-x86_64 &&
  sha256sum -c SHA256SUMS &&
  ./daydream doctor &&
  ./daydream
```

- **First project** — Live Linux testing is pending. Start with a disposable copy of your project. In **New run**, choose **Code + test** and select **Apply workflow**. Pick your folder and files, assign models on the role cards, then choose **Review before sending**. To open a specific folder directly, run `./daydream --project "$HOME/projects/example"` from the extracted directory with your project path.
- **Run and intervene** — Use Codex or Claude Code signed in on Linux, or a local Ollama server running under your user account. Select **Review run** and open **Live studio** to follow nodes and terminals together. Press F9 for the team tree and Esc to release direct keyboard input. Review the diff and test results before approval. After applying changes, you can select **Undo** in the same run.
- **Terminal and storage** — Run `./daydream tui` for the terminal interface, `./daydream list` to list runs and `./daydream down` to stop the service after work finishes. Data lives in `~/.local/share/daydream` or `$XDG_DATA_HOME/daydream` if configured. Keep your Linux profile separate from the Windows and web editions.

[Linux quick start](migration/linux/README.md#english-quick-start) · [Build guide](migration/linux/README.md#building-from-the-repository) · [Linux source (main)](https://github.com/ChungRyeung/DayDream/tree/main)

<details>
<summary>Linux preview · New run, focus view and saved layouts</summary>

The Linux egui screens below were rendered with example data on Windows. The Linux build is cross-compiled. A live Linux desktop, IME and PTY have not been tested here.

![New run on Linux](docs/screenshots/v119-linux-home.png)
![Two sample participant panes next to the Linux graph and role list](docs/screenshots/v119-linux-focus.png)
![Naming a layout and choosing pane widths and order](docs/screenshots/v119-linux-layout.png)

</details>

## First workflow

Suppose your app calculates the wrong shipping charge for a particular order size. Ask Ollama to plan the fix, Codex to implement it and Claude Code to add a regression test.

1. Pick a template under **Workflow**. Windows offers shortcuts for a three-agent team, a local team, conditional branches and candidate comparison. Confirming **Use preset** replaces the current graph and role settings. To keep the current setup, continue editing the draft instead.
2. Choose a trusted folder and use **Files** to separate source and test files. You can also enter paths relative to the project folder, one per line. Include the expected shipping charge and the conditions for success in **Instructions**.
3. Under **Assign**, select a role and choose **Edit role** to set its provider and model. Set **Access** to read only, propose changes only or apply on approval. Restrict the workflow to local models if you want to keep requests on the PC.
4. Select **Review run** and check the request, files and permissions for each role. Choose **Start run**, follow the handoffs, then inspect the test results and file diffs before approving changes. Use **Undo** in the same run to reverse an application.

Sign in directly through each provider’s own CLI. DayDream does not extract subscription credentials. Local inference uses installed models. Direct API calls require a separate key, a budget and explicit PC approval. Tests and hooks run with your account’s permissions. Use only trusted projects and tools.

## Web edition

[Web setup and usage](https://github.com/ChungRyeung/DayDream/blob/web/README.en.md#installation) · [Web branch](https://github.com/ChungRyeung/DayDream/tree/web)

After verifying the Web ZIP, extract it on Windows. Run `.\install-daydream.cmd --check` for a prerequisite report. Choose the per-user installer or `.\setup.cmd` for in-place setup. Start with `.\daydream.cmd ui`. Keep the local service private. Account permissions, terminals, storage and mobile pairing are specific to the host. Use only authorized provider connections. Each new interactive Claude Code session requires a permission check.

![Web v1.19.0 in Chrome with workspace inputs and role assignments](docs/screenshots/v119-web-home.png)

## Canvas and terminals

![Workflow nodes and connections in the Windows canvas](docs/screenshots/v119-windows-canvas.png)

Selecting a participant on the graph or in the terminal layout follows the same role. Return to the original canvas and Ctrl+double-click an agent, or use **CLI**, to reopen its role in the linked run. You can move cards without losing the link. If the configuration has changed, select a run explicitly.

Use **F9** to explore the team tree by branch, provider, active work or requests that need attention. Use the footer to change orientation, pin a terminal or adjust its font. **F11** detaches the selected terminal. Editing a draft does not mutate a running graph. Use the recovery panel in Runs to inspect interrupted work before preparing a retry.

Wire nodes from either port to build branches, loops, parallel comparisons, retries and subflows. [View an active Ollama terminal and graph in v1.11.0](docs/screenshots/native-ollama-111.png)

## Usage and budgets

[Usage dashboard example from v1.12.0](docs/screenshots/v112-windows-usage.png)

Open **Usage** to view plan limits, the timeline, token matrix, 35-day heatmap, telemetry, model assignments and device resources. Ctrl+click a newly recorded call to see the historical state. Double-click to open the current run. Refresh account limits on demand. Token counts a provider omits remain unknown.

## Settings and management

- Press **Ctrl+K** to open the command palette. Search for a screen by name, for example “Skills” or “Usage”.
- Open **⋯ → Preferences** to switch between English and Korean and choose a dark, light or high-contrast theme. For Live studio, apply **Team and CLI** to follow several terminals or **Canvas** to focus on wiring.
- In management screens such as Skills and Bots, filter the list and select a card to update the editor. Use the separate save or run controls when ready.

Use **Alt+1** for the workspace, **Alt+2** for the canvas, **Alt+4** for usage and **Alt+6** for model planning. Save up to nine named layouts. Terminal input and project paths stay out of the layout.

[Windows preferences and automation examples from v1.12.0](docs/screenshots/v112-windows-settings.png) · [Automation](docs/screenshots/v112-windows-automation.png)

## Usage, files and automation

| Task | How to use it |
| --- | --- |
| Spending | Enter rates per role. Reconcile uncertain charges using confirmed amounts. Plan limits, run budgets and project API budgets are distinct. Missing counts remain unknown. |
| Files | Review original file changes and folder creation on the PC. Relink paths for a selected draft after a move. [Workflow guide](native/host/WORKFLOW.md) |
| Extensions | Review each declared document and hook. Disable or restore individual resources. [Plugin guide](migration/native/extensions.md#english) |
| Mobile | Pair through a trusted HTTPS proxy. Grant each device only what it needs. Up to eight devices can each have 16 shared runs and 16 bots. [Remote controls](native/host/REMOTE.md) |
| Bots | Choose a workspace, memory and resources. Review migrated rules before explicitly reactivating a schedule. |

## Maintenance

Use **⋯** to check GitHub releases on request. Local-only work blocks external checks. Keep the previous build and back up your profile before upgrading. Legacy execution history remains read-only. Device grants, approvals and running processes do not transfer.

[Native builds and testing](migration/native/README.md) · [Version history and limitations](migration/native/PARITY-1.11.md) · [PC HTTP compatibility](migration/native/http.md) · [Checksums, optional signing and rollback](migration/native/RELEASE.md)

## License

The [DayDream Personal Non-Commercial License 1.0](LICENSE) permits personal study, hobby projects, backups, and private modifications. Keep the copyright, license, and [third-party notices](THIRD_PARTY_NOTICES.md). You may share links to the official project. Distributing copies, including free or modified versions, requires prior written permission from the applicable copyright holder. The Korean license text governs.
