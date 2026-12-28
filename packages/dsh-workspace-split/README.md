# dsh-workspace-split

[![npm](https://img.shields.io/npm/v/@metal-huang/dsh-workspace-split)](https://www.npmjs.com/package/@metal-huang/dsh-workspace-split)
[![license](https://img.shields.io/npm/l/@metal-huang/dsh-workspace-split)](https://github.com/metal-huang/dsh-workspace-split/blob/main/LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DSH-%E2%89%A50.2.1--rc.2-blue)](https://github.com/deepseek-ai/deepseek-harness)

English · [中文说明](https://github.com/metal-huang/dsh-workspace-split/blob/main/docs/README.zh-CN.md)

Keep several **live** DeepSeek Harness (DSH) sessions side by side in one window, with full input in every tile. Built for supervising multiple projects at once without clicking through tabs. Part of the [DeepSeek Harness Open-Source Ecosystem](https://metal-huang.github.io/dsh/) and tested with [dsh-plugin-toolchain](https://metal-huang.github.io/dsh/toolchain/).

![Split view showing two live sessions side by side](https://raw.githubusercontent.com/metal-huang/dsh-workspace-split/main/packages/dsh-workspace-split/assets/split-view.png)

## What It Does

- **Resizable live grid**: arrange up to 5 rows × 6 columns of running sessions. Drag gutters to resize (double-click restores even split; columns stop at 18 characters wide, rows at header + 4 lines). Text scales automatically with tile width and can be overridden per tile via `Ctrl` + wheel (headers follow auto-density only so titles stay aligned). Grid, bindings, ratios, and per-tile zoom persist across reloads.
- **Full composer in every tile**: paste, drop, or pick PNG / JPEG / WebP / GIF images or attach arbitrary files via `+`; pick model, reasoning effort, and access mode (full access prompts the same risk confirmation); run `/commands` and `@` file/session references; empty drafts turn Send into Stop; queued prompts appear above the composer with Steer and Remove.
- **In-tile approvals and questions**: pending permission requests or questions replace the composer with a compact card so you can respond in place.
- **Pin a session or a project, with archive release**: bind a tile to a single session or pin a project to switch among its sessions; free tile pickers display project badges and filter by title/project with ↑↓ + Enter, or accept sidebar drag-and-drop. Archiving a session clears a session tile (or clears only the session on a project tile while keeping project scope), and unarchiving brings it back.
- **Live status and click-to-read**: each header shows a running status dot and colored project badge; clicking a finished tile clears the sidebar's unread completion dot without returning to Chat.
- **Rich rendering and process navigation**: Markdown tables, code blocks, task lists, and KaTeX math; clicking any transcript image opens a full-window lightbox unaffected by tile zoom/clipping (click or Esc to close); reasoning and tool calls fold per turn with elapsed time, live running indicators, provider errors, and expandable arguments/outputs; right-edge turn rail jumps across history, and footer shows context token usage.

## Requirements

- DeepSeek Harness **0.2.1-rc.2** or newer (desktop app or `dsh web`; the same build works in both).

## Install

```bash
dsh plugin add @metal-huang/dsh-workspace-split
```

Restart the app (or reload the web page). The toggle appears at the bottom of the sidebar, next to your account.

## Use

| Action | Where |
| --- | --- |
| Enter or leave split view | Left-click the ⊞ at the sidebar's bottom |
| Choose the grid | Right-click that same ⊞ |
| Assign a session | Use a tile's header picker, or drag a session row from the sidebar into the tile |
| Rename a session | The ✎ next to the tile's title |
| Resize text in one tile | `Ctrl` + wheel over that tile |
| Raise the cell limit | Settings → General → Split grid |

The cap defaults to 10 cells for the whole screen (12 hard limit per window, both configurable). Six cells fit comfortably; opening past six asks for confirmation.

## FAQ

- **Does it work in both the DSH Desktop app and `dsh web`?**
  Yes. The exact same plugin package works in both desktop and web profiles (DSH >= 0.2.1-rc.2).
- **Can I send prompts, attach files, and approve tool calls inside every tile?**
  Yes. Every tile includes a full composer (attachments, model/reasoning/access selectors, `/commands`, `@` references, queued steering) and renders in-tile permission/question cards directly over the composer.
- **Does split view alter or fork my underlying DSH sessions?**
  No. Tiles subscribe directly to live sessions via `ctx.sessions` and send input through `session.prompt`. Closing split view leaves all sessions untouched.
- **What happens if a future DSH update removes the private `completionUnread` member?**
  Clearing the sidebar unread badge degrades safely without throwing; `test/dsh-contract.test.js` guards every host contract.

## Documentation & Source

Full documentation, design specs, and source code live at [github.com/metal-huang/dsh-workspace-split](https://github.com/metal-huang/dsh-workspace-split).

Companion DSH plugins: [dsh-session-recap](https://github.com/metal-huang/dsh-session-recap) · [dsh-prompt-wit](https://github.com/metal-huang/dsh-prompt-wit) · [dsh-plugin-toolchain](https://github.com/metal-huang/dsh-plugin-toolchain).

## License

[MIT](https://github.com/metal-huang/dsh-workspace-split/blob/main/LICENSE)
