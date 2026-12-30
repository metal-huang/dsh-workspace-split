# dsh-workspace-split

[![npm](https://img.shields.io/npm/v/@metal-huang/dsh-workspace-split)](https://www.npmjs.com/package/@metal-huang/dsh-workspace-split)
[![license](https://img.shields.io/npm/l/@metal-huang/dsh-workspace-split)](LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DSH-%E2%89%A50.2.1--rc.2-blue)](https://github.com/deepseek-ai/deepseek-harness)

English · [中文说明](docs/README.zh-CN.md)

Keep several **live** DeepSeek Harness sessions side by side in one window, with full input in every tile. Built for supervising multiple projects at once without clicking through tabs. Part of the [DeepSeek Harness Open-Source Ecosystem](https://metal-huang.github.io/dsh/) and tested with [dsh-plugin-toolchain](https://metal-huang.github.io/dsh/toolchain/).

![Split view showing two live sessions side by side](packages/dsh-workspace-split/assets/split-view.png)

## What It Does

- **Resizable live grid**: arrange up to 5 rows × 6 columns of running sessions. Drag gutters to resize (double-click restores even split; columns stop at 18 characters wide, rows at header + 4 lines). Text scales automatically with tile width and can be overridden per tile via `Ctrl` + wheel (headers follow auto-density only so titles stay aligned). Grid, bindings, ratios, and per-tile zoom persist across reloads.
- **Full composer in every tile**: paste, drop, or pick PNG / JPEG / WebP / GIF images or attach arbitrary files via `+`; pick model, reasoning effort, and access mode (full access prompts the same risk confirmation); run `/commands` and `@` file/session references; empty drafts turn Send into Stop; queued prompts appear above the composer with Steer and Remove.
- **In-tile approvals and questions**: pending permission requests or questions replace the composer with a compact card so you can respond in place.
- **Pin a session or a project, with archive release**: bind a tile to a single session or pin a project to switch among its sessions; free tile pickers display project badges and filter by title/project with ↑↓ + Enter, or accept sidebar drag-and-drop. Archiving a session clears a session tile (or clears only the session on a project tile while keeping project scope), and unarchiving makes it available to pick again.
- **Live status and click-to-read**: each header shows a running status dot and colored project badge. On DSH `0.2.1-rc.2`–`0.2.2.x`, clicking a finished tile clears the sidebar's unread completion dot without returning to Chat; on DSH `0.2.3+`, where the host removed the private unread writer, clearing degrades safely to a no-op (open the session in the main view to clear the badge).
- **Rich rendering and process navigation**: Markdown tables, code blocks, task lists, and KaTeX math; clicking any transcript image opens a full-window lightbox unaffected by tile zoom/clipping (click or Esc to close); reasoning and tool calls fold per turn with elapsed time, live running indicators, provider errors, and expandable arguments/outputs; right-edge turn rail jumps across history, and footer shows context token usage.

## Requirements

- DeepSeek Harness **0.2.1-rc.2** or newer (desktop app or `dsh web`; the same build works in both).

## Install

For `dsh web` (the `web` profile):

```bash
dsh plugin --profile web add @metal-huang/dsh-workspace-split
```

Restart `dsh web` (or reload the web page). The toggle appears at the bottom of the sidebar, next to your account.

For **DeepSeek Harness Desktop**, install or enable `@metal-huang/dsh-workspace-split` from the Desktop app's built-in plugin manager (the external `dsh plugin` CLI refuses to modify the Electron-managed `desktop` profile).

<details>
<summary>Installing from a local checkout (<code>web</code> profile)</summary>

```bash
git clone https://github.com/metal-huang/dsh-workspace-split.git
cd dsh-workspace-split
pnpm install
pnpm run build
dsh plugin --profile web add "$PWD/packages/dsh-workspace-split"
```

</details>

## Use

| Action | Where |
|---|---|
| Enter or leave split view | Left-click the ⊞ at the sidebar's bottom |
| Choose the grid | Right-click that same ⊞ |
| Assign a session | Use a tile's header picker, or drag a session row from the sidebar into the tile |
| Rename a session | The ✎ next to the tile's title |
| Resize text in one tile | `Ctrl` + wheel over that tile |
| Raise the cell limit | Settings → General → Split grid |

The whole-screen cap defaults to 10 cells and can be raised up to 30 cells (5×6) in **Settings → General → Split grid**; the confirmation threshold defaults to 6 cells and is also configurable (opening a full 5×6 grid requires raising the cap to 30 first).

## FAQ

- **Does it work in both the DSH Desktop app and `dsh web`?**
  Yes. The exact same plugin build works in both desktop and web profiles (DSH >= 0.2.1-rc.2). Use `dsh plugin --profile web add @metal-huang/dsh-workspace-split` for `dsh web`, and install/enable it via the built-in plugin manager in the Desktop app.
- **Can I send prompts, attach files, and approve tool calls inside every tile?**
  Yes. Every tile includes a full composer (image/file attachments, model/reasoning/access selectors, `/commands`, `@` references, queued steering) and renders in-tile approval/question cards directly over the composer.
- **Does split view alter or fork my underlying DSH sessions?**
  No. Tiles subscribe directly to live sessions via `ctx.sessions` and send input through `session.prompt`. Closing split view leaves all sessions untouched.
- **How does clearing the sidebar unread badge behave on DSH 0.2.3+?**
  DSH `0.2.3` removed the private `completionUnread` and `publishStatus()` members on `ctx.uiSession`. Click-to-read clears the badge on DSH `0.2.1-rc.2`–`0.2.2.x` and degrades safely to a no-op without throwing on `0.2.3+` (open the session in the main view to clear the badge). `test/dsh-contract.test.js` guards host contract changes when a local DSH install is present (skips automatically when none is found; set `DSH_CONTRACT_ROOT` to target a specific install).

## Technical Integration & Docs

- **Public API surface**: sessions come from `ctx.sessions` (`list`, `retain`, event source) and input goes through `session.prompt`; attachments, model/access controls, slash commands, and `@` references consume `ctx.fileUpload`, `ctx.uiSession`, `ctx.remote.session` (`selectModel` / `command`), `ctx.remote.permissionPresets`, `ctx.remote.fileReferences`, and `ctx.remote.sessionReferenceResolver`. Approval cards share Chat's pending object, and context occupancy reads the same `projectedTokens ?? pressureTokens` over `contextWindow` projection. Tiles render their own transcript and composer on DSH theme variables.
- **One deliberate private-member reach & contract gate**: because DSH exposes no public write path to clear `completionUnread`, click-to-read checks `completionUnread` and `publishStatus()` on `ctx.uiSession` (working on DSH `0.2.1-rc.2`–`0.2.2.x`; on `0.2.3+` those private members were removed, so clearing degrades safely to a no-op without throwing). `test/dsh-contract.test.js` asserts referenced host methods/types against an installed DSH build (skipping automatically when no DSH install is found; set `DSH_CONTRACT_ROOT` to target another install). → [DSH capability audit (TECH 13.5)](docs/tech/TECH_DSH现有能力盘点.md)
- **UI language fallback**: prefers a supported Harness document language, then a supported browser language, falling back to English without hiding a usable browser translation.
- **Product & design docs**: [PRD](docs/prd/20261022_PRD_多会话并置.md) · [Architecture design](docs/design/20261022_DESIGN_多会话并置.md) · [Resizable gutters](docs/impl/20261106_IMPL_可拖动分隔条.md) · [Test cases](docs/test/TESTCASES.md)

## Development

```bash
pnpm install          # repo tooling + workspace
pnpm run check        # lint + duplication + format + tests
pnpm run build        # rebuild the client bundle
pnpm run release      # publish a snapshot for the desktop profile
```

`packages/dsh-workspace-split/src/client.js` is the source; `packages/dsh-workspace-split/client.js` is generated by `pnpm run build`, untracked by git, and must not be edited by hand. See [AGENTS.md](AGENTS.md) for repository rules.

## Contributing

Bug fixes and documentation are welcome. Features, behaviour changes, new defaults, new dependencies, and raising the minimum DSH version require an issue first — see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
