---
name: html-preview
description: 在 Antigravity 侧边栏（aux_pane）或全局侧栏（global）中直接可视化预览本地工作区 HTML 文件与大型交互原型（支持相对静态资源、同目录 fetch、视口切换、文件变更自动刷新）。当用户说「预览这个 html」「打开原型预览」「在侧栏看这个页面」「打开 HTML Preview」时触发。
---

# HTML Preview

使用 `html-preview` 插件提供的 `preview_html` MCP App 工具，在 Antigravity 侧边栏或全局侧栏中直接预览本地 HTML 文件。

## 调用方式

1. **预览指定 HTML 文件**：
   调用 `preview_html`，传入目标文件的绝对路径（也支持 `~/`、`file://` URI 或包含 `index.html` 的目录）：
   - `path`: 本地 `.html` / `.htm` 文件路径；
   - `rootDir`（可选）: 若页面引用了 `../` 上级目录静态资源，传入包含页面与资源的上级根目录；
   - `title`（可选）: 自定义预览标题。
2. **空参打开选择器**：
   当用户未指定具体文件（如说「打开原型预览」「看看工作区有哪些 HTML」）时，调用 `preview_html({})`（或附带当前工作区 `workspaceDir`），面板会直接展示「最近预览记录 + 工作区 HTML 文件选择器」。

## 回复指引

调用 `preview_html` 成功后，在回复中简明告知：
- 已打开的 HTML 标题与路径（或已拉起工作区文件选择器）；
- 侧栏一键切换指引：如果侧边栏未自动展开，用户可点击对话右侧辅助面板顶部的 **`+` → `HTML Preview`**（或左侧全局导航栏 **`HTML Preview`**）立即切换查看；
- 如需调整尺寸或联动开发，可在面板顶部工具栏切换 `自适应 / 390px / 1280px` 视口、开启「自动刷新」、点击 `</> 源码` 在侧栏打开源码，或点击 `↗ 浏览器` 在外部浏览器打开。
