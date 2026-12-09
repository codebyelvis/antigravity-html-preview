import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const execFileAsync = promisify(execFile);

const APP_URI = "ui://html-preview/app.html";
const SERVER_NAME = "html-preview";
const SERVER_VERSION = "1.0.0";
const MAX_HISTORY = 30;
const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_VISITED = 6000;
const MAX_SCAN_RESULTS = 300;
const DEFAULT_CHUNK_BYTES = 262_144; // 256 KiB, safely below 1 MiB CallToolResult cap
const MAX_CHUNK_BYTES = 393_216; // 384 KiB
const MAX_MEMORY_MOUNTS = 24;
const MAX_MEMORY_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB (matches AGY file resource cap)
const MAX_PENDING_UPLOADS = 8;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".xhtml": "application/xhtml+xml; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".weba": "audio/webm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".wasm": "application/wasm",
};

const SENSITIVE_HOME_SEGMENTS = new Set([
  ".ssh",
  ".gemini",
  ".gnupg",
  ".aws",
  ".kube",
  ".azure",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".docker",
  ".git-credentials",
  ".bash_history",
  ".zsh_history",
]);

const SENSITIVE_POSIX_PREFIXES = [
  "/etc",
  "/private/etc",
  "/var/root",
  "/private/var/root",
  "/System",
  "/proc",
  "/sys",
  "/dev",
];

const IGNORED_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "target",
  "out",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  "Pods",
  "DerivedData",
  "coverage",
  ".gradle",
  ".idea",
  ".cache",
  ".local-runtime",
  "vendor",
]);

type ViewportPreset = "auto" | "mobile" | "desktop";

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

interface PersistedState {
  history: HistoryEntry[];
  prefs: UserPrefs;
}

interface WorkspaceOption {
  label: string;
  path: string;
  displayPath: string;
  source: "param" | "mcp-root" | "cwd" | "recent" | "project" | "fallback";
}

interface ScannedHtmlFile {
  name: string;
  relPath: string;
  path: string;
  displayPath: string;
  size: number;
  mtimeMs: number;
}

interface BrowseItem {
  name: string;
  path: string;
  kind: "dir" | "html";
  hasIndexHtml?: boolean;
  size?: number;
  mtimeMs: number;
}

interface CliConfig {
  dataDir: string;
  appHtmlPath: string;
  allowedRoots: string[];
}

function expandInputPath(raw: string): string {
  let trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed.startsWith("file://")) {
    try {
      trimmed = fileURLToPath(trimmed);
    } catch {
      trimmed = decodeURIComponent(trimmed.replace(/^file:\/\//, ""));
    }
  }
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function parseArgs(argv: string[]): CliConfig {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  let dataDir = path.join(os.homedir(), ".gemini", "config", "plugin-data", SERVER_NAME);
  let appHtmlPath = process.env.HTML_PREVIEW_APP_HTML || path.join(scriptDir, "app.html");
  const rawRoots: string[] = [];

  if (process.env.HTML_PREVIEW_ALLOW_ROOTS) {
    for (const part of process.env.HTML_PREVIEW_ALLOW_ROOTS.split(path.delimiter)) {
      if (part.trim()) rawRoots.push(part.trim());
    }
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--app-html" && argv[i + 1]) {
      appHtmlPath = argv[++i];
    } else if (arg.startsWith("--app-html=")) {
      appHtmlPath = arg.slice("--app-html=".length);
    } else if (arg === "--allow-root" && argv[i + 1]) {
      rawRoots.push(argv[++i]);
    } else if (arg.startsWith("--allow-root=")) {
      rawRoots.push(arg.slice("--allow-root=".length));
    }
  }

  const allowedRoots: string[] = [];
  for (const r of rawRoots) {
    try {
      allowedRoots.push(canonicalRealpath(expandInputPath(r)));
    } catch {
      // Ignore non-existent roots at startup.
    }
  }

  return { dataDir, appHtmlPath, allowedRoots };
}

function canonicalRealpath(p: string): string {
  return typeof fs.realpathSync.native === "function"
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
}

function normalizeForCompare(p: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p;
}

function isInsideDir(candidate: string, dir: string): boolean {
  const rel = path.relative(normalizeForCompare(dir), normalizeForCompare(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isSensitivePath(realPath: string): boolean {
  const normReal = normalizeForCompare(realPath);
  try {
    const home = canonicalRealpath(os.homedir());
    if (isInsideDir(realPath, home) && normalizeForCompare(realPath) !== normalizeForCompare(home)) {
      const rel = path.relative(normalizeForCompare(home), normReal);
      const parts = rel.split(path.sep);
      const first = (parts[0] || "").toLowerCase();
      const second = (parts[1] || "").toLowerCase();
      if (SENSITIVE_HOME_SEGMENTS.has(first)) return true;
      if (first === ".config" && (second === "gcloud" || second === "gh")) return true;
      if (
        process.platform === "darwin" &&
        first === "library" &&
        (second === "keychains" || second === "cookies")
      ) {
        return true;
      }
    }
  } catch {
    // Ignore home resolution errors.
  }

  if (process.platform === "win32") {
    const winRoot = process.env.SystemRoot || "C:\\Windows";
    for (const sub of ["System32", "SysWOW64"]) {
      if (isInsideDir(realPath, path.join(winRoot, sub))) return true;
    }
  } else {
    for (const prefix of SENSITIVE_POSIX_PREFIXES) {
      if (isInsideDir(realPath, prefix)) return true;
    }
  }

  return false;
}

function isAllowedByRoots(realPath: string, allowedRoots: string[]): boolean {
  if (!allowedRoots.length) return true;
  return allowedRoots.some((root) => isInsideDir(realPath, root));
}

function toDisplayPath(realPath: string): string {
  try {
    const home = canonicalRealpath(os.homedir());
    if (normalizeForCompare(realPath) === normalizeForCompare(home)) return "~";
    if (isInsideDir(realPath, home)) {
      return "~" + path.sep + path.relative(home, realPath);
    }
  } catch {
    // Ignore.
  }
  return realPath;
}

function guessMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || "application/octet-stream";
}

function encodeUrlSegments(relPosixPath: string): string {
  return relPosixPath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function tokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractHtmlTitle(filePath: string): string | null {
  let fd = -1;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(16_384);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead).toString("utf8");
    const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head);
    if (!match) return null;
    const cleaned = match[1].replace(/\s+/g, " ").trim();
    return cleaned.slice(0, 120) || null;
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore.
      }
    }
  }
}

class StateStore {
  private readonly filePath: string;
  private state: PersistedState = {
    history: [],
    prefs: { viewport: "auto", autoRefresh: false },
  };

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "state.json");
    this.load();
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        const rawHist = Array.isArray(parsed.history) ? parsed.history : [];
        const history = rawHist
          .filter(
            (e: unknown): e is HistoryEntry =>
              Boolean(e) &&
              typeof (e as HistoryEntry).filePath === "string" &&
              typeof (e as HistoryEntry).rootDir === "string" &&
              typeof (e as HistoryEntry).title === "string" &&
              typeof (e as HistoryEntry).openedAt === "number",
          )
          .slice(0, MAX_HISTORY);

        const rawPrefs = parsed.prefs && typeof parsed.prefs === "object" ? parsed.prefs : {};
        const viewport: ViewportPreset =
          rawPrefs.viewport === "mobile" || rawPrefs.viewport === "desktop" ? rawPrefs.viewport : "auto";
        const autoRefresh = Boolean(rawPrefs.autoRefresh);
        const lastWorkspace =
          typeof rawPrefs.lastWorkspace === "string" && rawPrefs.lastWorkspace.trim()
            ? rawPrefs.lastWorkspace.trim()
            : undefined;

        this.state = {
          history,
          prefs: { viewport, autoRefresh, lastWorkspace },
        };
      }
    } catch {
      this.state = {
        history: [],
        prefs: { viewport: "auto", autoRefresh: false },
      };
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      console.error("[html-preview] Failed to persist state:", err);
    }
  }

  listHistory(): HistoryEntry[] {
    return this.state.history
      .filter((e) => {
        try {
          const real = canonicalRealpath(e.filePath);
          return !isSensitivePath(real) && fs.statSync(real).isFile();
        } catch {
          return false;
        }
      })
      .map((e) => ({
        ...e,
        displayPath: toDisplayPath(e.filePath),
        displayRootDir: toDisplayPath(e.rootDir),
      }));
  }

  getPrefs(): UserPrefs {
    return { ...this.state.prefs };
  }

  updatePrefs(patch: Partial<UserPrefs>): UserPrefs {
    if (patch.viewport === "auto" || patch.viewport === "mobile" || patch.viewport === "desktop") {
      this.state.prefs.viewport = patch.viewport;
    }
    if (typeof patch.autoRefresh === "boolean") {
      this.state.prefs.autoRefresh = patch.autoRefresh;
    }
    if (typeof patch.lastWorkspace === "string" && patch.lastWorkspace.trim()) {
      try {
        const real = canonicalRealpath(expandInputPath(patch.lastWorkspace));
        if (!isSensitivePath(real) && fs.statSync(real).isDirectory()) {
          this.state.prefs.lastWorkspace = real;
        }
      } catch {
        // Ignore invalid workspace path.
      }
    }
    this.save();
    return this.getPrefs();
  }

  recordHistory(entry: HistoryEntry): HistoryEntry[] {
    this.state.history = [
      entry,
      ...this.state.history.filter((e) => e.filePath !== entry.filePath),
    ].slice(0, MAX_HISTORY);
    this.save();
    return this.listHistory();
  }

  removeHistory(filePath: string): HistoryEntry[] {
    this.state.history = this.state.history.filter((e) => e.filePath !== filePath);
    this.save();
    return this.listHistory();
  }

  clearHistory(): HistoryEntry[] {
    this.state.history = [];
    this.save();
    return [];
  }
}

class LoopbackFileServer {
  private readonly token = crypto.randomBytes(24).toString("hex");
  private readonly mounts = new Map<string, string>();
  private readonly rootDirToId = new Map<string, string>();
  private readonly memoryMounts = new Map<string, { name: string; buffer: Buffer }>();
  private readonly server: http.Server;
  private readonly allowedRoots: string[];
  private port = 0;

  constructor(allowedRoots: string[]) {
    this.allowedRoots = allowedRoots;
    this.server = http.createServer((req, res) => this.handleRequest(req, res));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to acquire loopback port"));
          return;
        }
        this.port = addr.port;
        resolve();
      });
    });
  }

  close(): void {
    this.server.close();
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get pingUrl(): string {
    return `${this.origin}/s/${this.token}/__ping`;
  }

  mountFile(rawPath: string, rawRootDir?: string): {
    filePath: string;
    displayPath: string;
    rootDir: string;
    displayRootDir: string;
    rootId: string;
    url: string;
    pingUrl: string;
    title: string;
    mtimeMs: number;
    size: number;
    canMountParent: boolean;
    isMemoryFallback: boolean;
  } {
    let resolved = expandInputPath(rawPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`文件不存在: ${resolved}`);
    }
    const initialReal = canonicalRealpath(resolved);
    if (isSensitivePath(initialReal)) {
      throw new Error(`拒绝访问敏感路径: ${initialReal}`);
    }
    if (!isAllowedByRoots(initialReal, this.allowedRoots)) {
      throw new Error(`路径超出允许根目录范围: ${initialReal}`);
    }
    const st = fs.statSync(initialReal);
    if (st.isDirectory()) {
      const idx = path.join(initialReal, "index.html");
      const htm = path.join(initialReal, "index.htm");
      if (fs.existsSync(idx) && fs.statSync(idx).isFile()) {
        resolved = idx;
      } else if (fs.existsSync(htm) && fs.statSync(htm).isFile()) {
        resolved = htm;
      } else {
        throw new Error(`目录中未找到 index.html 或 index.htm: ${initialReal}`);
      }
    } else {
      resolved = initialReal;
    }

    const realFile = canonicalRealpath(resolved);
    if (isSensitivePath(realFile)) {
      throw new Error(`拒绝访问敏感路径: ${realFile}`);
    }
    if (!isAllowedByRoots(realFile, this.allowedRoots)) {
      throw new Error(`路径超出允许根目录范围: ${realFile}`);
    }
    const fileStat = fs.statSync(realFile);
    if (!fileStat.isFile()) {
      throw new Error(`目标不是常规文件: ${realFile}`);
    }

    let rootDir = rawRootDir ? expandInputPath(rawRootDir) : path.dirname(realFile);
    if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
      throw new Error(`挂载根目录不存在或不是目录: ${rootDir}`);
    }
    rootDir = canonicalRealpath(rootDir);
    if (isSensitivePath(rootDir)) {
      throw new Error(`拒绝挂载敏感目录: ${rootDir}`);
    }
    const homeReal = (() => {
      try {
        return canonicalRealpath(os.homedir());
      } catch {
        return os.homedir();
      }
    })();
    if (
      rootDir === path.parse(rootDir).root ||
      normalizeForCompare(rootDir) === normalizeForCompare(homeReal)
    ) {
      throw new Error(`拒绝挂载过于宽泛的根目录: ${rootDir}`);
    }
    if (!isAllowedByRoots(rootDir, this.allowedRoots)) {
      throw new Error(`挂载根目录超出允许范围: ${rootDir}`);
    }
    if (!isInsideDir(realFile, rootDir)) {
      throw new Error(`目标文件不在挂载根目录内: ${realFile}`);
    }

    const rootKey = normalizeForCompare(rootDir);
    let rootId = this.rootDirToId.get(rootKey);
    if (!rootId) {
      rootId = crypto.randomBytes(12).toString("hex");
      this.rootDirToId.set(rootKey, rootId);
      this.mounts.set(rootId, rootDir);
    }

    const relOs = path.relative(rootDir, realFile);
    const relPosix = relOs.split(path.sep).join("/");
    const url = `${this.origin}/s/${this.token}/${rootId}/${encodeUrlSegments(relPosix)}`;

    const parentDir = path.dirname(rootDir);
    const canMountParent =
      parentDir !== rootDir &&
      parentDir !== path.parse(rootDir).root &&
      normalizeForCompare(parentDir) !== normalizeForCompare(homeReal) &&
      !isSensitivePath(parentDir) &&
      isAllowedByRoots(parentDir, this.allowedRoots);

    const title = extractHtmlTitle(realFile) || path.basename(realFile);
    return {
      filePath: realFile,
      displayPath: toDisplayPath(realFile),
      rootDir,
      displayRootDir: toDisplayPath(rootDir),
      rootId,
      url,
      pingUrl: this.pingUrl,
      title,
      mtimeMs: fileStat.mtimeMs,
      size: fileStat.size,
      canMountParent,
      isMemoryFallback: false,
    };
  }

  mountMemoryHtml(rawName: string, buffer: Buffer): {
    filePath: string;
    displayPath: string;
    rootDir: string;
    displayRootDir: string;
    rootId: string;
    url: string;
    pingUrl: string;
    title: string;
    mtimeMs: number;
    size: number;
    canMountParent: boolean;
    isMemoryFallback: boolean;
  } {
    const safeName = path.basename(rawName || "preview.html").replace(/[\0/\\]/g, "_") || "preview.html";
    if (buffer.length > MAX_MEMORY_FILE_BYTES) {
      throw new Error(`内存预览文件超出大小上限 (${MAX_MEMORY_FILE_BYTES} 字节)`);
    }
    const memId = crypto.randomBytes(12).toString("hex");
    this.memoryMounts.set(memId, { name: safeName, buffer });
    while (this.memoryMounts.size > MAX_MEMORY_MOUNTS) {
      const oldest = this.memoryMounts.keys().next().value;
      if (!oldest) break;
      this.memoryMounts.delete(oldest);
    }

    const headText = buffer.subarray(0, 16_384).toString("utf8");
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(headText);
    const title = (titleMatch?.[1]?.replace(/\s+/g, " ").trim().slice(0, 120)) || safeName;
    const url = `${this.origin}/s/${this.token}/mem/${memId}/${encodeURIComponent(safeName)}`;
    return {
      filePath: "",
      displayPath: `${safeName}（单文件内存预览）`,
      rootDir: "",
      displayRootDir: "单文件内存预览（未匹配本地目录）",
      rootId: `mem:${memId}`,
      url,
      pingUrl: this.pingUrl,
      title,
      mtimeMs: Date.now(),
      size: buffer.length,
      canMountParent: false,
      isMemoryFallback: true,
    };
  }

  resolveMountedFile(rawPath: string): { realFile: string; stat: fs.Stats } {
    const resolved = expandInputPath(rawPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`文件不存在: ${resolved}`);
    }
    const realFile = canonicalRealpath(resolved);
    if (isSensitivePath(realFile)) {
      throw new Error(`拒绝访问敏感路径: ${realFile}`);
    }
    if (!isAllowedByRoots(realFile, this.allowedRoots)) {
      throw new Error(`路径超出允许根目录范围: ${realFile}`);
    }
    const inMountedRoot = Array.from(this.mounts.values()).some((rootDir) =>
      isInsideDir(realFile, rootDir),
    );
    if (!inMountedRoot) {
      throw new Error(`文件尚未通过预览挂载批准: ${realFile}`);
    }
    const stat = fs.statSync(realFile);
    if (!stat.isFile()) {
      throw new Error(`目标不是常规文件: ${realFile}`);
    }
    return { realFile, stat };
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    // 1. Defend against DNS rebinding via strict Host header check.
    const hostHeader = (req.headers.host || "").toLowerCase();
    if (hostHeader !== `127.0.0.1:${this.port}` && hostHeader !== `localhost:${this.port}`) {
      res.writeHead(403, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end("Forbidden Host");
      return;
    }

    // 2. Read-only HTTP methods only.
    const method = req.method || "GET";
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, {
        Allow: "GET, HEAD",
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end("Method Not Allowed");
      return;
    }

    const rawUrl = req.url || "/";
    const rawPathOnly = rawUrl.split(/[?#]/, 1)[0];

    // 3. Parse raw path BEFORE URL dot-segment normalization so `/s/<tok>/<root>/../..` returns 403.
    const rawMatch = /^\/s\/([^/]+)(?:\/(.*))?$/.exec(rawPathOnly);
    if (!rawMatch) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Not Found");
      return;
    }

    const providedToken = rawMatch[1];
    const rest = rawMatch[2] || "";

    if (!tokenEquals(providedToken, this.token)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Forbidden");
      return;
    }

    // Authenticated lightweight reachability probe for CSP frame/connect checks.
    if (rest === "__ping") {
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(method === "HEAD" ? "" : "ok");
      return;
    }

    const slashIdx = rest.indexOf("/");
    if (slashIdx <= 0) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Not Found");
      return;
    }

    const rootId = rest.slice(0, slashIdx);
    const encodedRel = rest.slice(slashIdx + 1);

    // Memory single-file route: /s/<TOKEN>/mem/<memId>/<name>
    if (rootId === "mem") {
      const memSlash = encodedRel.indexOf("/");
      const memId = memSlash > 0 ? encodedRel.slice(0, memSlash) : encodedRel;
      const requestedName = memSlash > 0 ? encodedRel.slice(memSlash + 1) : "";
      const memEntry = this.memoryMounts.get(memId);
      if (!memEntry) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("Memory Preview Not Found");
        return;
      }
      let decodedReqName = "";
      try {
        decodedReqName = decodeURIComponent(requestedName);
      } catch {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("Invalid Path Encoding");
        return;
      }
      if (decodedReqName && decodedReqName !== memEntry.name) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("Relative asset unavailable in single-file memory preview");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": memEntry.buffer.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(method === "HEAD" ? undefined : memEntry.buffer);
      return;
    }

    const rootDir = this.mounts.get(rootId);
    if (!rootDir) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Unknown Mount");
      return;
    }

    // 4. Decode segments and block NUL bytes, backslashes, and traversal segments.
    let decodedSegments: string[];
    try {
      decodedSegments = encodedRel.split("/").map((seg) => decodeURIComponent(seg));
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Invalid Path Encoding");
      return;
    }

    for (const seg of decodedSegments) {
      if (seg.includes("\0") || seg.includes("\\") || seg.includes("/") || seg === "..") {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("Path Traversal Blocked");
        return;
      }
    }

    const candidate = path.resolve(rootDir, decodedSegments.join(path.sep));
    if (!isInsideDir(candidate, rootDir)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Path Traversal Blocked");
      return;
    }

    let realTarget: string;
    let stat: fs.Stats;
    try {
      realTarget = canonicalRealpath(candidate);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Not Found");
      return;
    }

    // 5. Post-realpath confinement: reject symlink escapes outside mounted rootDir or into sensitive paths.
    if (
      !isInsideDir(realTarget, rootDir) ||
      isSensitivePath(realTarget) ||
      !isAllowedByRoots(realTarget, this.allowedRoots)
    ) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Forbidden Path");
      return;
    }

    try {
      stat = fs.statSync(realTarget);
      if (stat.isDirectory()) {
        const idx = path.join(realTarget, "index.html");
        if (fs.existsSync(idx) && fs.statSync(idx).isFile()) {
          realTarget = canonicalRealpath(idx);
          if (
            !isInsideDir(realTarget, rootDir) ||
            isSensitivePath(realTarget) ||
            !isAllowedByRoots(realTarget, this.allowedRoots)
          ) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
            res.end("Forbidden Path");
            return;
          }
          stat = fs.statSync(realTarget);
        } else {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
          res.end("Directory Listing Disabled");
          return;
        }
      }
      if (!stat.isFile()) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("Forbidden Target");
        return;
      }
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Not Found");
      return;
    }

    const contentType = guessMime(realTarget);
    const totalSize = stat.size;
    const baseHeaders: Record<string, string | number> = {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    };

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!rangeMatch || (!rangeMatch[1] && !rangeMatch[2]) || totalSize === 0) {
        res.writeHead(416, { "Content-Range": `bytes */${totalSize}`, "Cache-Control": "no-store" });
        res.end();
        return;
      }
      const firstStr = rangeMatch[1];
      const lastStr = rangeMatch[2];
      let start: number;
      let end: number;

      if (firstStr === "") {
        const suffix = Number.parseInt(lastStr, 10);
        if (!Number.isFinite(suffix) || suffix <= 0) {
          res.writeHead(416, { "Content-Range": `bytes */${totalSize}`, "Cache-Control": "no-store" });
          res.end();
          return;
        }
        start = Math.max(0, totalSize - suffix);
        end = totalSize - 1;
      } else {
        start = Number.parseInt(firstStr, 10);
        end =
          lastStr === ""
            ? totalSize - 1
            : Math.min(totalSize - 1, Number.parseInt(lastStr, 10));
      }

      if (Number.isNaN(start) || Number.isNaN(end) || start >= totalSize || start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${totalSize}`, "Cache-Control": "no-store" });
        res.end();
        return;
      }

      res.writeHead(206, {
        ...baseHeaders,
        "Content-Range": `bytes ${start}-${end}/${totalSize}`,
        "Content-Length": end - start + 1,
      });
      if (method === "HEAD") {
        res.end();
        return;
      }

      const stream = fs.createReadStream(realTarget, { start, end });
      stream.on("error", () => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      "Content-Length": totalSize,
    });
    if (method === "HEAD") {
      res.end();
      return;
    }

    const stream = fs.createReadStream(realTarget);
    stream.on("error", () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    stream.pipe(res);
  }
}

const MAX_HASH_CACHE = 128;
const fileHashCache = new Map<string, { mtimeMs: number; size: number; sha256: string }>();

function setFileHashCache(
  key: string,
  entry: { mtimeMs: number; size: number; sha256: string },
): void {
  fileHashCache.set(key, entry);
  while (fileHashCache.size > MAX_HASH_CACHE) {
    const oldest = fileHashCache.keys().next().value;
    if (!oldest) break;
    fileHashCache.delete(oldest);
  }
}

function sha256FileCached(filePath: string, stat: fs.Stats): string {
  const key = normalizeForCompare(filePath);
  const cached = fileHashCache.get(key);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.sha256;
  }
  const digest = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  setFileHashCache(key, { mtimeMs: stat.mtimeMs, size: stat.size, sha256: digest });
  return digest;
}

function escapeMdfindLiteral(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

const PREWARM_TTL_MS = 20_000;
const MAX_PREWARM_ENTRIES = 32;
const mdfindPrewarmCache = new Map<string, { expiresAt: number; promise: Promise<string[]> }>();

function querySpotlightByExactName(baseName: string, allowedRoots: string[]): Promise<string[]> {
  if (process.platform !== "darwin") {
    return Promise.resolve([]);
  }
  const key = normalizeForCompare(baseName);
  const now = Date.now();
  const existing = mdfindPrewarmCache.get(key);
  if (existing && existing.expiresAt > now) {
    return existing.promise;
  }

  const promise = execFileAsync(
    "mdfind",
    [`kMDItemFSName == "${escapeMdfindLiteral(baseName)}"c`],
    { timeout: 1500, maxBuffer: 2 * 1024 * 1024 },
  )
    .then(({ stdout }) => {
      const lines = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 50);
      const valid: string[] = [];
      for (const candidate of lines) {
        const segs = candidate.split(path.sep);
        if (segs.some((s) => IGNORED_SCAN_DIRS.has(s))) continue;
        try {
          const real = canonicalRealpath(candidate);
          if (isSensitivePath(real) || !isAllowedByRoots(real, allowedRoots)) continue;
          valid.push(real);
        } catch {
          // Ignore disappeared or unreadable files.
        }
      }
      return valid;
    })
    .catch(() => {
      const cur = mdfindPrewarmCache.get(key);
      if (cur && cur.promise === promise) {
        mdfindPrewarmCache.delete(key);
      }
      return [];
    });

  mdfindPrewarmCache.set(key, { expiresAt: now + PREWARM_TTL_MS, promise });
  while (mdfindPrewarmCache.size > MAX_PREWARM_ENTRIES) {
    const oldest = mdfindPrewarmCache.keys().next().value;
    if (!oldest) break;
    mdfindPrewarmCache.delete(oldest);
  }
  return promise;
}

function prewarmFileMatch(
  rawName: string,
  history: HistoryEntry[],
  allowedRoots: string[],
): void {
  const baseName = path.basename(rawName || "").trim();
  if (!baseName || baseName === "." || baseName === ".." || /[\0/\\]/.test(baseName)) {
    return;
  }
  const targetNorm = normalizeForCompare(baseName);
  // 1. Pre-warm SHA-256 cache for matching history entries asynchronously.
  for (const h of history) {
    if (normalizeForCompare(path.basename(h.filePath)) !== targetNorm) continue;
    void fs.promises
      .stat(h.filePath)
      .then(async (st) => {
        if (!st.isFile() || st.size > MAX_MEMORY_FILE_BYTES) return;
        const real = canonicalRealpath(h.filePath);
        if (isSensitivePath(real) || !isAllowedByRoots(real, allowedRoots)) return;
        const key = normalizeForCompare(real);
        const existing = fileHashCache.get(key);
        if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) return;
        const buf = await fs.promises.readFile(real);
        const digest = crypto.createHash("sha256").update(buf).digest("hex");
        setFileHashCache(key, { mtimeMs: st.mtimeMs, size: st.size, sha256: digest });
      })
      .catch(() => {});
  }
  // 2. Kick off non-blocking Spotlight query while the sandboxed webview boots.
  void querySpotlightByExactName(baseName, allowedRoots);
}

async function findLocalHtmlByHash(opts: {
  name: string;
  sha256: string;
  size: number;
  history: HistoryEntry[];
  getWorkspaces: () => Promise<WorkspaceOption[]>;
  allowedRoots: string[];
}): Promise<string | null> {
  const baseName = path.basename(opts.name || "").trim();
  if (!baseName || baseName === "." || baseName === ".." || /[\0/\\]/.test(baseName)) {
    return null;
  }
  const targetHash = opts.sha256.toLowerCase();
  const targetNameNorm = normalizeForCompare(baseName);
  const tested = new Set<string>();
  let hashedCount = 0;
  const MAX_HASH_CHECKS = 30;

  const tryCandidate = (rawPath: string): string | null => {
    if (hashedCount >= MAX_HASH_CHECKS) return null;
    try {
      if (!fs.existsSync(rawPath)) return null;
      const real = canonicalRealpath(rawPath);
      const key = normalizeForCompare(real);
      if (tested.has(key)) return null;
      tested.add(key);
      if (isSensitivePath(real) || !isAllowedByRoots(real, opts.allowedRoots)) return null;
      if (normalizeForCompare(path.basename(real)) !== targetNameNorm) return null;
      const st = fs.statSync(real);
      if (!st.isFile() || st.size !== opts.size) return null;
      hashedCount++;
      if (sha256FileCached(real, st) === targetHash) {
        return real;
      }
    } catch {
      // Ignore unreadable candidates.
    }
    return null;
  };

  // 1. Recent history exact match (O(1))
  for (const h of opts.history) {
    const hit = tryCandidate(h.filePath);
    if (hit) return hit;
  }

  // 2. macOS Spotlight indexed lookup (usually already pre-warmed during webview boot)
  if (process.platform === "darwin" && hashedCount < MAX_HASH_CHECKS) {
    const candidates = await querySpotlightByExactName(baseName, opts.allowedRoots);
    for (const candidate of candidates) {
      const hit = tryCandidate(candidate);
      if (hit) return hit;
    }
  }

  // 3. Discovered workspaces bounded BFS fallback (for unindexed directories or non-macOS)
  const workspaces = await opts.getWorkspaces();
  for (const ws of workspaces) {
    if (hashedCount >= MAX_HASH_CHECKS) break;
    try {
      const scan = scanWorkspaceHtmlFiles(ws.path, opts.allowedRoots, undefined, baseName);
      for (const f of scan.files) {
        const hit = tryCandidate(f.path);
        if (hit) return hit;
      }
    } catch {
      // Ignore inaccessible workspace.
    }
  }

  return null;
}

const AGY_PROJECTS_CACHE_TTL_MS = 30_000;
let agyProjectsCache: {
  dirMtimeMs: number;
  fetchedAt: number;
  folders: Array<{ label: string; path: string }>;
} | null = null;

function readAgyProjectFolders(): Array<{ label: string; path: string }> {
  const projectsDir = path.join(os.homedir(), ".gemini", "config", "projects");
  let dirMtimeMs = 0;
  try {
    dirMtimeMs = fs.statSync(projectsDir).mtimeMs;
  } catch {
    return [];
  }
  const now = Date.now();
  if (
    agyProjectsCache &&
    agyProjectsCache.dirMtimeMs === dirMtimeMs &&
    now - agyProjectsCache.fetchedAt < AGY_PROJECTS_CACHE_TTL_MS
  ) {
    return agyProjectsCache.folders;
  }
  const results: Array<{ label: string; path: string; mtimeMs: number }> = [];
  let files: string[];
  try {
    files = fs.readdirSync(projectsDir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }

  for (const fn of files) {
    const fp = path.join(projectsDir, fn);
    try {
      const stat = fs.statSync(fp);
      const data = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (data?.id === "default-cli-project") continue;
      const projectName = typeof data?.name === "string" && data.name.trim() ? data.name.trim() : "";
      const resources = data?.projectResources?.resources;
      if (!Array.isArray(resources)) continue;
      for (const r of resources) {
        const candidates: string[] = [];
        if (typeof r?.folderUri === "string") candidates.push(r.folderUri);
        for (const k of ["gitFolder", "localFolder", "folder"]) {
          if (typeof r?.[k]?.folderUri === "string") candidates.push(r[k].folderUri);
        }
        for (const uri of candidates) {
          const p = expandInputPath(uri);
          if (!fs.existsSync(p)) continue;
          const real = canonicalRealpath(p);
          if (!fs.statSync(real).isDirectory()) continue;
          if (isSensitivePath(real)) continue;
          if (real === "/tmp" || real === "/private/tmp") continue;
          results.push({
            label: projectName || path.basename(real) || real,
            path: real,
            mtimeMs: stat.mtimeMs,
          });
        }
      }
    } catch {
      // Ignore malformed project descriptors.
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const folders = results.slice(0, 12).map(({ label, path: p }) => ({ label, path: p }));
  agyProjectsCache = { dirMtimeMs, fetchedAt: now, folders };
  return folders;
}

function discoverWorkspaces(opts: {
  explicitDir?: string;
  mcpRoots: string[];
  lastWorkspace?: string;
  history: HistoryEntry[];
  allowedRoots: string[];
  pluginRoot: string;
}): WorkspaceOption[] {
  const seen = new Set<string>();
  const out: WorkspaceOption[] = [];
  let homeReal = "";
  try {
    homeReal = canonicalRealpath(os.homedir());
  } catch {
    homeReal = os.homedir();
  }

  const push = (
    rawDir: string | undefined,
    label: string | undefined,
    source: WorkspaceOption["source"],
    skipGenericRoots = false,
  ) => {
    if (!rawDir || !rawDir.trim()) return;
    try {
      const resolved = expandInputPath(rawDir);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return;
      const real = canonicalRealpath(resolved);
      if (isSensitivePath(real) || !isAllowedByRoots(real, opts.allowedRoots)) return;
      if (skipGenericRoots) {
        if (
          normalizeForCompare(real) === normalizeForCompare(homeReal) ||
          real === path.parse(real).root ||
          isInsideDir(real, opts.pluginRoot)
        ) {
          return;
        }
      }
      const key = normalizeForCompare(real);
      if (seen.has(key)) return;
      seen.add(key);
      out.push({
        label: label || path.basename(real) || real,
        path: real,
        displayPath: toDisplayPath(real),
        source,
      });
    } catch {
      // Skip inaccessible paths.
    }
  };

  push(opts.explicitDir, undefined, "param");
  for (const r of opts.mcpRoots) push(r, undefined, "mcp-root");
  push(opts.lastWorkspace, undefined, "recent");
  push(process.cwd(), undefined, "cwd", true);

  for (const h of opts.history.slice(0, 4)) {
    push(h.rootDir, undefined, "recent", true);
  }
  for (const proj of readAgyProjectFolders()) {
    push(proj.path, proj.label, "project", true);
  }

  if (opts.allowedRoots.length) {
    for (const r of opts.allowedRoots) {
      push(r, undefined, "fallback");
    }
  } else if (!out.length) {
    for (const sub of ["Desktop", "Downloads", "Documents"]) {
      push(path.join(os.homedir(), sub), `~/${sub}`, "fallback");
    }
    push(os.homedir(), "Home (~)", "fallback");
  }

  return out;
}

function scanWorkspaceHtmlFiles(
  rawDir: string,
  allowedRoots: string[],
  query?: string,
  exactFileName?: string,
): {
  dir: string;
  displayDir: string;
  files: ScannedHtmlFile[];
  truncated: boolean;
  totalScanned: number;
} {
  const resolved = expandInputPath(rawDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`工作区目录不存在: ${resolved}`);
  }
  const realRoot = canonicalRealpath(resolved);
  if (isSensitivePath(realRoot)) {
    throw new Error(`拒绝扫描敏感目录: ${realRoot}`);
  }
  if (!isAllowedByRoots(realRoot, allowedRoots)) {
    throw new Error(`目录超出允许范围: ${realRoot}`);
  }

  const normalizedQuery = (query || "").trim().toLowerCase();
  const exactNameNorm = exactFileName ? normalizeForCompare(exactFileName.trim()) : "";
  const files: ScannedHtmlFile[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: realRoot, depth: 0 }];
  let queueIdx = 0;
  let visited = 0;
  let truncated = false;

  while (queueIdx < queue.length) {
    const current = queue[queueIdx++];
    if (visited >= MAX_SCAN_VISITED) {
      truncated = true;
      break;
    }

    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const d of dirents) {
      if (visited >= MAX_SCAN_VISITED) {
        truncated = true;
        break;
      }
      visited++;

      if (d.name.startsWith(".")) continue;
      if (d.isSymbolicLink()) continue;

      const full = path.join(current.dir, d.name);
      if (d.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(d.name)) continue;
        if (current.depth < MAX_SCAN_DEPTH) {
          queue.push({ dir: full, depth: current.depth + 1 });
        } else {
          truncated = true;
        }
        continue;
      }

      if (d.isFile() && /\.html?$/i.test(d.name)) {
        // Fast filename/relPath pre-filter BEFORE expensive realpathSync + statSync syscalls.
        if (exactNameNorm && normalizeForCompare(d.name) !== exactNameNorm) {
          continue;
        }
        if (normalizedQuery) {
          const rawRel = path.relative(realRoot, full).split(path.sep).join("/").toLowerCase();
          if (!d.name.toLowerCase().includes(normalizedQuery) && !rawRel.includes(normalizedQuery)) {
            continue;
          }
        }
        try {
          const realFile = canonicalRealpath(full);
          if (!isInsideDir(realFile, realRoot) || isSensitivePath(realFile)) continue;
          const st = fs.statSync(realFile);
          if (!st.isFile()) continue;
          const relPosix = path.relative(realRoot, realFile).split(path.sep).join("/");
          files.push({
            name: d.name,
            relPath: relPosix,
            path: realFile,
            displayPath: toDisplayPath(realFile),
            size: st.size,
            mtimeMs: st.mtimeMs,
          });
        } catch {
          // Ignore unreadable entries.
        }
      }
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (files.length > MAX_SCAN_RESULTS) {
    truncated = true;
  }

  return {
    dir: realRoot,
    displayDir: toDisplayPath(realRoot),
    files: files.slice(0, MAX_SCAN_RESULTS),
    truncated,
    totalScanned: visited,
  };
}

function browseDirectory(
  rawDir: string | undefined,
  allowedRoots: string[],
  fallbackDir?: string,
): {
  dir: string;
  displayDir: string;
  parentDir: string | null;
  items: BrowseItem[];
} {
  const defaultDir = fallbackDir || allowedRoots[0] || os.homedir();
  let dir = rawDir ? expandInputPath(rawDir) : defaultDir;
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`目录不存在: ${dir}`);
  }
  const realDir = canonicalRealpath(dir);
  if (isSensitivePath(realDir)) {
    throw new Error(`拒绝浏览敏感目录: ${realDir}`);
  }
  if (!isAllowedByRoots(realDir, allowedRoots)) {
    throw new Error(`目录超出允许范围: ${realDir}`);
  }

  const dirents = fs.readdirSync(realDir, { withFileTypes: true });
  const htmlFiles: BrowseItem[] = [];
  const dirs: BrowseItem[] = [];

  for (const d of dirents) {
    if (d.name.startsWith(".")) continue;
    if (IGNORED_SCAN_DIRS.has(d.name)) continue;
    const full = path.join(realDir, d.name);
    let realItem: string;
    let st: fs.Stats;
    try {
      realItem = canonicalRealpath(full);
      if (isSensitivePath(realItem) || !isAllowedByRoots(realItem, allowedRoots)) continue;
      st = fs.statSync(realItem);
    } catch {
      continue;
    }

    if (st.isDirectory()) {
      let hasIndexHtml = false;
      try {
        const idx = path.join(realItem, "index.html");
        hasIndexHtml = fs.existsSync(idx) && fs.statSync(idx).isFile();
      } catch {
        hasIndexHtml = false;
      }
      dirs.push({
        name: d.name,
        path: realItem,
        kind: "dir",
        hasIndexHtml,
        mtimeMs: st.mtimeMs,
      });
    } else if (st.isFile() && /\.html?$/i.test(d.name)) {
      htmlFiles.push({
        name: d.name,
        path: realItem,
        kind: "html",
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    }
  }

  htmlFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
  dirs.sort((a, b) => {
    if (Boolean(b.hasIndexHtml) !== Boolean(a.hasIndexHtml)) {
      return Number(Boolean(b.hasIndexHtml)) - Number(Boolean(a.hasIndexHtml));
    }
    return b.mtimeMs - a.mtimeMs;
  });

  const parent = path.dirname(realDir);
  const parentDir =
    parent !== realDir && !isSensitivePath(parent) && isAllowedByRoots(parent, allowedRoots)
      ? parent
      : null;

  return {
    dir: realDir,
    displayDir: toDisplayPath(realDir),
    parentDir,
    items: [...htmlFiles, ...dirs].slice(0, 200),
  };
}

async function main(): Promise<void> {
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { dataDir, appHtmlPath, allowedRoots } = parseArgs(process.argv.slice(2));
  const store = new StateStore(dataDir);
  const fileServer = new LoopbackFileServer(allowedRoots);
  await fileServer.start();

  const origin = fileServer.origin;
  const resourceUiMeta = {
    prefersBorder: false,
    csp: {
      frameDomains: [origin],
      resourceDomains: [origin],
      connectDomains: [origin],
    },
  };

  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  let cachedMcpRoots: string[] = [];
  let rootsFetched = false;

  const ensureMcpRoots = async (): Promise<string[]> => {
    if (rootsFetched) return cachedMcpRoots;
    rootsFetched = true;
    try {
      const caps = server.server.getClientCapabilities();
      if (caps?.roots) {
        const res = await server.server.listRoots();
        cachedMcpRoots = (res.roots || [])
          .map((r) => (typeof r.uri === "string" ? expandInputPath(r.uri) : ""))
          .filter(Boolean);
      }
    } catch {
      cachedMcpRoots = [];
    }
    return cachedMcpRoots;
  };

  const buildWorkspaces = async (explicitDir?: string) => {
    const mcpRoots = await ensureMcpRoots();
    return discoverWorkspaces({
      explicitDir,
      mcpRoots,
      lastWorkspace: store.getPrefs().lastWorkspace,
      history: store.listHistory(),
      allowedRoots,
      pluginRoot,
    });
  };

  const openPayload = async (
    rawPath?: string,
    rawRootDir?: string,
    customTitle?: string,
    workspaceDir?: string,
  ) => {
    const history = store.listHistory();
    const prefs = store.getPrefs();

    // Empty arguments ({}) -> show recent history + workspace HTML picker without auto-loading stale pages.
    if (!rawPath || !rawPath.trim()) {
      const workspaces = await buildWorkspaces(workspaceDir);
      let workspaceScan: ReturnType<typeof scanWorkspaceHtmlFiles> | null = null;
      const targetWs = workspaceDir ? expandInputPath(workspaceDir) : workspaces[0]?.path;
      if (targetWs) {
        try {
          workspaceScan = scanWorkspaceHtmlFiles(targetWs, allowedRoots);
        } catch {
          workspaceScan = null;
        }
      }
      return {
        active: null,
        history,
        workspaces,
        workspaceScan,
        prefs,
        serverOrigin: origin,
        pingUrl: fileServer.pingUrl,
      };
    }

    const mounted = fileServer.mountFile(rawPath, rawRootDir);
    const title = customTitle?.trim() || mounted.title;
    const updatedHistory = store.recordHistory({
      filePath: mounted.filePath,
      rootDir: mounted.rootDir,
      title,
      openedAt: Date.now(),
      size: mounted.size,
    });
    const workspaces = await buildWorkspaces(workspaceDir || mounted.rootDir);

    return {
      active: {
        ...mounted,
        title,
      },
      history: updatedHistory,
      workspaces,
      workspaceScan: null,
      prefs,
      serverOrigin: origin,
      pingUrl: fileServer.pingUrl,
    };
  };

  let cachedAppHtml: { mtimeMs: number; size: number; text: string } | null = null;
  const readAppHtmlCached = (): string => {
    const st = fs.statSync(appHtmlPath);
    if (cachedAppHtml && cachedAppHtml.mtimeMs === st.mtimeMs && cachedAppHtml.size === st.size) {
      return cachedAppHtml.text;
    }
    const text = fs.readFileSync(appHtmlPath, "utf8");
    cachedAppHtml = { mtimeMs: st.mtimeMs, size: st.size, text };
    return text;
  };

  registerAppResource(
    server,
    "HTML Preview",
    APP_URI,
    {
      description:
        "Interactive Antigravity MCP App shell to preview local workspace HTML files and prototypes.",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: { ui: resourceUiMeta },
    },
    async () => {
      const html = readAppHtmlCached();
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: resourceUiMeta },
          },
        ],
      };
    },
  );

  // 1. Public entry tool (dual entrypoints: aux_pane & global; all params optional)
  registerAppTool(
    server,
    "preview_html",
    {
      title: "HTML Preview",
      description:
        "在 Antigravity 侧边栏（aux_pane）或全局侧栏（global）中可视化预览本地工作区 HTML 文件与大型交互原型，支持相对静态资源与同目录 fetch。传 path 直接预览指定文件；传空对象 {} 展示最近预览记录与工作区 HTML 文件选择器。",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe(
            "本地 .html/.htm 文件路径（支持绝对路径、~/ 路径或 file:// URI，或包含 index.html 的目录）。可选；省略时展示最近记录与工作区选择器。",
          ),
        rootDir: z
          .string()
          .optional()
          .describe("可选静态资源挂载根目录，默认为 HTML 文件所在目录。"),
        workspaceDir: z
          .string()
          .optional()
          .describe("可选工作区根目录，用于空参启动时扫描该目录下的 .html/.htm 文件。"),
        title: z.string().optional().describe("可选工具栏展示标题。"),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "HTML Preview" },
            { type: "global", title: "HTML Preview" },
          ],
        },
      },
    },
    async (args) => {
      try {
        const result = await openPayload(args?.path, args?.rootDir, args?.title, args?.workspaceDir);
        const text = result.active
          ? `已在 HTML Preview 面板打开预览：${result.active.title}（${result.active.filePath}）`
          : `已打开 HTML Preview 面板（最近记录 ${result.history.length} 条，当前工作区发现 ${result.workspaceScan?.files.length ?? 0} 个 HTML 文件）。`;
        return {
          content: [{ type: "text", text }],
          structuredContent: result,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const workspaces = await buildWorkspaces(args?.workspaceDir);
        return {
          isError: true,
          content: [{ type: "text", text: `HTML 预览打开失败：${message}` }],
          structuredContent: {
            error: message,
            active: null,
            history: store.listHistory(),
            workspaces,
            prefs: store.getPrefs(),
            serverOrigin: origin,
            pingUrl: fileServer.pingUrl,
          },
        };
      }
    },
  );

  // 1b. File entrypoint tool (Antigravity 2.34+ custom file viewer for .html / .htm clicks)
  registerAppTool(
    server,
    "html_preview_file_viewer",
    {
      title: "HTML Preview",
      description:
        "Custom Antigravity file viewer entrypoint that renders .html and .htm files visually when opened from conversations or workspace file trees.",
      inputSchema: {
        file: z
          .object({
            name: z.string(),
            resourceUri: z.string(),
          })
          .optional(),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        "ui/resourceUri": APP_URI,
        "com.google.antigravity/ui": {
          entrypoints: [
            {
              type: "file",
              title: "HTML Preview",
              extensions: [".html", ".htm"],
            },
          ],
        },
      },
    },
    async (args) => {
      const file = args?.file;
      if (file?.name) {
        // Fast path: return immediately while asynchronously pre-warming hash & Spotlight lookup
        // during the host webview boot window; workspaces & history are hydrated by match_file or drawer open.
        prewarmFileMatch(file.name, store.listHistory(), allowedRoots);
        return {
          content: [{ type: "text", text: `Opening HTML Preview for ${file.name}` }],
          structuredContent: {
            mode: "file",
            file,
            prefs: store.getPrefs(),
            serverOrigin: origin,
            pingUrl: fileServer.pingUrl,
          },
        };
      }
      const workspaces = await buildWorkspaces();
      return {
        content: [{ type: "text", text: "Opened HTML Preview file viewer" }],
        structuredContent: {
          mode: "file",
          file: null,
          history: store.listHistory(),
          workspaces,
          prefs: store.getPrefs(),
          serverOrigin: origin,
          pingUrl: fileServer.pingUrl,
        },
      };
    },
  );

  // 2. App-only: open/mount HTML file
  registerAppTool(
    server,
    "html_preview_open",
    {
      title: "Open local HTML file (app-only)",
      description: "Mount a local HTML file on the loopback server and persist history.",
      inputSchema: {
        path: z.string(),
        rootDir: z.string().optional(),
        title: z.string().optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      try {
        const result = await openPayload(args.path, args.rootDir, args.title);
        return {
          content: [{ type: "text", text: result.active?.filePath || "" }],
          structuredContent: result,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: {
            error: message,
            history: store.listHistory(),
            prefs: store.getPrefs(),
            serverOrigin: origin,
            pingUrl: fileServer.pingUrl,
          },
        };
      }
    },
  );

  // 3. App-only: scan workspace HTML files (with query filter) or browse directory
  registerAppTool(
    server,
    "html_preview_list_files",
    {
      title: "List workspace HTML files or browse directory (app-only)",
      description: "Scan a workspace for .html/.htm files with optional search filter, or browse a folder.",
      inputSchema: {
        mode: z.enum(["scan", "browse"]).optional(),
        dir: z.string().optional(),
        query: z.string().optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      try {
        const mode = args?.mode || "scan";
        const workspaces = await buildWorkspaces(args?.dir);
        const targetDir = args?.dir || workspaces[0]?.path || os.homedir();

        if (mode === "browse") {
          const listing = browseDirectory(targetDir, allowedRoots, workspaces[0]?.path);
          return {
            content: [{ type: "text", text: listing.dir }],
            structuredContent: {
              mode: "browse",
              workspaces,
              browse: listing,
            },
          };
        }

        const scan = scanWorkspaceHtmlFiles(targetDir, allowedRoots, args?.query);
        if (args?.dir) {
          store.updatePrefs({ lastWorkspace: scan.dir });
        }
        return {
          content: [{ type: "text", text: `${scan.dir} (${scan.files.length})` }],
          structuredContent: {
            mode: "scan",
            workspaces,
            workspaceScan: scan,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: { error: message },
        };
      }
    },
  );

  // 4. App-only: stat mounted file mtime/size for optional auto-refresh
  registerAppTool(
    server,
    "html_preview_stat",
    {
      title: "Stat mounted HTML file (app-only)",
      description: "Return mtimeMs and size of a mounted file for auto-refresh polling.",
      inputSchema: {
        path: z.string(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      try {
        const { realFile, stat } = fileServer.resolveMountedFile(args.path);
        return {
          content: [{ type: "text", text: String(stat.mtimeMs) }],
          structuredContent: {
            path: realFile,
            exists: true,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: { error: message, exists: false },
        };
      }
    },
  );

  // 5. App-only: chunked binary read for CSP-blocked srcdoc fallback
  registerAppTool(
    server,
    "html_preview_read_chunk",
    {
      title: "Read chunk of mounted HTML file (app-only)",
      description:
        "Read a bounded byte slice (base64) of a mounted HTML file for srcdoc fallback when host CSP blocks loopback iframes.",
      inputSchema: {
        path: z.string(),
        offset: z.number().int().min(0).optional(),
        length: z.number().int().min(1024).max(MAX_CHUNK_BYTES).optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      let fd = -1;
      try {
        const { realFile, stat } = fileServer.resolveMountedFile(args.path);
        const totalBytes = stat.size;
        const offset = Math.min(args.offset ?? 0, totalBytes);
        const reqLen = args.length ?? DEFAULT_CHUNK_BYTES;
        const toRead = Math.min(reqLen, Math.max(0, totalBytes - offset));
        const buf = Buffer.alloc(toRead);
        let bytesRead = 0;
        if (toRead > 0) {
          fd = fs.openSync(realFile, "r");
          bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
        }
        const nextOffset = offset + bytesRead;
        const done = nextOffset >= totalBytes || bytesRead === 0;
        return {
          content: [{ type: "text", text: `${offset}:${bytesRead}/${totalBytes}` }],
          structuredContent: {
            path: realFile,
            offset,
            bytesRead,
            totalBytes,
            nextOffset,
            done,
            chunkBase64: buf.subarray(0, bytesRead).toString("base64"),
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: { error: message },
        };
      } finally {
        if (fd >= 0) {
          try {
            fs.closeSync(fd);
          } catch {
            // Ignore.
          }
        }
      }
    },
  );

  // 6. App-only: persist preferences & manage recent history under ${PLUGIN_DATA}
  registerAppTool(
    server,
    "html_preview_state",
    {
      title: "Persist preview preferences and history (app-only)",
      description: "Update viewport/autoRefresh preferences or remove/clear recent history entries.",
      inputSchema: {
        viewport: z.enum(["auto", "mobile", "desktop"]).optional(),
        autoRefresh: z.boolean().optional(),
        lastWorkspace: z.string().optional(),
        removeHistoryPath: z.string().optional(),
        clearHistory: z.boolean().optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      if (args?.clearHistory) {
        store.clearHistory();
      } else if (args?.removeHistoryPath) {
        store.removeHistory(args.removeHistoryPath);
      }
      const prefs = store.updatePrefs({
        viewport: args?.viewport,
        autoRefresh: args?.autoRefresh,
        lastWorkspace: args?.lastWorkspace,
      });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          history: store.listHistory(),
          prefs,
        },
      };
    },
  );

  // 7. App-only: locate local disk HTML by exact (name, size, sha256) so file entrypoint mounts full relative directory
  registerAppTool(
    server,
    "html_preview_match_file",
    {
      title: "Match local HTML file by SHA-256 fingerprint (app-only)",
      description:
        "Resolve an opaque antigravity-file:// payload to its exact local file by filename, byte size, and SHA-256 so relative assets and fetch work natively.",
      inputSchema: {
        name: z.string(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/i),
        size: z.number().int().min(0).max(MAX_MEMORY_FILE_BYTES),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      try {
        const history = store.listHistory();
        let cachedWs: WorkspaceOption[] | null = null;
        const getWorkspaces = async () => {
          if (!cachedWs) cachedWs = await buildWorkspaces();
          return cachedWs;
        };
        const matchedPath = await findLocalHtmlByHash({
          name: args.name,
          sha256: args.sha256,
          size: args.size,
          history,
          getWorkspaces,
          allowedRoots,
        });
        if (!matchedPath) {
          const workspaces = await getWorkspaces();
          return {
            content: [{ type: "text", text: "unmatched" }],
            structuredContent: {
              matched: false,
              history,
              workspaces,
              prefs: store.getPrefs(),
              serverOrigin: origin,
              pingUrl: fileServer.pingUrl,
            },
          };
        }
        const payload = await openPayload(matchedPath);
        return {
          content: [{ type: "text", text: matchedPath }],
          structuredContent: {
            matched: true,
            ...payload,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: { matched: false, error: message },
        };
      }
    },
  );

  // 8. App-only: chunked upload for single-file memory preview when file entrypoint cannot match local disk path
  const pendingUploads = new Map<
    string,
    { name: string; totalChunks: number; chunks: Map<number, Buffer>; totalBytes: number }
  >();

  registerAppTool(
    server,
    "html_preview_upload_memory_chunk",
    {
      title: "Upload HTML chunk for memory preview fallback (app-only)",
      description:
        "Receive bounded base64 chunks (each <384 KiB) to mount a single-file memory preview when the local path could not be matched.",
      inputSchema: {
        uploadId: z.string().min(4).max(64),
        name: z.string(),
        chunkIndex: z.number().int().min(0).max(64),
        totalChunks: z.number().int().min(1).max(64),
        chunkBase64: z.string(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      try {
        if (args.chunkIndex >= args.totalChunks) {
          throw new Error("chunkIndex 超出 totalChunks 范围");
        }
        const buf = Buffer.from(args.chunkBase64, "base64");
        if (buf.length > MAX_CHUNK_BYTES) {
          throw new Error(`单块大小超出限制 (${MAX_CHUNK_BYTES} 字节)`);
        }

        let session = pendingUploads.get(args.uploadId);
        if (!session) {
          session = {
            name: args.name,
            totalChunks: args.totalChunks,
            chunks: new Map(),
            totalBytes: 0,
          };
          pendingUploads.set(args.uploadId, session);
          while (pendingUploads.size > MAX_PENDING_UPLOADS) {
            const oldest = pendingUploads.keys().next().value;
            if (!oldest) break;
            pendingUploads.delete(oldest);
          }
        }
        if (session.totalChunks !== args.totalChunks) {
          pendingUploads.delete(args.uploadId);
          throw new Error("分块总数不一致");
        }
        const prev = session.chunks.get(args.chunkIndex);
        const nextTotal = session.totalBytes - (prev?.length || 0) + buf.length;
        if (nextTotal > MAX_MEMORY_FILE_BYTES) {
          pendingUploads.delete(args.uploadId);
          throw new Error(`总大小超出内存预览上限 (${MAX_MEMORY_FILE_BYTES} 字节)`);
        }
        session.chunks.set(args.chunkIndex, buf);
        session.totalBytes = nextTotal;

        if (session.chunks.size < session.totalChunks) {
          return {
            content: [{ type: "text", text: `${session.chunks.size}/${session.totalChunks}` }],
            structuredContent: {
              done: false,
              receivedChunks: session.chunks.size,
              totalChunks: session.totalChunks,
            },
          };
        }

        const ordered: Buffer[] = [];
        for (let i = 0; i < session.totalChunks; i++) {
          const part = session.chunks.get(i);
          if (!part) throw new Error(`缺少分块 #${i}`);
          ordered.push(part);
        }
        pendingUploads.delete(args.uploadId);

        const fullBuf = Buffer.concat(ordered);
        const active = fileServer.mountMemoryHtml(session.name, fullBuf);
        const workspaces = await buildWorkspaces();
        return {
          content: [{ type: "text", text: active.url }],
          structuredContent: {
            done: true,
            active,
            history: store.listHistory(),
            workspaces,
            prefs: store.getPrefs(),
            serverOrigin: origin,
            pingUrl: fileServer.pingUrl,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: { error: message },
        };
      }
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  process.on("SIGINT", () => {
    fileServer.close();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    fileServer.close();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error("[html-preview] Fatal error:", err);
  process.exit(1);
});
