# Changelog / 变更日志

## 0.2.1 — 2026-12-28

### English

#### Changed

- **npm package surface and documentation polish.** Packaged a dedicated English `README.md` and `LICENSE` inside `packages/dsh-workspace-split/`, moved the Chinese guide to `docs/README.zh-CN.md`, added `SECURITY.md`, `llms.txt`, and a pre-publish `scripts/check-pack.mjs` verification gate. (#50)

### 中文

#### 变更

- **完善 npm 包面与项目文档。** 在 `packages/dsh-workspace-split/` 内置独立英文 `README.md` 与 `LICENSE`，将中文说明移至 `docs/README.zh-CN.md`，新增 `SECURITY.md`、`llms.txt` 与发布前包面检查 `scripts/check-pack.mjs`。 (#50)

## 0.2.0 — 2026-12-19

### English

#### Added

- **Review mode for pending sessions.** Added a review queue workflow and per-cell draft cache so pending sessions can be stepped through cleanly inside the split view. (#48)
- **Cell draft persistence and main-composer bridging.** Persisted unsent drafts per cell and mirrored drafts across split tiles and the main composer. (#47)
- **Visual assets.** Added PNG icon, live split-view screenshots, and screenshots manifest. (#45)

#### Changed

- **Streamlined documentation and pnpm workspace migration.** Trimmed top-level READMEs with links to internal docs (#46) and migrated repository lockfiles/CI from npm to `pnpm` workspace. (#49)

### 中文

#### 新增

- **待处理会话审查模式。** 新增待处理会话审查队列与分格草稿缓存，可在分屏视图中依次处理待回复会话。 (#48)
- **格子草稿持久化与主输入框桥接。** 持久化每格未发送草稿，并在分屏格子与主输入框之间同步草稿内容。 (#47)
- **视觉资产。** 新增 PNG 图标、实景分屏截图及截图清单。 (#45)

#### 变更

- **精简文档并迁移至 pnpm workspace。** 精简顶层 README 并链接内部文档 (#46)，同时将仓库锁文件与 CI 从 npm 迁移至 `pnpm` workspace。 (#49)

## 0.1.18 — 2026-11-28

### English

#### Added

- **Auto-open split view on grid selection.** Choosing a grid layout from the grid picker now opens split view directly. (#40)

#### Changed

- **E2E isolation tooling update.** Upgraded `dsh-plugin-e2e` isolation tooling to `0.2.10`. (#43, #44)

### 中文

#### 新增

- **选定网格样式后直接打开分屏。** 在网格选择器中选定布局后自动进入分屏视图。 (#40)

#### 变更

- **升级 E2E 隔离工具链。** 将 `dsh-plugin-e2e` 隔离工具升级至 `0.2.10`。 (#43, #44)

## 0.1.17 — 2026-11-27

### English

#### Fixed

- **DSH 0.2.3 compatibility for pending interactions and status.** Read the new inject-gated `uiSession.sessionStatus` service on DSH 0.2.3+, let unread clearing degrade safely to a no-op when private members are absent, and added live browser E2E (`e2e/split-live.spec.mjs`) and isolated-env wrappers. (#41, #42)

### 中文

#### 修复

- **适配 DSH 0.2.3 的待处理交互与状态服务。** 接入 DSH 0.2.3+ 拆分出的 `uiSession.sessionStatus` 服务，私有未读写入成员移除后清未读安全降级为无操作，并补充真实浏览器 E2E（`e2e/split-live.spec.mjs`）与隔离环境脚本。 (#41, #42)

## 0.1.16 — 2026-11-18

### English

#### Changed

- **Tile typography tuned for a split view.** Cell text now uses a side gutter proportional to the tile width (4%) and a compact vertical rhythm (1.5 line-height, 8px block gap), so several tiles fit more content without feeling cramped. (#37)

#### Fixed

- **Process-row tool names stay on one left column.** The tool list no longer drifts mid-row; the duration is a fixed-width column and the tools sit right after it, aligned on a single left edge. (#38)

### 中文

#### 变更

- **分屏格子的排版按小视野重新调校。** 格子文字的左右留白改为按格子宽度取百分比（4%），纵向节奏收紧（行高 1.5、段间距 8px），多格并排时既能放下更多内容又不显拥挤。 (#37)

#### 修复

- **「处理过程」行的工具名固定左对齐。** 工具名不再飘到行中间；时长作为定宽列，工具名紧跟其后，所有行对齐在同一条左边线。 (#38)

## 0.1.15 — 2026-11-11

### English

#### Added

- **The native Session follows the active tile.** Activating a tile also selects its Session in the native sidebar, so split tiles and native views stay on the same Session. The last active tile is restored across reloads, and native subagent views are protected from background re-syncs. (#9)
- **New chats in empty cells.** An empty tile offers an explicit new-chat action that opens an independent Session in that tile. (#4)

#### Changed

- **Reasoning folds into a Think row.** Reasoning is grouped into a Think disclosure instead of separate blocks, and commands without reasoning still appear in disclosures. (#3, #31)

#### Fixed

- Empty-cell chats are created only on request, never by rendering or retries. (#33)
- The split composer follows the Host busy-enter setting, and default-send steering targets running chats correctly. (#2, #32)

### 中文

#### 新增

- **原生会话跟随激活格。** 激活某个格子时，原生侧边栏的当前会话同步切到该格子的会话，分屏与原生视图始终指向同一会话；刷新后恢复上次激活的格子，后台同步不会打断正在查看的子代理视图。 (#9)
- **空格子里新建聊天。** 空格子提供显式的新建聊天入口，在该格子中打开独立的新会话。 (#4)

#### 变更

- **思考过程折叠为 Think 行。** 推理内容归入 Think 折叠行而不是独立块；没有推理的命令仍保留在折叠区中。 (#3, #31)

#### 修复

- 空格子的聊天只在显式操作时创建，渲染或重试不会误建会话。 (#33)
- 分屏输入框遵循 Host 的忙碌回车设置；默认发送模式下的转向正确作用于运行中的会话。 (#2, #32)

## 0.1.14 — 2026-11-10

### English

#### Added

- **Resizable split grids.** Drag column and row gutters, double-click to restore equal sizes, and keep the ratios across reloads. Gutters also support keyboard resizing with arrow keys and Home. (#10, #28)
- **Slash skills in split composers.** User-invocable skills such as `/todo 123` now use the same native skill-loading path as the main composer, including attachments. (#1, #19)
- **Visible model retries.** Retry scheduling and restart notices show the attempt, retry budget, backoff, and failure code. Running state now prefers the ready Host catalog. (#6, #24)

#### Changed

- **Escape stops the active tile only.** Use two independent Escape presses, matching the native gesture; menus, approvals, editors, terminals, and other tiles keep their own behavior. (#5, #22)
- **Harness language selection.** Prefer a supported Host language, then a supported browser language, then English. An unsupported Host no longer hides a usable browser translation. (#7, #25, #26)
- **Automatic text density stays available during resizing.** Header and transcript scale freeze during a drag and recompute once on release, without per-frame jitter. (#28)

#### Fixed

- Prevent slow sends and session switches from clearing a newly rebound tile's draft or sending to the old Session. (#19, #21)
- Settle live stream and tool-running indicators when a turn closes, and keep tools from an earlier turn out of the current status line. (#6, #24)
- Detach drag listeners and restore the previous text-selection behavior on cancellation, blur, capture loss, and unmount. (#28)

### 中文

#### 新增

- **分屏网格可调整大小。** 拖动列、行分隔条即可调整比例，双击恢复等分，刷新后比例仍保留；分隔条也支持用方向键和 Home 键调整。 (#10, #28)
- **分屏输入框支持斜杠技能。** 用户可调用的技能（例如 `/todo 123`）现在与主输入框走同一条原生技能加载路径，也支持附件。 (#1, #19)
- **模型重试可见。** 重试排期与开始通知会显示当前次数、重试预算、退避时间和失败 code；运行状态优先使用已就绪的 Host 目录。 (#6, #24)

#### 变更

- **Esc 只停止当前格子。** 与主界面一致，需要连续按两次 Esc；菜单、审批、编辑器、终端和其他格子保持各自原有行为。 (#5, #22)
- **Harness 语言选择。** 优先使用已支持的 Host 语言，其次是已支持的浏览器语言，最后回退英文；不受支持的 Host 不再遮挡浏览器里可用的翻译。 (#7, #25, #26)
- **调整大小时仍保留自动文字密度。** 拖动期间表头和正文倍率冻结，松手后按最终宽度重算一次，不再逐帧抖动。 (#28)

#### 修复

- 修复发送较慢或切换会话时，新格子的草稿被清空、或旧内容继续发给原会话的问题。 (#19, #21)
- 本轮结束后会清理思考与工具的运行标记；上一轮未返回的工具不会再污染当前状态行。 (#6, #24)
- 取消、失焦、捕获丢失和卸载时都会拆除拖动监听器，并恢复原来的文字选择行为。 (#28)
