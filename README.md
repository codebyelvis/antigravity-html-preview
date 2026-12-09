# HTML Preview (Antigravity 2.0 Plugin)

通用 Antigravity（AGY 2.0）用户插件，用于在侧边栏（`aux_pane`）和左侧全局导航栏（`global`）中直接可视化预览本地工作区 HTML 文件及大型交互原型（如 760KB+ 原型、带同目录相对静态资源与 `fetch('*.md')`）。

## 核心能力

- **三入口覆盖**：
  - `file`（Antigravity 2.34+ 自定义文件查看器，接管 `.html`/`.htm` 点击，对话链接与文件树点开即可视化渲染；通过 `SHA-256 + size` 精准定位本地原文件自动挂载同目录以支持相对 `fetch`，未命中时自动分块内存单文件预览）；
  - `aux_pane`（侧边栏 `+` 菜单及对话内调用 `preview_html` 自动拉起/刷新）；
  - `global`（左侧全局侧栏全页视图）；空参 `{}` 启动时直接展示最近预览记录 + 工作区 HTML 文件选择器。
- **预览工具栏（适配明暗主题）**：
  - 文件切换器：工作区 `.html`/`.htm` 递归扫描与实时搜索过滤 + 目录浏览 + 手动输入/粘贴路径；
  - 刷新与可选文件变更自动刷新（监听 `mtimeMs` / `size`）；
  - 视口切换：`自适应 (100%)` / `移动端 (390px 居中)` / `桌面宽屏 (1280px)`（窄面板自动等比缩放）；
  - `</> 看源码`（一键在当前面板内预览画面 ↔ HTML 源码无缝切换并支持复制）+ 侧栏标签打开（`com.google.antigravity/toggle-aux-pane`，在 `global` 无侧栏视图或 `-32601` 宿主自动优雅隐藏/降级）；
  - `外部浏览器打开`（`app.openLink()`）。
- **大文件与相对资源支持**：
  - 进程启动绑定 `127.0.0.1` 随机空闲端口 + 192-bit 高熵 `SESSION_TOKEN`，以 `/s/<TOKEN>/<rootId>/<relPath>` 提供受限只读静态服务（仅 `GET`/`HEAD`、`Cache-Control: no-store`、完整 MIME 与 Range 206）；
  - `ui://html-preview/app.html` 动态声明 `_meta.ui.csp.frameDomains: ["http://127.0.0.1:<PORT>"]`；若宿主 CSP 拦截 loopback iframe，自动降级为 app-only 工具 `html_preview_read_chunk` 分块读取并通过 `srcdoc` 渲染。
- **安全边界**：
  - DNS rebinding `Host` 头校验、非法 Token 一律 403、`..` 路径穿越与 symlink 逃逸 `realpath` 双重拦截 403；
  - 禁止读取敏感目录（`~/.ssh`、`~/.gemini`、`~/.gnupg`、`~/.aws`、`~/.kube`、`~/Library/Keychains`、`/etc`、`/System` 等）；
  - App 内部工具均加 `html_preview_*` 前缀且 `visibility: ["app"]` 对模型隐藏；状态持久化于 `${PLUGIN_DATA}/state.json`。

## 安装使用

仓库内置预构建的 `dist/server.mjs` 与 `dist/app.html`，无需额外构建步骤，直接克隆到 Antigravity 插件目录即可生效（需本机已安装 Node.js `>= 20`）：

```bash
git clone https://github.com/codebyelvis/antigravity-html-preview.git ~/.gemini/config/plugins/html-preview
```

> 升级或修改服务端代码后，在 Antigravity Desktop 的 **Plugins → HTML Preview → MCP → preview → `⋮` → Restart** 重启 MCP Server 即可热加载。

## 开发与验收

```bash
cd ~/.gemini/config/plugins/html-preview
npm install
npm run build
npm test
```

如需额外针对本机自定义大型原型 HTML 及同目录相对资源执行端到端核验，可传入环境变量：

```bash
HTML_PREVIEW_REAL_HTML=/path/to/prototype.html \
HTML_PREVIEW_REAL_REL_ASSET=specs/rules.md \
npm test
```

## 致谢

本插件部分架构与设计参考了 MIT 许可的开源项目 `RickyL-2000/local-html-preview` 与 `tobiyoinoyy/antigravity-html-preview`，详见 [LICENSE](./LICENSE) 与 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
