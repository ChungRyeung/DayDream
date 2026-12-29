<p align="center">
  <img src="web/daydream.svg" width="96" height="96" alt="DayDream" />
</p>

<h1 align="center">DayDream</h1>

<p align="center"><a href="README.md">한국어</a> · <strong>English</strong> · <a href="CHANGELOG.md">Release notes</a></p>
<p align="center">A workspace for coding with multiple AI agents, from the first plan to the final review.</p>

[Linux installation and usage](#linux-installation-and-usage) · [Windows setup](#getting-started) · [Portable build guide](migration/native/portable.md#english) · [Previous web and transitional builds](docs/legacy.en.md)

## Choose an edition

| Platform and edition | Download | Start |
|---|---|---|
| **Windows x64 Native v1.11.0** · [main](https://github.com/ChungRyeung/DayDream/tree/main) | [Windows ZIP](https://github.com/ChungRyeung/DayDream/releases/download/v1.11.0/DayDream-1.11.0-native-windows-x64.zip) · [SHA-256](https://github.com/ChungRyeung/DayDream/releases/download/v1.11.0/DayDream-1.11.0-native-windows-x64.zip.sha256) | Extract the entire ZIP and run `DayDream.exe`. |
| **Linux x86-64 Preview v1.11.0** | [Linux tar.gz](https://github.com/ChungRyeung/DayDream/releases/download/v1.11.0/DayDream-1.11.0-linux-preview-x86_64.tar.gz) · [SHA-256](https://github.com/ChungRyeung/DayDream/releases/download/v1.11.0/DayDream-1.11.0-linux-preview-x86_64.tar.gz.sha256) | [Verify and extract](#linux-installation-and-usage), then run `./daydream`. |
| **Windows Web v1.0.0** · [web](https://github.com/ChungRyeung/DayDream/tree/web) | [Original web ZIP](https://github.com/ChungRyeung/DayDream/releases/download/v1.0.0/DayDream-1.0.0-windows-x64.zip) · [SHA-256](https://github.com/ChungRyeung/DayDream/releases/download/v1.0.0/DayDream-1.0.0-windows-x64.zip.sha256) | Follow the [Node.js and pnpm setup](https://github.com/ChungRyeung/DayDream/blob/web/README.en.md#installation), then run `daydream.cmd ui`. |

The web edition runs a local server on your PC and opens in a browser. Keep separate installation folders. Stop the service using the same profile before switching. The [web branch](https://github.com/ChungRyeung/DayDream/tree/web) tracks the browser edition. The original web ZIP can also show native releases when you check for updates.

## Linux installation and usage

The **GNU/Linux x86-64 preview** connects an egui canvas and Linux PTYs to the same Rust engine as the Windows edition. DayDream runs without Node.js or a Rust toolchain. We recommend glibc 2.31 or newer. You need system SQLite 3 with JSON support, `/proc` and devpts. The desktop uses Wayland or X11 with OpenGL. ARM64 and musl builds are unavailable.

Save the [Linux archive](https://github.com/ChungRyeung/DayDream/releases/download/v1.11.0/DayDream-1.11.0-linux-preview-x86_64.tar.gz) and [checksum](https://github.com/ChungRyeung/DayDream/releases/download/v1.11.0/DayDream-1.11.0-linux-preview-x86_64.tar.gz.sha256) **in the same directory**. From that directory, run these commands as a regular user. They check both the archive and the extracted files before launching DayDream. Extract to a fresh location and keep the files together. This build is unsigned.

```sh
sha256sum -c DayDream-1.11.0-linux-preview-x86_64.tar.gz.sha256 &&
  tar -xzf DayDream-1.11.0-linux-preview-x86_64.tar.gz &&
  cd DayDream-1.11.0-linux-preview-x86_64 &&
  sha256sum -c SHA256SUMS &&
  ./daydream doctor &&
  ./daydream
```

- **First project** — Live Linux testing is pending. Start with a disposable copy of your project. From the extracted directory, run `./daydream --project "$HOME/projects/example"` with your actual project path. Choose **New**, select source and test files, then assign a model to each role.
- **Run and intervene** — Use Codex or Claude Code signed in on Linux, or a local Ollama server running under your user account. Select **Review run** and open **Live studio** to follow nodes and terminals together. Press F9 for the team tree and Esc to release direct keyboard input. Review the diff and test results before approval. After applying changes, you can select **Undo** in the same run.
- **Terminal and storage** — Run `./daydream tui` for the terminal interface, `./daydream list` to list runs and `./daydream down` to stop the service after work finishes. Data lives in `~/.local/share/daydream` or `$XDG_DATA_HOME/daydream` if configured. Keep your Linux profile separate from the Windows and web editions.

[Linux quick start](migration/linux/README.md#english-quick-start) · [Build guide](migration/linux/README.md#building-from-the-repository) · [Linux source (main)](https://github.com/ChungRyeung/DayDream/tree/main)

The Linux port was added after the original v1.11.0 tag. For a source build, use the Linux source linked above. GitHub's automatic source archives for that tag contain the earlier Windows snapshot.

## Windows x64 · v1.11.0

Give an agent a small, testable goal. For example, ask Ollama to plan a shipping charge fix, Codex to implement it, and Claude Code to add a regression test. Follow the participating terminals, review the resulting files and decide whether to apply them.

![The native workflow editor](docs/screenshots/native-english-111.png)

## Getting started

1. Download the native Windows ZIP and SHA-256 file from the [v1.11.0 release](https://github.com/ChungRyeung/DayDream/releases/tag/v1.11.0). This build is unsigned. Verify the hash, extract the entire ZIP to a new directory and run **DayDream.exe**.
2. Under **⋯** choose English or Korean and a theme. Select **Open**, choose a trusted folder and use **New** to start from a template. Set the request, choose source and test files, then assign providers to roles.
3. Sign in directly with each provider’s own CLI. Local inference uses installed models. Paid APIs use separate keys, budgets and explicit PC approval. The app runs without Node.js, Electron or WebView. External tools can have their own prerequisites.
4. Review and start the workflow. Inspect each handoff and choose whether to open a CLI or send input. Run checks, inspect the diff and approve the desired changes. Undo is available from the same run. Tests and hooks execute with the current account’s permissions. Only use trusted projects and tools.

## Canvas and terminals

![An active Ollama CLI alongside its run](docs/screenshots/native-ollama-111.png)

Selecting a participant on the graph or in the terminal layout follows the same role. Return to the original canvas and Ctrl+double-click an agent, or use **CLI**, to reopen its role in the linked run. You can move cards without losing the link. If the configuration has changed, select a run explicitly.

Use **F9** to explore the team tree by branch, provider, active work or requests that need attention. Use the footer to change orientation, pin a terminal or adjust its font. **F11** detaches the selected terminal. Editing a draft does not mutate a running graph. Use the recovery panel in Runs to inspect interrupted work before preparing a retry.

## Usage, files and automation

![Per-call timeline](docs/screenshots/native-timeline-111.png)

| Task | How to use it |
| --- | --- |
| Usage and costs | Open Usage to view limits, the timeline, token matrix, 35-day heatmap, telemetry, planning and device resources. Ctrl+click a newly recorded call to see the historical state. Double-click for the current run. |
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
