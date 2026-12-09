import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

type ViewportPreset = "auto" | "mobile" | "desktop";
type DrawerTab = "workspace" | "recent" | "browse";
type RenderMode = "http" | "srcdoc";

interface HistoryEntry {
  filePath: string;
  displayPath?: string;
  rootDir: string;
  displayRootDir?: string;
  title: string;
  openedAt: number;
  size?: number;
}

interface UserPrefs {
  viewport: ViewportPreset;
  autoRefresh: boolean;
  lastWorkspace?: string;
}

interface WorkspaceOption {
  label: string;
  path: string;
  displayPath: string;
  source: string;
}

interface ScannedHtmlFile {
  name: string;
  relPath: string;
  path: string;
  displayPath: string;
  size: number;
  mtimeMs: number;
}

interface WorkspaceScanPayload {
  dir: string;
  displayDir: string;
  files: ScannedHtmlFile[];
  truncated: boolean;
  totalScanned: number;
}

interface ActivePreview {
  filePath: string;
  displayPath?: string;
  rootDir: string;
  displayRootDir?: string;
  rootId?: string;
  url: string;
  pingUrl?: string;
  title: string;
  mtimeMs: number;
  size: number;
  canMountParent: boolean;
  isMemoryFallback?: boolean;
}

interface HostFileArg {
  name: string;
  resourceUri: string;
}

interface PreviewPayload {
  mode?: "file" | "picker" | "local";
  file?: HostFileArg | null;
  matched?: boolean;
  active?: ActivePreview | null;
  history?: HistoryEntry[];
  workspaces?: WorkspaceOption[];
  workspaceScan?: WorkspaceScanPayload | null;
  prefs?: UserPrefs;
  error?: string;
  serverOrigin?: string;
  pingUrl?: string;
}

interface BrowseItem {
  name: string;
  path: string;
  kind: "dir" | "html";
  hasIndexHtml?: boolean;
  size?: number;
  mtimeMs: number;
}

interface BrowsePayload {
  dir: string;
  displayDir: string;
  parentDir: string | null;
  items: BrowseItem[];
}

interface ListFilesPayload {
  mode?: "scan" | "browse";
  workspaces?: WorkspaceOption[];
  workspaceScan?: WorkspaceScanPayload;
  browse?: BrowsePayload;
  error?: string;
}

interface StatPayload {
  path?: string;
  exists?: boolean;
  mtimeMs?: number;
  size?: number;
  error?: string;
}

interface ReadChunkPayload {
  path?: string;
  offset?: number;
  bytesRead?: number;
  totalBytes?: number;
  nextOffset?: number;
  done?: boolean;
  chunkBase64?: string;
  error?: string;
}

const app = new App({ name: "HTML Preview", version: "1.0.0" }, {});

// DOM refs
const btnDrawer = document.getElementById("btn-drawer") as HTMLButtonElement;
const pathInput = document.getElementById("path-input") as HTMLInputElement;
const btnOpenPath = document.getElementById("btn-open-path") as HTMLButtonElement;
const btnReload = document.getElementById("btn-reload") as HTMLButtonElement;
const btnAutoRefresh = document.getElementById("btn-auto-refresh") as HTMLButtonElement;
const vpButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-vp]"));
const btnParentRoot = document.getElementById("btn-parent-root") as HTMLButtonElement;
const btnToggleCode = document.getElementById("btn-toggle-code") as HTMLButtonElement;
const btnSource = document.getElementById("btn-source") as HTMLButtonElement;
const btnExternal = document.getElementById("btn-external") as HTMLButtonElement;

const statusBar = document.getElementById("status-bar") as HTMLDivElement;
const statusRoot = document.getElementById("status-root") as HTMLSpanElement;
const statusScale = document.getElementById("status-scale") as HTMLSpanElement;
const statusSize = document.getElementById("status-size") as HTMLSpanElement;
const statusMode = document.getElementById("status-mode") as HTMLSpanElement;

const errorBanner = document.getElementById("error-banner") as HTMLDivElement;
const errorText = document.getElementById("error-text") as HTMLSpanElement;
const errorClose = document.getElementById("error-close") as HTMLButtonElement;

const drawer = document.getElementById("drawer") as HTMLDivElement;
const tabWorkspace = document.getElementById("tab-workspace") as HTMLButtonElement;
const tabRecent = document.getElementById("tab-recent") as HTMLButtonElement;
const tabBrowse = document.getElementById("tab-browse") as HTMLButtonElement;
const btnClearHistory = document.getElementById("btn-clear-history") as HTMLButtonElement;
const btnCloseDrawer = document.getElementById("btn-close-drawer") as HTMLButtonElement;

const panelWorkspace = document.getElementById("panel-workspace") as HTMLDivElement;
const panelRecent = document.getElementById("panel-recent") as HTMLDivElement;
const panelBrowse = document.getElementById("panel-browse") as HTMLDivElement;

const drawerWsChips = document.getElementById("drawer-ws-chips") as HTMLDivElement;
const drawerWsSearch = document.getElementById("drawer-ws-search") as HTMLInputElement;
const btnDrawerRescan = document.getElementById("btn-drawer-rescan") as HTMLButtonElement;
const drawerWsMeta = document.getElementById("drawer-ws-meta") as HTMLDivElement;
const drawerWsList = document.getElementById("drawer-ws-list") as HTMLDivElement;

const recentList = document.getElementById("recent-list") as HTMLDivElement;

const browseRoots = document.getElementById("browse-roots") as HTMLDivElement;
const btnBrowseUp = document.getElementById("btn-browse-up") as HTMLButtonElement;
const browsePath = document.getElementById("browse-path") as HTMLDivElement;
const browseFilter = document.getElementById("browse-filter") as HTMLInputElement;
const browseList = document.getElementById("browse-list") as HTMLDivElement;

const emptyState = document.getElementById("empty-state") as HTMLDivElement;
const homeRecentSection = document.getElementById("home-recent-section") as HTMLDivElement;
const homeRecentCount = document.getElementById("home-recent-count") as HTMLSpanElement;
const emptyRecent = document.getElementById("empty-recent") as HTMLDivElement;
const homeWsMeta = document.getElementById("home-ws-meta") as HTMLSpanElement;
const homeWsChips = document.getElementById("home-ws-chips") as HTMLDivElement;
const homeWsSearch = document.getElementById("home-ws-search") as HTMLInputElement;
const btnHomeRescan = document.getElementById("btn-home-rescan") as HTMLButtonElement;
const btnHomeBrowse = document.getElementById("btn-home-browse") as HTMLButtonElement;
const homeWsList = document.getElementById("home-ws-list") as HTMLDivElement;

const viewportCanvas = document.getElementById("viewport-canvas") as HTMLDivElement;
const frameWrap = document.getElementById("frame-wrap") as HTMLDivElement;
const previewFrame = document.getElementById("preview-frame") as HTMLIFrameElement;

const sourcePanel = document.getElementById("source-panel") as HTMLDivElement;
const sourceMeta = document.getElementById("source-meta") as HTMLSpanElement;
const sourceTextarea = document.getElementById("source-textarea") as HTMLTextAreaElement;
const btnCopySource = document.getElementById("btn-copy-source") as HTMLButtonElement;
const btnBackPreview = document.getElementById("btn-back-preview") as HTMLButtonElement;

const loadingOverlay = document.getElementById("loading-overlay") as HTMLDivElement;
const loadingText = document.getElementById("loading-text") as HTMLSpanElement;
const toastEl = document.getElementById("toast") as HTMLDivElement;

// State
let isConnected = false;
let pendingPayloads: Array<{ source: "input" | "result"; data: unknown }> = [];
let active: ActivePreview | null = null;
let currentHostFile: HostFileArg | null = null;
let lastHandledFileUri = "";
let cachedSourceForKey = "";
let cachedSourceText = "";
let cachedMemoryBytes: Uint8Array | null = null;
let showingSourceView = false;
let fileLoadingInFlight = false;
let frameLoadingGuardTimer: number | null = null;
let serverOrigin = "";
let historyItems: HistoryEntry[] = [];
let workspaces: WorkspaceOption[] = [];
let currentScan: WorkspaceScanPayload | null = null;
let currentBrowse: BrowsePayload | null = null;
let drawerOpen = false;
let activeTab: DrawerTab = "workspace";
let viewportPreset: ViewportPreset = "auto";
let autoRefreshEnabled = false;
let renderMode: RenderMode = "http";
let cspBlockedIframe = false;
let sourceTabSupported = true;
let reloadCounter = 0;
let autoRefreshTimer: number | null = null;
let autoRefreshInFlight = false;
let toastTimer: number | null = null;
let loadSequence = 0;
let activeReqSeq = 0;

function basenameOf(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || filePath;
}

function parentPathOf(dir: string): string | null {
  const isWin = /^[a-zA-Z]:[\\/]/.test(dir);
  const sep = isWin ? "\\" : "/";
  const cleaned = dir.replace(/[\\/]+$/, "");
  if (isWin && /^[a-zA-Z]:$/.test(cleaned)) return null;
  const idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  if (idx < 0) return null;
  if (idx === 0) return "/";
  const parent = cleaned.slice(0, idx);
  if (isWin && /^[a-zA-Z]:$/.test(parent)) return parent + sep;
  return parent;
}

function toFileUri(filePath: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(filePath)) {
    return `file:///${encodeURI(filePath.replace(/\\/g, "/"))}`;
  }
  return `file://${encodeURI(filePath)}`;
}

function joinIndexHtml(dir: string): string {
  const sep = /^[a-zA-Z]:\\/.test(dir) ? "\\" : "/";
  return dir.replace(/[\\/]+$/, "") + sep + "index.html";
}

function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function showError(msg: string | null): void {
  if (!msg) {
    errorBanner.hidden = true;
    errorText.textContent = "";
    return;
  }
  errorText.textContent = msg;
  errorBanner.hidden = false;
}

function showToast(msg: string, warn = false): void {
  toastEl.textContent = msg;
  toastEl.classList.toggle("is-warn", warn);
  toastEl.classList.add("is-visible");
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.classList.remove("is-visible");
  }, 2600);
}

function setLoading(loading: boolean, msg = "正在加载预览…"): void {
  loadingText.textContent = msg;
  loadingOverlay.hidden = !loading;
}

function updateModeBadge(): void {
  if (renderMode === "srcdoc") {
    statusMode.textContent = "srcdoc 降级模式";
    statusMode.className = "badge badge-srcdoc";
    statusMode.title = "宿主 CSP 限制了 loopback iframe，已自动分块读取并通过 srcdoc 渲染";
  } else if (active?.isMemoryFallback) {
    statusMode.textContent = "单文件内存预览";
    statusMode.className = "badge badge-srcdoc";
    statusMode.title = "未在工作区匹配到本地文件路径，已使用内存只读路由渲染（相对资源需手动选择本地路径）";
  } else {
    statusMode.textContent = "Loopback HTTP";
    statusMode.className = "badge badge-http";
    statusMode.title = `通过本地受限静态服务渲染（${serverOrigin}）`;
  }
}

function updateViewportLayout(): void {
  for (const btn of vpButtons) {
    btn.classList.toggle("is-active", btn.dataset.vp === viewportPreset);
  }
  viewportCanvas.dataset.vp = viewportPreset;

  if (viewportPreset === "auto") {
    frameWrap.style.width = "100%";
    frameWrap.style.height = "100%";
    frameWrap.style.transform = "";
    statusScale.hidden = true;
    return;
  }

  const targetWidth = viewportPreset === "desktop" ? 1280 : 390;
  const rect = viewportCanvas.getBoundingClientRect();
  const availWidth = Math.max(220, rect.width - 28);
  const availHeight = Math.max(240, rect.height - 28);
  const scale = targetWidth > availWidth ? availWidth / targetWidth : 1;

  frameWrap.style.width = `${targetWidth}px`;
  frameWrap.style.height = `${Math.floor(availHeight / scale)}px`;
  frameWrap.style.transform = scale < 1 ? `scale(${scale})` : "";

  if (scale < 0.995) {
    statusScale.textContent = `${targetWidth}px · ${Math.round(scale * 100)}%`;
    statusScale.hidden = false;
  } else {
    statusScale.textContent = `${targetWidth}px · 100%`;
    statusScale.hidden = false;
  }
}

function updateToolbarState(): void {
  const hasActive = Boolean(active);
  const hasDiskPath = Boolean(active?.filePath);
  btnReload.disabled = !hasActive;
  btnParentRoot.disabled = !hasActive || !active?.canMountParent;
  btnToggleCode.disabled = !hasActive;
  btnToggleCode.classList.toggle("is-on", showingSourceView);
  btnToggleCode.textContent = showingSourceView ? "返回预览" : "</> 看源码";
  btnSource.disabled = !hasDiskPath;
  btnSource.hidden = !sourceTabSupported;
  btnExternal.disabled = !hasActive;

  btnAutoRefresh.classList.toggle("is-on", autoRefreshEnabled);
  btnAutoRefresh.setAttribute("aria-pressed", String(autoRefreshEnabled));

  if (active) {
    pathInput.value = active.displayPath || active.filePath || active.title;
    const shownRoot = active.displayRootDir || active.rootDir || "单文件内存预览";
    statusRoot.textContent = `根目录: ${shownRoot}`;
    statusRoot.title = `静态资源挂载根目录: ${shownRoot}`;
    const sz = formatBytes(active.size);
    if (sz) {
      statusSize.textContent = sz;
      statusSize.hidden = false;
    } else {
      statusSize.hidden = true;
    }
    updateModeBadge();
    statusBar.hidden = false;
  } else {
    statusBar.hidden = true;
  }

  requestAnimationFrame(updateViewportLayout);
}

function base64ToBytes(b64: string): Uint8Array {
  const fromB64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  if (typeof fromB64 === "function") {
    return fromB64(b64);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  const step = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += step) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoa(parts.join(""));
}

async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
  try {
    if (!globalThis.crypto?.subtle) return null;
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

async function readMountedHtmlText(filePath: string, seq?: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let totalLen = 0;
  let offset = 0;
  let done = false;

  while (!done) {
    if (seq !== undefined && seq !== loadSequence) return "";
    const res = await app.callServerTool({
      name: "html_preview_read_chunk",
      arguments: { path: filePath, offset, length: 262144 },
    });
    const payload = res.structuredContent as ReadChunkPayload | undefined;
    if (res.isError || payload?.error) {
      throw new Error(payload?.error || "分块读取 HTML 失败");
    }
    if (payload?.chunkBase64) {
      const bytes = base64ToBytes(payload.chunkBase64);
      chunks.push(bytes);
      totalLen += bytes.length;
    }
    done = Boolean(payload?.done) || (payload?.bytesRead ?? 0) === 0;
    offset = payload?.nextOffset ?? offset;
  }

  const merged = new Uint8Array(totalLen);
  let cursor = 0;
  for (const c of chunks) {
    merged.set(c, cursor);
    cursor += c.length;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

async function setSourceViewVisible(show: boolean): Promise<void> {
  if (!active) {
    showingSourceView = false;
    sourcePanel.hidden = true;
    return;
  }
  showingSourceView = show;
  if (!show) {
    sourcePanel.hidden = true;
    viewportCanvas.hidden = false;
    updateToolbarState();
    return;
  }

  viewportCanvas.hidden = true;
  sourcePanel.hidden = false;
  updateToolbarState();

  const key = active.filePath || active.url;
  if (cachedSourceForKey === key && cachedSourceText) {
    sourceTextarea.value = cachedSourceText;
    sourceMeta.textContent = `${active.title} · ${formatBytes(active.size)} · ${cachedSourceText.split("\n").length} 行`;
    return;
  }

  if (!active.filePath) {
    if (cachedMemoryBytes && (!cachedSourceText || cachedSourceForKey !== key)) {
      cachedSourceForKey = key;
      cachedSourceText = new TextDecoder("utf-8", { fatal: false }).decode(cachedMemoryBytes);
    }
    sourceTextarea.value = cachedSourceText || "（当前内存预览未缓存源码）";
    sourceMeta.textContent = cachedSourceText
      ? `${active.title} · ${formatBytes(active.size)} · ${cachedSourceText.split("\n").length} 行`
      : `${active.title} · ${formatBytes(active.size)}`;
    return;
  }

  const reqSeq = activeReqSeq;
  const srcSeq = loadSequence;
  const targetPath = active.filePath;
  const targetDisplay = active.displayPath || active.filePath;
  const targetSize = active.size;
  setLoading(true, `正在读取 ${basenameOf(targetPath)} 源码…`);
  try {
    const text = await readMountedHtmlText(targetPath, srcSeq);
    if (!showingSourceView || activeReqSeq !== reqSeq || (active?.filePath || active?.url) !== key) {
      return;
    }
    cachedSourceForKey = key;
    cachedSourceText = text;
    sourceTextarea.value = text;
    sourceMeta.textContent = `${targetDisplay} · ${formatBytes(targetSize)} · ${text.split("\n").length} 行`;
  } catch (err) {
    if (activeReqSeq === reqSeq) {
      showError(`读取源码失败：${err instanceof Error ? err.message : String(err)}`);
    }
  } finally {
    if (activeReqSeq === reqSeq && !fileLoadingInFlight) {
      setLoading(false);
    }
  }
}

async function renderViaSrcdocFallback(target: ActivePreview, seq: number): Promise<void> {
  clearFrameLoadingGuard();
  setLoading(true, `CSP 限制 loopback iframe，正分块读取 ${basenameOf(target.filePath || target.title)}…`);
  try {
    let html = "";
    if (target.filePath) {
      html = await readMountedHtmlText(target.filePath, seq);
    } else if (cachedSourceForKey === target.url && cachedSourceText) {
      html = cachedSourceText;
    } else if (cachedMemoryBytes) {
      cachedSourceForKey = target.url;
      cachedSourceText = new TextDecoder("utf-8", { fatal: false }).decode(cachedMemoryBytes);
      html = cachedSourceText;
    }
    if (seq !== loadSequence) return;
    if (!html && !target.filePath) {
      throw new Error("未缓存单文件源码，无法进行 srcdoc 降级渲染");
    }

    renderMode = "srcdoc";
    showingSourceView = false;
    sourcePanel.hidden = true;
    emptyState.hidden = true;
    viewportCanvas.hidden = false;
    // Isolate srcdoc from the MCP App shell origin (intentionally omit allow-same-origin).
    previewFrame.setAttribute("sandbox", "allow-scripts allow-popups allow-modals allow-forms");
    previewFrame.removeAttribute("src");
    previewFrame.srcdoc = html;
    updateModeBadge();
    setLoading(false);
    showToast("检测到宿主 CSP 限制 loopback iframe，已切换为 srcdoc 分块降级渲染", true);
    requestAnimationFrame(updateViewportLayout);
  } catch (err) {
    setLoading(false);
    showError(`srcdoc 降级渲染失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

function clearFrameLoadingGuard(): void {
  if (frameLoadingGuardTimer !== null) {
    window.clearTimeout(frameLoadingGuardTimer);
    frameLoadingGuardTimer = null;
  }
}

function loadActivePreview(target: ActivePreview, bustCache = false): void {
  const seq = ++loadSequence;
  showingSourceView = false;
  sourcePanel.hidden = true;
  emptyState.hidden = true;
  viewportCanvas.hidden = false;

  if (cspBlockedIframe) {
    clearFrameLoadingGuard();
    void renderViaSrcdocFallback(target, seq);
    return;
  }

  renderMode = "http";
  updateModeBadge();
  const nextUrl = bustCache
    ? `${target.url}${target.url.includes("?") ? "&" : "?"}_r=${++reloadCounter}`
    : target.url;
  setLoading(true, `正在渲染 ${basenameOf(target.filePath || target.title)}…`);
  clearFrameLoadingGuard();
  frameLoadingGuardTimer = window.setTimeout(() => {
    frameLoadingGuardTimer = null;
    if (!fileLoadingInFlight) setLoading(false);
  }, 1500);
  previewFrame.removeAttribute("sandbox");
  previewFrame.removeAttribute("srcdoc");
  previewFrame.src = nextUrl;
  requestAnimationFrame(updateViewportLayout);
}

async function loadFromAntigravityFile(file: HostFileArg): Promise<void> {
  const reqSeq = ++activeReqSeq;
  currentHostFile = file;
  fileLoadingInFlight = true;
  emptyState.hidden = true;
  showError(null);
  setLoading(true, `正在加载 ${file.name}…`);
  try {
    const readRes = await app.readServerResource({ uri: file.resourceUri });
    if (reqSeq !== activeReqSeq) return;
    const first = readRes?.contents?.[0] as
      | { blob?: string; text?: string; mimeType?: string }
      | undefined;
    if (!first) {
      throw new Error("宿主未返回文件内容");
    }

    let bytes: Uint8Array;
    if (typeof first.blob === "string") {
      bytes = base64ToBytes(first.blob);
    } else if (typeof first.text === "string") {
      bytes = new TextEncoder().encode(first.text);
    } else {
      throw new Error("不支持的文件资源格式");
    }

    // 1. Try zero-copy SHA-256 local file match so relative assets & fetch('*.md') work natively.
    // Source text is decoded lazily on demand instead of blocking initial preview.
    const hash = await sha256Hex(bytes);
    if (reqSeq !== activeReqSeq) return;
    if (hash) {
      const matchRes = await app.callServerTool({
        name: "html_preview_match_file",
        arguments: {
          name: file.name,
          sha256: hash,
          size: bytes.byteLength,
        },
      });
      if (reqSeq !== activeReqSeq) return;
      const matchPayload = matchRes.structuredContent as PreviewPayload | undefined;
      if (!matchRes.isError && matchPayload?.matched && matchPayload.active) {
        cachedMemoryBytes = null;
        cachedSourceForKey = "";
        cachedSourceText = "";
        fileLoadingInFlight = false;
        applyPreviewPayload(matchPayload, true);
        return;
      }
    }

    // 2. Fallback: bounded parallel chunked upload (<=256 KiB each) for single-file memory HTTP preview.
    const chunkSize = 262_144;
    const totalChunks = Math.max(1, Math.ceil(bytes.byteLength / chunkSize));
    const uploadId = `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const concurrency = Math.min(4, totalChunks);
    let nextChunk = 0;
    let aborted = false;
    let finalPayload: PreviewPayload | undefined;

    const uploadWorker = async (): Promise<void> => {
      while (!aborted && reqSeq === activeReqSeq) {
        const i = nextChunk++;
        if (i >= totalChunks) return;
        const slice = bytes.subarray(i * chunkSize, Math.min(bytes.byteLength, (i + 1) * chunkSize));
        try {
          const upRes = await app.callServerTool({
            name: "html_preview_upload_memory_chunk",
            arguments: {
              uploadId,
              name: file.name,
              chunkIndex: i,
              totalChunks,
              chunkBase64: bytesToBase64(slice),
            },
          });
          if (aborted || reqSeq !== activeReqSeq) return;
          if (upRes.isError) {
            aborted = true;
            throw new Error(
              (upRes.structuredContent as { error?: string } | undefined)?.error || "上传预览内容失败",
            );
          }
          const payload = upRes.structuredContent as (PreviewPayload & { done?: boolean }) | undefined;
          if (payload?.done && payload.active) {
            finalPayload = payload;
          }
        } catch (err) {
          aborted = true;
          throw err;
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => uploadWorker()));
    if (reqSeq !== activeReqSeq) return;

    if (!finalPayload?.active) {
      throw new Error("未能建立单文件内存预览会话");
    }
    cachedMemoryBytes = bytes;
    cachedSourceForKey = "";
    cachedSourceText = "";
    fileLoadingInFlight = false;
    applyPreviewPayload(finalPayload, true);
    showToast("已打开单文件内存预览；若需加载同目录相对资源，请在顶部输入或选择本地路径", true);
  } catch (err) {
    if (reqSeq !== activeReqSeq) return;
    fileLoadingInFlight = false;
    lastHandledFileUri = "";
    setLoading(false);
    if (!active) emptyState.hidden = false;
    showError(`打开 HTML 文件失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

// Detect host CSP blocking loopback frame-src in real time and degrade cleanly to srcdoc.
window.addEventListener("securitypolicyviolation", (event) => {
  const directive = (event.effectiveDirective || event.violatedDirective || "").toLowerCase();
  const blocked = (event.blockedURI || "").toLowerCase();
  if (
    active &&
    !cspBlockedIframe &&
    (directive.startsWith("frame-src") || directive.startsWith("default-src")) &&
    serverOrigin &&
    (blocked.startsWith(serverOrigin.toLowerCase()) || blocked.includes("127.0.0.1"))
  ) {
    cspBlockedIframe = true;
    void renderViaSrcdocFallback(active, ++loadSequence);
  }
});

previewFrame.addEventListener("load", () => {
  clearFrameLoadingGuard();
  if (!fileLoadingInFlight) {
    setLoading(false);
  }
});

previewFrame.addEventListener("error", () => {
  if (active && !cspBlockedIframe && renderMode === "http") {
    cspBlockedIframe = true;
    void renderViaSrcdocFallback(active, ++loadSequence);
  }
});

function renderRecentLists(): void {
  recentList.innerHTML = "";
  emptyRecent.innerHTML = "";

  if (!historyItems.length) {
    const empty = document.createElement("div");
    empty.className = "muted-note";
    empty.textContent = "暂无最近预览记录。可从工作区选择或粘贴本地 HTML 路径。";
    recentList.appendChild(empty);
    btnClearHistory.hidden = true;
    homeRecentSection.hidden = true;
    return;
  }

  btnClearHistory.hidden = false;
  homeRecentSection.hidden = false;
  homeRecentCount.textContent = `共 ${historyItems.length} 条`;

  const makeRow = (item: HistoryEntry, showDelete: boolean): HTMLElement => {
    const row = document.createElement("div");
    row.className = "list-row" + (active?.filePath === item.filePath ? " is-active" : "");

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "list-main";
    btn.addEventListener("click", () => {
      void openLocalHtml(item.filePath, item.rootDir);
    });

    const titleEl = document.createElement("div");
    titleEl.className = "list-title";
    titleEl.textContent = item.title || basenameOf(item.filePath);

    const subEl = document.createElement("div");
    subEl.className = "list-sub";
    const sizeLabel = formatBytes(item.size);
    subEl.textContent = `${item.displayPath || item.filePath}${sizeLabel ? ` · ${sizeLabel}` : ""}`;

    btn.appendChild(titleEl);
    btn.appendChild(subEl);
    row.appendChild(btn);

    if (showDelete) {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "icon-btn subtle";
      del.title = "从最近记录中移除";
      del.textContent = "×";
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        void persistState({ removeHistoryPath: item.filePath });
      });
      row.appendChild(del);
    }

    return row;
  };

  for (const item of historyItems) {
    recentList.appendChild(makeRow(item, true));
  }
  for (const item of historyItems.slice(0, 6)) {
    emptyRecent.appendChild(makeRow(item, false));
  }
}

function renderWorkspaceChips(container: HTMLElement, onSelect: (dir: string) => void): void {
  container.innerHTML = "";
  for (const ws of workspaces) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip" + (currentScan?.dir === ws.path ? " is-active" : "");
    chip.textContent = ws.label;
    chip.title = ws.displayPath;
    chip.addEventListener("click", () => onSelect(ws.path));
    container.appendChild(chip);
  }
}

function renderWorkspaceFileList(
  listEl: HTMLElement,
  metaEl: HTMLElement,
  query: string,
): void {
  listEl.innerHTML = "";
  if (!currentScan) {
    metaEl.textContent = "尚未扫描工作区";
    const note = document.createElement("div");
    note.className = "muted-note";
    note.textContent = "点击上方工作区或「刷新列表」扫描 .html / .htm 文件。";
    listEl.appendChild(note);
    return;
  }

  const q = query.trim().toLowerCase();
  const filtered = currentScan.files.filter(
    (f) => !q || f.name.toLowerCase().includes(q) || f.relPath.toLowerCase().includes(q),
  );

  metaEl.textContent = `${currentScan.displayDir} · 命中 ${filtered.length}/${currentScan.files.length} 个 HTML${currentScan.truncated ? "（已达扫描上限）" : ""}`;
  metaEl.title = currentScan.displayDir;

  if (!filtered.length) {
    const note = document.createElement("div");
    note.className = "muted-note";
    note.textContent = q
      ? `未找到匹配「${query.trim()}」的 HTML 文件。`
      : "当前工作区未发现 .html / .htm 文件，可切换工作区或使用「目录浏览」。";
    listEl.appendChild(note);
    return;
  }

  for (const file of filtered) {
    const row = document.createElement("div");
    row.className = "list-row" + (active?.filePath === file.path ? " is-active" : "");

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "list-main";
    btn.addEventListener("click", () => {
      void openLocalHtml(file.path);
    });

    const titleEl = document.createElement("div");
    titleEl.className = "list-title";
    titleEl.textContent = file.name;

    const subEl = document.createElement("div");
    subEl.className = "list-sub";
    const sz = formatBytes(file.size);
    subEl.textContent = `${file.relPath}${sz ? ` · ${sz}` : ""}`;

    btn.appendChild(titleEl);
    btn.appendChild(subEl);
    row.appendChild(btn);
    listEl.appendChild(row);
  }
}

function renderWorkspaceViews(): void {
  const onSelectWs = (dir: string) => void loadWorkspaceScan(dir);
  renderWorkspaceChips(drawerWsChips, onSelectWs);
  renderWorkspaceChips(homeWsChips, onSelectWs);
  renderWorkspaceFileList(drawerWsList, drawerWsMeta, drawerWsSearch.value);
  renderWorkspaceFileList(homeWsList, homeWsMeta, homeWsSearch.value);
}

function renderBrowse(): void {
  browseRoots.innerHTML = "";
  browseList.innerHTML = "";

  for (const ws of workspaces) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip" + (currentBrowse?.dir === ws.path ? " is-active" : "");
    chip.textContent = ws.label;
    chip.title = ws.displayPath;
    chip.addEventListener("click", () => void loadDirectory(ws.path));
    browseRoots.appendChild(chip);
  }

  if (!currentBrowse) return;

  browsePath.textContent = currentBrowse.displayDir || currentBrowse.dir;
  browsePath.title = currentBrowse.displayDir || currentBrowse.dir;
  btnBrowseUp.disabled = !currentBrowse.parentDir;

  const q = browseFilter.value.trim().toLowerCase();
  const items = currentBrowse.items.filter((i) => !q || i.name.toLowerCase().includes(q));

  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "muted-note";
    empty.textContent = q ? "当前目录无匹配项。" : "该目录暂无 HTML 文件或子目录。";
    browseList.appendChild(empty);
    return;
  }

  for (const item of items) {
    const row = document.createElement("div");
    row.className = "list-row";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "list-main browse-btn";

    const badge = document.createElement("span");
    badge.className = "item-badge " + (item.kind === "html" ? "badge-html" : "badge-dir");
    badge.textContent = item.kind === "html" ? "HTML" : "DIR";

    const name = document.createElement("span");
    name.textContent = item.name;
    name.style.overflow = "hidden";
    name.style.textOverflow = "ellipsis";
    name.style.whiteSpace = "nowrap";

    btn.appendChild(badge);
    btn.appendChild(name);

    if (item.kind === "html") {
      btn.addEventListener("click", () => void openLocalHtml(item.path));
      row.appendChild(btn);
    } else {
      btn.addEventListener("click", () => void loadDirectory(item.path));
      row.appendChild(btn);
      if (item.hasIndexHtml) {
        const quickOpen = document.createElement("button");
        quickOpen.type = "button";
        quickOpen.className = "pill-btn";
        quickOpen.textContent = "预览 index.html";
        quickOpen.addEventListener("click", (e) => {
          e.stopPropagation();
          void openLocalHtml(joinIndexHtml(item.path));
        });
        row.appendChild(quickOpen);
      }
    }

    browseList.appendChild(row);
  }
}

function setDrawer(open: boolean, tab?: DrawerTab): void {
  drawerOpen = open;
  if (tab) activeTab = tab;
  drawer.hidden = !drawerOpen;
  btnDrawer.setAttribute("aria-expanded", String(drawerOpen));
  tabWorkspace.classList.toggle("is-active", activeTab === "workspace");
  tabRecent.classList.toggle("is-active", activeTab === "recent");
  tabBrowse.classList.toggle("is-active", activeTab === "browse");
  panelWorkspace.hidden = activeTab !== "workspace";
  panelRecent.hidden = activeTab !== "recent";
  panelBrowse.hidden = activeTab !== "browse";
  btnClearHistory.hidden = !(activeTab === "recent" && historyItems.length > 0);

  if (drawerOpen && activeTab === "workspace" && !currentScan) {
    void loadWorkspaceScan(workspaces[0]?.path || active?.rootDir);
  }
  if (drawerOpen && activeTab === "browse" && !currentBrowse) {
    void loadDirectory(active?.rootDir || currentScan?.dir || workspaces[0]?.path);
  }
}

function stopAutoRefreshLoop(): void {
  if (autoRefreshTimer !== null) {
    window.clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
}

function pollAutoRefreshOnce(): void {
  if (document.hidden || autoRefreshInFlight || !active || !active.filePath) return;
  autoRefreshInFlight = true;
  const watchedPath = active.filePath;
  void app
    .callServerTool({
      name: "html_preview_stat",
      arguments: { path: watchedPath },
    })
    .then((res) => {
      const payload = res.structuredContent as StatPayload | undefined;
      if (!active || active.filePath !== watchedPath || !payload?.exists) return;
      const mtimeChanged = typeof payload.mtimeMs === "number" && payload.mtimeMs !== active.mtimeMs;
      const sizeChanged = typeof payload.size === "number" && payload.size !== active.size;
      if (mtimeChanged || sizeChanged) {
        active = {
          ...active,
          mtimeMs: payload.mtimeMs ?? active.mtimeMs,
          size: payload.size ?? active.size,
        };
        cachedSourceForKey = "";
        cachedSourceText = "";
        updateToolbarState();
        loadActivePreview(active, true);
        showToast(`检测到 ${basenameOf(active.filePath)} 变更，已自动刷新`);
      }
    })
    .catch(() => {
      // Ignore transient polling errors.
    })
    .finally(() => {
      autoRefreshInFlight = false;
    });
}

function syncAutoRefreshLoop(): void {
  stopAutoRefreshLoop();
  if (!autoRefreshEnabled || !active || !active.filePath) return;
  autoRefreshTimer = window.setInterval(pollAutoRefreshOnce, 1500);
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && autoRefreshEnabled && active?.filePath) {
    pollAutoRefreshOnce();
  }
});

function applyPrefs(prefs?: UserPrefs): void {
  if (!prefs) return;
  if (prefs.viewport === "auto" || prefs.viewport === "mobile" || prefs.viewport === "desktop") {
    viewportPreset = prefs.viewport;
  }
  if (typeof prefs.autoRefresh === "boolean") {
    autoRefreshEnabled = prefs.autoRefresh;
  }
}

function applyPreviewPayload(
  payload: PreviewPayload | undefined,
  closeDrawerOnSuccess = false,
  keepLoading = false,
): void {
  if (!keepLoading && !fileLoadingInFlight) {
    setLoading(false);
  }
  if (!payload) return;

  if (payload.serverOrigin) serverOrigin = payload.serverOrigin;
  if (Array.isArray(payload.history)) historyItems = payload.history;
  if (Array.isArray(payload.workspaces)) workspaces = payload.workspaces;
  if (payload.workspaceScan) currentScan = payload.workspaceScan;
  if (payload.prefs) applyPrefs(payload.prefs);

  if (payload.error) {
    showError(payload.error);
  } else {
    showError(null);
  }

  if (payload.active) {
    const prevUrl = active?.url;
    const prevMtime = active?.mtimeMs;
    active = payload.active;
    const shouldBust = prevUrl === active.url && prevMtime !== active.mtimeMs;
    if (active.filePath) {
      cachedMemoryBytes = null;
    }
    if (shouldBust) {
      cachedSourceForKey = "";
      cachedSourceText = "";
    }
    loadActivePreview(active, shouldBust);
    if (closeDrawerOnSuccess) setDrawer(false);
  } else if (payload.active === null && payload.mode !== "file" && !active) {
    viewportCanvas.hidden = true;
    emptyState.hidden = false;
  } else if (payload.mode === "file" && !payload.file && !active) {
    viewportCanvas.hidden = true;
    emptyState.hidden = false;
  }

  updateToolbarState();
  renderRecentLists();
  renderWorkspaceViews();
  syncAutoRefreshLoop();
}

async function openLocalHtml(filePath: string, rootDir?: string): Promise<void> {
  const trimmed = filePath.trim();
  if (!trimmed) return;
  const reqSeq = ++activeReqSeq;
  fileLoadingInFlight = false;
  lastHandledFileUri = "";
  showError(null);
  setLoading(true, `正在打开 ${basenameOf(trimmed)}…`);
  try {
    const result = await app.callServerTool({
      name: "html_preview_open",
      arguments: rootDir ? { path: trimmed, rootDir } : { path: trimmed },
    });
    if (reqSeq !== activeReqSeq) return;
    const payload = result.structuredContent as PreviewPayload | undefined;
    applyPreviewPayload(payload, true);
  } catch (err) {
    if (reqSeq !== activeReqSeq) return;
    setLoading(false);
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function loadWorkspaceScan(dir?: string, query?: string): Promise<void> {
  try {
    const args: Record<string, string> = { mode: "scan" };
    if (dir) args.dir = dir;
    if (query?.trim()) args.query = query.trim();
    const res = await app.callServerTool({
      name: "html_preview_list_files",
      arguments: args,
    });
    const payload = res.structuredContent as ListFilesPayload | undefined;
    if (res.isError || payload?.error) {
      showError(payload?.error || "扫描工作区 HTML 失败");
      return;
    }
    if (Array.isArray(payload?.workspaces)) workspaces = payload.workspaces;
    if (payload?.workspaceScan) currentScan = payload.workspaceScan;
    renderWorkspaceViews();
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function loadDirectory(dir?: string): Promise<void> {
  try {
    const args: Record<string, string> = { mode: "browse" };
    if (dir) args.dir = dir;
    const res = await app.callServerTool({
      name: "html_preview_list_files",
      arguments: args,
    });
    const payload = res.structuredContent as ListFilesPayload | undefined;
    if (res.isError || payload?.error) {
      showError(payload?.error || "读取目录失败");
      return;
    }
    if (Array.isArray(payload?.workspaces)) workspaces = payload.workspaces;
    if (payload?.browse) {
      currentBrowse = payload.browse;
      browseFilter.value = "";
      renderBrowse();
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function persistState(patch: {
  viewport?: ViewportPreset;
  autoRefresh?: boolean;
  lastWorkspace?: string;
  removeHistoryPath?: string;
  clearHistory?: boolean;
}): Promise<void> {
  try {
    const res = await app.callServerTool({
      name: "html_preview_state",
      arguments: patch,
    });
    const payload = res.structuredContent as { history?: HistoryEntry[]; prefs?: UserPrefs } | undefined;
    if (Array.isArray(payload?.history)) {
      historyItems = payload.history;
      renderRecentLists();
      btnClearHistory.hidden = !(activeTab === "recent" && historyItems.length > 0);
    }
    if (payload?.prefs) {
      applyPrefs(payload.prefs);
      updateToolbarState();
      syncAutoRefreshLoop();
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

function applyHostContext(ctx: ReturnType<App["getHostContext"]>): void {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  const maxHeight = ctx.containerDimensions?.maxHeight;
  if (typeof maxHeight === "number" && maxHeight > 0) {
    document.documentElement.style.height = `${Math.min(760, Math.max(420, maxHeight))}px`;
  } else {
    document.documentElement.style.height = "100%";
  }
  requestAnimationFrame(updateViewportLayout);
}

function handleIncomingPayload(source: "input" | "result", raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  if (!isConnected) {
    pendingPayloads.push({ source, data: raw });
    return;
  }

  const obj = raw as Record<string, unknown>;
  const fileObj = obj.file as HostFileArg | undefined;
  if (fileObj && typeof fileObj.resourceUri === "string" && fileObj.resourceUri) {
    if (source === "result") {
      applyPreviewPayload(obj as PreviewPayload, false, true);
    }
    if (lastHandledFileUri === fileObj.resourceUri) return;
    lastHandledFileUri = fileObj.resourceUri;
    void loadFromAntigravityFile({
      name: typeof fileObj.name === "string" && fileObj.name ? fileObj.name : "preview.html",
      resourceUri: fileObj.resourceUri,
    });
    return;
  }

  if (source === "input") {
    const p = typeof obj.path === "string" ? obj.path : "";
    if (p) {
      pathInput.value = p;
      emptyState.hidden = true;
      setLoading(true, `正在准备预览 ${basenameOf(p)}…`);
    }
    return;
  }

  applyPreviewPayload(obj as PreviewPayload, true);
}

// Register all MCP App handlers BEFORE app.connect() so initial tool input/result are never missed.
app.ontoolinput = ({ arguments: args }) => {
  handleIncomingPayload("input", args);
};

app.ontoolresult = (result) => {
  handleIncomingPayload("result", result.structuredContent);
};

app.ontoolcancelled = () => {
  setLoading(false);
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

// Resize observer keeps 390px / 1280px presets scaled smoothly inside narrow panes.
const resizeObserver = new ResizeObserver(() => {
  if (viewportPreset !== "auto") updateViewportLayout();
});
resizeObserver.observe(viewportCanvas);

// Toolbar & UI bindings
btnOpenPath.addEventListener("click", () => {
  void openLocalHtml(pathInput.value);
});
pathInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void openLocalHtml(pathInput.value);
  }
});

btnDrawer.addEventListener("click", () => setDrawer(!drawerOpen));
btnCloseDrawer.addEventListener("click", () => setDrawer(false));

tabWorkspace.addEventListener("click", () => setDrawer(true, "workspace"));
tabRecent.addEventListener("click", () => setDrawer(true, "recent"));
tabBrowse.addEventListener("click", () => {
  setDrawer(true, "browse");
  void loadDirectory(currentBrowse?.dir || active?.rootDir || currentScan?.dir || workspaces[0]?.path);
});

drawerWsSearch.addEventListener("input", () => {
  homeWsSearch.value = drawerWsSearch.value;
  renderWorkspaceViews();
});
homeWsSearch.addEventListener("input", () => {
  drawerWsSearch.value = homeWsSearch.value;
  renderWorkspaceViews();
});

btnDrawerRescan.addEventListener("click", () => {
  void loadWorkspaceScan(currentScan?.dir || workspaces[0]?.path);
});
btnHomeRescan.addEventListener("click", () => {
  void loadWorkspaceScan(currentScan?.dir || workspaces[0]?.path);
});
btnHomeBrowse.addEventListener("click", () => {
  setDrawer(true, "browse");
  void loadDirectory(currentScan?.dir || workspaces[0]?.path);
});

btnBrowseUp.addEventListener("click", () => {
  if (currentBrowse?.parentDir) {
    void loadDirectory(currentBrowse.parentDir);
  }
});
browseFilter.addEventListener("input", () => renderBrowse());

btnClearHistory.addEventListener("click", () => {
  void persistState({ clearHistory: true });
});

btnReload.addEventListener("click", () => {
  if (!active) return;
  if (active.isMemoryFallback && currentHostFile) {
    lastHandledFileUri = "";
    void loadFromAntigravityFile(currentHostFile);
    return;
  }
  cachedSourceForKey = "";
  cachedSourceText = "";
  loadActivePreview(active, true);
  showToast("已刷新预览");
});

btnToggleCode.addEventListener("click", () => {
  void setSourceViewVisible(!showingSourceView);
});
btnBackPreview.addEventListener("click", () => {
  void setSourceViewVisible(false);
});
btnCopySource.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(sourceTextarea.value);
    showToast("已复制 HTML 源码");
  } catch {
    sourceTextarea.select();
    document.execCommand("copy");
    showToast("已复制 HTML 源码");
  }
});

btnAutoRefresh.addEventListener("click", () => {
  autoRefreshEnabled = !autoRefreshEnabled;
  updateToolbarState();
  syncAutoRefreshLoop();
  void persistState({ autoRefresh: autoRefreshEnabled });
  showToast(autoRefreshEnabled ? "已开启文件变更自动刷新" : "已关闭自动刷新");
});

for (const btn of vpButtons) {
  btn.addEventListener("click", () => {
    const next = btn.dataset.vp as ViewportPreset | undefined;
    if (!next || next === viewportPreset) return;
    viewportPreset = next;
    updateViewportLayout();
    void persistState({ viewport: next });
  });
}

btnParentRoot.addEventListener("click", () => {
  if (!active) return;
  const parent = parentPathOf(active.rootDir);
  if (parent) {
    void openLocalHtml(active.filePath, parent);
  }
});

btnSource.addEventListener("click", async () => {
  if (!active?.filePath) return;
  const uri = toFileUri(active.filePath);
  try {
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
    if (res.isError) {
      showToast("当前视图无工作区侧栏或该文件不支持侧栏源码打开，可改用外部浏览器", true);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = typeof err === "object" && err && "code" in err ? (err as { code?: number }).code : undefined;
    if (code === -32601 || msg.includes("-32601") || /method not found/i.test(msg)) {
      sourceTabSupported = false;
      btnSource.hidden = true;
      showToast("当前宿主不支持侧栏打开源码，已自动隐藏该按钮", true);
    } else {
      showToast(`打开源码失败：${msg}`, true);
    }
  }
});

btnExternal.addEventListener("click", async () => {
  if (!active) return;
  try {
    await app.openLink({ url: active.url });
  } catch (err) {
    showError(`无法在外部浏览器打开：${err instanceof Error ? err.message : String(err)}`);
  }
});

errorClose.addEventListener("click", () => showError(null));

updateToolbarState();

(async () => {
  try {
    await app.connect();
    isConnected = true;
    applyHostContext(app.getHostContext());

    // Global views have no conversation/side pane (neither message nor updateModelContext capability).
    const caps = app.getHostCapabilities();
    if (caps && !caps.message && !caps.updateModelContext) {
      sourceTabSupported = false;
      updateToolbarState();
    }

    const queued = pendingPayloads;
    pendingPayloads = [];
    for (const item of queued) {
      handleIncomingPayload(item.source, item.data);
    }
  } catch (err) {
    showError(`连接 Antigravity 宿主失败：${err instanceof Error ? err.message : String(err)}`);
  }
})();
