# dsh-workspace-split

[![npm](https://img.shields.io/npm/v/@metal-huang/dsh-workspace-split)](https://www.npmjs.com/package/@metal-huang/dsh-workspace-split)
[![license](https://img.shields.io/npm/l/@metal-huang/dsh-workspace-split)](../LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DSH-%E2%89%A50.2.1--rc.2-blue)](https://github.com/deepseek-ai/deepseek-harness)

[English](../README.md) · 中文说明

把多个**正在运行**的 DeepSeek Harness 会话并排放在同一个窗口里，每个格子都能直接输入。用于同时盯多个项目：一屏看完所有会话进展，不用来回切标签。属于 [DeepSeek Harness 开源生态](https://metal-huang.github.io/dsh/)，并经由 [dsh-plugin-toolchain](https://metal-huang.github.io/dsh/toolchain/) 验证。

![分屏视图：两个实时会话并排运行](../packages/dsh-workspace-split/assets/split-view.png)

## 它能做什么

- **自由网格与拖拽缩放**：支持最多 5 行 × 6 列实时会话；行列分隔条可拖动改比例（双击回到等分），列拖到 18 个中文字宽停住，行拖到「表头 + 4 行文字」停住。格子变窄时文字自动缩小，也可在单格上 `Ctrl` + 滚轮单独调字号（标题头只跟自动缩放、不跟手动缩放以保持对齐）；网格、绑定会话、比例与每格缩放跨刷新持久化。
- **每格独立输入与完整操控**：每格自带输入框，支持粘贴/拖入/选择 PNG / JPEG / WebP / GIF 及通过 `+` 附加任意文件；可选模型、推理等级和访问模式（切至完全权限同样弹出风险确认）；支持 `/命令` 与 `@` 引用文件/会话；草稿为空时发送键自动切换为停止键；排队消息列在输入框上方，支持就地「插话」或「移除」。
- **就地处理审批与提问**：会话出现待处理的权限审批或提问时，输入框直接切为紧凑卡片，在格子里即可完成回复。
- **按会话或按项目绑定，归档自动让位**：可钉住单个会话，也可钉住某个项目并在格内切换该项目的不同会话；自由格下拉带彩色项目徽章并支持按标题/项目名键盘检索（↑↓ + Enter），也可从侧栏直接拖入。侧栏归档会话后，绑着它的会话格清空、项目格仅清会话而保留项目作用域，取消归档后即可重新选中。
- **实时状态与一键已读**：标题栏以圆点显示运行状态、彩色徽标标明所属项目。在 DSH `0.2.1-rc.2`–`0.2.2.x` 上点击已完成会话的格子可熄灭侧栏「已完成」未读亮点，不必切回主视图；在 DSH `0.2.3+` 上因宿主移除了私有未读写入成员，该操作已安全降级为无操作（需切到对应主视图清除未读亮点）。
- **完整内容渲染与过程导航**：支持 Markdown 表格、代码块、任务清单与 KaTeX 公式；对话内图片点击即铺满独立浮层查看大图（Esc 或点击任意处关闭，不受格子裁切与缩放影响）；思考与工具调用按轮折叠为「处理过程」并显示耗时与实时状态，可就地展开参数与输出、标出失败与提供方错误；右侧轮次导航轨可跳转历史轮次，底部同步展示上下文 token 占用。

## 环境要求

- DeepSeek Harness **0.2.1-rc.2** 或更新版本（桌面版与 `dsh web` 共用同一份构建）。

## 安装

用于 `dsh web`（`web` profile）：

```bash
dsh plugin --profile web add @metal-huang/dsh-workspace-split
```

装完重启 `dsh web`（或在网页里刷新）。开关出现在侧边栏底部、账号旁边。

**DeepSeek Harness Desktop（桌面版）** 请直接在桌面应用内置的插件管理界面中安装/启用 `@metal-huang/dsh-workspace-split`（外部终端 `dsh plugin` CLI 会拒绝修改由 Electron 独占管理的 `desktop` profile）。

<details>
<summary>从本地检出安装（<code>web</code> profile）</summary>

```bash
git clone https://github.com/metal-huang/dsh-workspace-split.git
cd dsh-workspace-split
pnpm install
pnpm run build
dsh plugin --profile web add "$PWD/packages/dsh-workspace-split"
```

</details>

## 用法

| 动作 | 位置 |
|---|---|
| 进 / 出分屏 | 左键点侧边栏底部的 ⊞ |
| 选网格大小 | 右键点同一个 ⊞ |
| 给格子指定会话 | 用格子标题里的选择器，或从侧边栏拖一个会话行进格子 |
| 改会话名 | 标题旁的 ✎ |
| 只调整某一格的文字大小 | 在该格上 `Ctrl` + 滚轮 |
| 提高格子上限 | 设置 → 通用 → 分屏网格 |

全屏默认上限为 10 格，可在 **设置 → 通用 → 分屏网格** 调高至最多 30 格（5×6）；确认阈值默认为 6 格（同样可配置）。开满 5×6（30 格）需先把上限调到 30。

## 常见问题

- **桌面版和 `dsh web` 都能用吗？**
  可以。桌面版与 `dsh web` 共用同一份构建产物（要求 DSH >= 0.2.1-rc.2）。`dsh web` 通过 `dsh plugin --profile web add @metal-huang/dsh-workspace-split` 安装；桌面版请在应用内置的插件管理界面安装/启用。
- **每个格子里都能直接发消息、传附件和处理审批吗？**
  可以。每个格子都带完整输入框（图片/文件附件、模型/推理等级/权限模式切换、`/命令`、`@` 引用与排队插话），权限审批与提问卡片会就地覆盖输入框展示。
- **打开分屏会修改或分叉底层 DSH 会话吗？**
  不会。格子通过 `ctx.sessions` 直接订阅实时会话，并通过 `session.prompt` 发送输入；退出分屏不会改动任何会话。
- **在 DSH `0.2.3+` 上点击格子清除侧栏未读亮点会怎样？**
  DSH `0.2.3` 已移除 `ctx.uiSession` 上的私有成员 `completionUnread` 与 `publishStatus()`。因此点击清未读仅在 DSH `0.2.1-rc.2`–`0.2.2.x` 生效，在 `0.2.3+` 上安全降级为无操作（不抛错，未读亮点需切到对应主视图清除）。`test/dsh-contract.test.js` 在本机装有 DSH 时会校验宿主契约变更（未安装 DSH 时自动跳过；可用 `DSH_CONTRACT_ROOT` 指定路径）。

## 技术接入与内部文档

- **公开接口接入**：会话数据走 `ctx.sessions`（`list`、`retain`、事件源），输入走 `session.prompt`；附件、模型/权限、斜杠命令与 `@` 引用走 `ctx.fileUpload`、`ctx.uiSession`、`ctx.remote.session`（`selectModel` / `command`）、`ctx.remote.permissionPresets`、`ctx.remote.fileReferences`、`ctx.remote.sessionReferenceResolver`。审批卡片与主会话共用同一 pending 对象，上下文占用读取与主会话一致的 `projectedTokens ?? pressureTokens` 与 `contextWindow` 投影；对话与控件由插件自绘并沿用 DSH 主题变量。
- **一处有意越界与契约门禁**：因 DSH 暂无公开清除 `completionUnread` 的写入口，「点格子清未读」会探测 `ctx.uiSession` 的 `completionUnread` 与 `publishStatus()`（仅在 DSH `0.2.1-rc.2`–`0.2.2.x` 生效；`0.2.3+` 因宿主移除该私有成员已安全降级为无操作且不报错）。`test/dsh-contract.test.js` 会在本机装有 DSH 时校验全部依赖符号（未检测到本地 DSH 安装时自动跳过；可用 `DSH_CONTRACT_ROOT` 指定目录）。→ [DSH 能力盘点与越界说明（TECH 13.5）](./tech/TECH_DSH现有能力盘点.md)
- **界面语言回退**：优先采用已支持的 Harness 页面语言，其次已支持的浏览器语言，最后回退英文；Harness 语言不受支持时不遮挡可用的浏览器翻译。
- **设计与实现文档**：[多会话并置 PRD](./prd/20261022_PRD_多会话并置.md) · [架构设计](./design/20261022_DESIGN_多会话并置.md) · [可拖动分隔条实现](./impl/20261106_IMPL_可拖动分隔条.md) · [测试用例](./test/TESTCASES.md)

## 开发

```bash
pnpm install          # 仓库工具链 + workspace
pnpm run check        # 门禁：lint + 重复代码 + 格式 + 测试
pnpm run build        # 重建客户端产物
pnpm run release      # 发布桌面 profile 用的快照
```

`packages/dsh-workspace-split/src/client.js` 是源码；构建产物 `packages/dsh-workspace-split/client.js` 由 `pnpm run build` 生成，**不要手改**也不入库。仓库规则见 [AGENTS.md](../AGENTS.md)。

## 贡献

欢迎修 bug 和改文档。新功能、行为变更、改默认值、新增依赖、提高最低 DSH 版本请先开 issue——完整规则见 [CONTRIBUTING.zh-CN.md](../CONTRIBUTING.zh-CN.md)。

## 许可证

[MIT](../LICENSE)
