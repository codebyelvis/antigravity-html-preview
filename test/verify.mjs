import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const launcherPath = path.join(root, "bin", "html-preview-server");
const optionalRealProtoPath = (process.env.HTML_PREVIEW_REAL_HTML || "").trim();
const optionalRealRelAsset = (process.env.HTML_PREVIEW_REAL_REL_ASSET || "").trim();

const ALLOWED_PLUGIN_KEYS = new Set([
  "name",
  "description",
  "logo",
  "suggestedPrompts",
  "displayName",
  "version",
  "author",
  "homepage",
  "repository",
  "disabled",
]);

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function rawHttpRequest(urlString, options = {}) {
  const u = new URL(urlString);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: options.rawPath ?? u.pathname + u.search,
        method: options.method || "GET",
        headers: options.headers || {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function startMcpServer(dataDir, extraEnv = {}) {
  const proc = spawn("bash", [launcherPath, "--data-dir", dataDir], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...extraEnv },
  });
  let stderrBuf = "";
  proc.stderr.on("data", (d) => {
    stderrBuf += d.toString("utf8");
  });

  let stdoutBuf = "";
  const pending = new Map();
  proc.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8");
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    }
  });

  let nextId = 1;
  function rpc(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  function notify(method, params = {}) {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  return {
    proc,
    rpc,
    notify,
    getStderr: () => stderrBuf,
    stop: async () => {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await new Promise((r) => proc.once("exit", r));
      }
    },
  };
}

let passed = 0;
async function runCase(name, fn) {
  await fn();
  passed++;
  console.log(`PASS [${passed}]: ${name}`);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "html-preview-e2e-"));
const tempDataDir = path.join(tempRoot, "plugin-data");
const tempWorkspace = path.join(tempRoot, "workspace");
const tempSiteDir = path.join(tempWorkspace, "prototype");
const outsideFile = path.join(tempRoot, "secret-outside.txt");

let srv1 = null;
let srv2 = null;

try {
  // Prepare local test fixture directory (no mocks; real files on disk)
  fs.mkdirSync(path.join(tempSiteDir, "docs"), { recursive: true });
  fs.mkdirSync(path.join(tempSiteDir, "assets"), { recursive: true });
  fs.mkdirSync(path.join(tempWorkspace, "node_modules", "ignored-pkg"), { recursive: true });

  fs.writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE_ROOT", "utf8");

  const sampleHtml = [
    "<!doctype html>",
    '<html lang="zh-CN"><head><meta charset="utf-8"><title>测试原型页</title></head>',
    "<body><h1>你好，Antigravity！</h1><p>",
    "中文多字节边界测试🚀✨".repeat(400),
    "</p></body></html>",
  ].join("\n");
  const sampleHtmlPath = path.join(tempSiteDir, "index.html");
  const secondHtmlPath = path.join(tempWorkspace, "sub-report.htm");
  fs.writeFileSync(sampleHtmlPath, sampleHtml, "utf8");
  fs.writeFileSync(secondHtmlPath, "<html><head><title>子报告</title></head><body>ok</body></html>", "utf8");
  fs.writeFileSync(
    path.join(tempWorkspace, "node_modules", "ignored-pkg", "ignored.html"),
    "<html><body>should be ignored</body></html>",
    "utf8",
  );
  fs.writeFileSync(path.join(tempSiteDir, "docs", "spec.md"), "# 需求规则明细\n- 验证 200", "utf8");
  fs.writeFileSync(path.join(tempSiteDir, "assets", "app.css"), "body { color: #111; }", "utf8");
  fs.writeFileSync(path.join(tempSiteDir, "assets", "main.js"), "console.log('ok');", "utf8");
  fs.writeFileSync(
    path.join(tempSiteDir, "assets", "icon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"></svg>',
    "utf8",
  );
  // Minimal valid 1x1 PNG header bytes
  fs.writeFileSync(
    path.join(tempSiteDir, "assets", "pixel.png"),
    Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
  );
  // Symlink escaping tempSiteDir -> outsideFile
  fs.symlinkSync(outsideFile, path.join(tempSiteDir, "escape-link.txt"));

  await runCase("Manifest, Skill, Logo & App HTML compliance", async () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8"));
    assert.equal(manifest.name, "html-preview");
    assert.equal(manifest.displayName, "HTML Preview");
    assert.equal(manifest.author, "elvis");
    for (const k of Object.keys(manifest)) {
      assert.ok(ALLOWED_PLUGIN_KEYS.has(k), `Disallowed top-level field in plugin.json: ${k}`);
    }
    assert.ok(fs.existsSync(path.join(root, manifest.logo)), "logo.svg exists");
    assert.ok(
      fs.existsSync(path.join(root, "skills", "html-preview", "SKILL.md")),
      "companion SKILL.md exists",
    );
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(root, "mcp_config.json"), "utf8"));
    assert.ok(mcpCfg.mcpServers?.preview, "mcp_config.json declares preview server");
    assert.equal(mcpCfg.mcpServers.preview.tools?.preview_html?.eager, true);

    const appSrc = fs.readFileSync(path.join(root, "src", "app.ts"), "utf8");
    assert.match(appSrc, /@modelcontextprotocol\/ext-apps/);
    assert.match(
      appSrc,
      /setAttribute\("sandbox",\s*"allow-scripts allow-popups allow-modals allow-forms"\)/,
      "srcdoc fallback sets sandbox without allow-same-origin",
    );
    const appHtml = fs.readFileSync(path.join(root, "dist", "app.html"), "utf8");
    const serverMjs = fs.readFileSync(path.join(root, "dist", "server.mjs"), "utf8");
    const serverSrc = fs.readFileSync(path.join(root, "src", "server.ts"), "utf8");
    assert.ok(!/<form[\s>]/i.test(appHtml), "dist/app.html must not use <form> (CSP form-action none)");
    assert.ok(
      Buffer.byteLength(appHtml) <= 370_000,
      `dist/app.html should stay slim (<=370KB), got ${Buffer.byteLength(appHtml)} bytes`,
    );
    assert.ok(
      Buffer.byteLength(serverMjs) <= 700_000,
      `dist/server.mjs should stay minified (<=700KB), got ${Buffer.byteLength(serverMjs)} bytes`,
    );
    for (const [label, text] of [
      ["src/server.ts", serverSrc],
      ["src/app.ts", appSrc],
      ["dist/server.mjs", serverMjs],
      ["dist/app.html", appHtml],
    ]) {
      assert.ok(!text.includes("/tmp/hp-perf.log"), `${label} must not contain temp perf log path`);
      assert.ok(!text.includes("perfLog("), `${label} must not contain temp perfLog calls`);
      assert.ok(!text.includes("function beacon("), `${label} must not contain temp beacon helper`);
    }
  });

  srv1 = startMcpServer(tempDataDir);

  await runCase("MCP initialize handshake via bash launcher", async () => {
    const init = await srv1.rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "html-preview-verify", version: "1.0.0" },
    });
    assert.equal(init.serverInfo.name, "html-preview");
    srv1.notify("notifications/initialized");
  });

  let origin = "";
  await runCase("tools/list dual entrypoints & app-only visibility prefixes", async () => {
    const toolsRes = await srv1.rpc("tools/list");
    const previewTool = toolsRes.tools.find((t) => t.name === "preview_html");
    assert.ok(previewTool, "preview_html registered");
    assert.equal(previewTool._meta?.ui?.resourceUri, "ui://html-preview/app.html");
    const entrypoints = previewTool._meta?.["com.google.antigravity/ui"]?.entrypoints || [];
    assert.deepEqual(
      entrypoints.map((e) => `${e.type}:${e.title}`).sort(),
      ["aux_pane:HTML Preview", "global:HTML Preview"],
    );
    assert.ok(
      !previewTool.inputSchema?.required || previewTool.inputSchema.required.length === 0,
      "all preview_html params must be optional",
    );

    const fileViewerTool = toolsRes.tools.find((t) => t.name === "html_preview_file_viewer");
    assert.ok(fileViewerTool, "html_preview_file_viewer registered");
    assert.equal(fileViewerTool._meta?.ui?.resourceUri, "ui://html-preview/app.html");
    const fileEntry = fileViewerTool._meta?.["com.google.antigravity/ui"]?.entrypoints?.[0];
    assert.equal(fileEntry?.type, "file");
    assert.deepEqual(fileEntry?.extensions, [".html", ".htm"]);

    const appOnlyNames = [
      "html_preview_open",
      "html_preview_list_files",
      "html_preview_stat",
      "html_preview_read_chunk",
      "html_preview_state",
      "html_preview_match_file",
      "html_preview_upload_memory_chunk",
    ];
    for (const name of appOnlyNames) {
      const tool = toolsRes.tools.find((t) => t.name === name);
      assert.ok(tool, `${name} registered`);
      assert.deepEqual(tool._meta?.ui?.visibility, ["app"], `${name} hidden from model`);
    }
  });

  await runCase("resources/list & resources/read MCP App MIME and CSP", async () => {
    const listRes = await srv1.rpc("resources/list");
    const appRes = listRes.resources.find((r) => r.uri === "ui://html-preview/app.html");
    assert.ok(appRes, "ui://html-preview/app.html listed");
    assert.equal(appRes.mimeType, "text/html;profile=mcp-app");
    origin = appRes._meta?.ui?.csp?.frameDomains?.[0] || "";
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);

    const readRes = await srv1.rpc("resources/read", { uri: "ui://html-preview/app.html" });
    const item = readRes.contents?.[0];
    assert.equal(item?.mimeType, "text/html;profile=mcp-app");
    assert.ok(item?.text?.includes("<!doctype html>"));
    assert.deepEqual(item?._meta?.ui?.csp?.frameDomains, [origin]);

    // Second read exercises in-memory mtime-keyed cache and must return identical HTML
    const readRes2 = await srv1.rpc("resources/read", { uri: "ui://html-preview/app.html" });
    assert.equal(readRes2.contents?.[0]?.text, item?.text, "cached resources/read matches exactly");
  });

  await runCase("Empty {} preview_html returns history & workspace picker without active file", async () => {
    const res = await srv1.rpc("tools/call", {
      name: "preview_html",
      arguments: {},
    });
    assert.ok(!res.isError, "empty {} succeeds");
    assert.equal(res.structuredContent.active, null);
    assert.ok(Array.isArray(res.structuredContent.history));
    assert.ok(Array.isArray(res.structuredContent.workspaces));

    const wsRes = await srv1.rpc("tools/call", {
      name: "preview_html",
      arguments: { workspaceDir: tempWorkspace },
    });
    assert.ok(!wsRes.isError);
    assert.equal(wsRes.structuredContent.active, null);
    const scannedNames = (wsRes.structuredContent.workspaceScan?.files || []).map((f) => f.name);
    assert.ok(scannedNames.includes("index.html"));
    assert.ok(scannedNames.includes("sub-report.htm"));
    assert.ok(!scannedNames.includes("ignored.html"), "node_modules HTML excluded");
  });

  let mountedUrl = "";
  let token = "";
  let rootId = "";

  await runCase("Open fixture HTML, serve MIME types, HEAD, Range 206, no-store, reject POST", async () => {
    const openRes = await srv1.rpc("tools/call", {
      name: "preview_html",
      arguments: { path: sampleHtmlPath },
    });
    assert.ok(!openRes.isError);
    mountedUrl = openRes.structuredContent.active.url;
    const m = /^http:\/\/127\.0\.0\.1:\d+\/s\/([a-f0-9]{48})\/([a-f0-9]{24})\/index\.html$/.exec(
      mountedUrl,
    );
    assert.ok(m, `URL matches /s/<48-hex-token>/<24-hex-random-rootId>/relPath, got ${mountedUrl}`);
    token = m[1];
    rootId = m[2];
    const predictableRootId = crypto
      .createHash("sha256")
      .update(fs.realpathSync.native(tempSiteDir))
      .digest("hex")
      .slice(0, 24);
    assert.notEqual(rootId, predictableRootId, "rootId must be random and unpredictable");

    // Re-mounting the same directory reuses the same random rootId in-process.
    const reopenRes = await srv1.rpc("tools/call", {
      name: "html_preview_open",
      arguments: { path: sampleHtmlPath },
    });
    assert.equal(reopenRes.structuredContent.active.rootId, rootId);

    const htmlRes = await fetch(mountedUrl);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(htmlRes.headers.get("cache-control"), "no-store");
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await htmlRes.text(), sampleHtml);

    const headRes = await fetch(mountedUrl, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal((await headRes.text()).length, 0);

    const postRes = await fetch(mountedUrl, { method: "POST" });
    assert.equal(postRes.status, 405);

    const mimeChecks = [
      ["docs/spec.md", "text/markdown; charset=utf-8"],
      ["assets/app.css", "text/css; charset=utf-8"],
      ["assets/main.js", "application/javascript; charset=utf-8"],
      ["assets/icon.svg", "image/svg+xml"],
      ["assets/pixel.png", "image/png"],
    ];
    for (const [rel, expectedMime] of mimeChecks) {
      const resp = await fetch(new URL(rel, mountedUrl));
      assert.equal(resp.status, 200, `${rel} returns 200`);
      assert.equal(resp.headers.get("content-type"), expectedMime, `${rel} MIME`);
      assert.equal(resp.headers.get("cache-control"), "no-store", `${rel} no-store`);
    }

    const rangeRes = await fetch(new URL("assets/pixel.png", mountedUrl), {
      headers: { Range: "bytes=0-3" },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-length"), "4");
    const pngMagic = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(pngMagic.toString("hex"), "89504e47");

    const pingRes = await fetch(openRes.structuredContent.pingUrl);
    assert.equal(pingRes.status, 200);
    assert.equal(await pingRes.text(), "ok");
  });

  await runCase("Security: Invalid tokens (hex & non-hex) rejected with 403", async () => {
    const r1 = await fetch(`${origin}/s/${"0".repeat(48)}/${rootId}/index.html`);
    assert.equal(r1.status, 403);
    const r2 = await fetch(`${origin}/s/not-even-hex!/${rootId}/index.html`);
    assert.equal(r2.status, 403);
    const r3 = await fetch(`${origin}/s/invalid-token/__ping`);
    assert.equal(r3.status, 403);
  });

  await runCase("Security: DNS rebinding Host header rejected with 403", async () => {
    const resp = await rawHttpRequest(mountedUrl, { headers: { Host: "evil.example.com" } });
    assert.equal(resp.status, 403);
  });

  await runCase("Security: Path traversal (raw & URL-encoded) and symlink escape rejected with 403", async () => {
    const rawTrav = await rawHttpRequest(mountedUrl, {
      rawPath: `/s/${token}/${rootId}/../../secret-outside.txt`,
    });
    assert.equal(rawTrav.status, 403, "raw .. traversal blocked 403");

    const encTrav = await rawHttpRequest(mountedUrl, {
      rawPath: `/s/${token}/${rootId}/..%2f..%2fsecret-outside.txt`,
    });
    assert.equal(encTrav.status, 403, "encoded ..%2f traversal blocked 403");

    const symEscape = await fetch(`${origin}/s/${token}/${rootId}/escape-link.txt`);
    assert.equal(symEscape.status, 403, "symlink escape outside root blocked 403");
  });

  await runCase("Security: Sensitive directories (~/.gemini, ~/.ssh, /etc + macOS case variants) blocked", async () => {
    const home = os.homedir();
    const sensitiveTargets = [
      path.join(home, ".gemini", "config", "plugins", "html-preview", "plugin.json"),
      "/etc/hosts",
    ];
    const sshDir = path.join(home, ".ssh");
    if (fs.existsSync(sshDir)) {
      sensitiveTargets.push(sshDir);
    }

    if (process.platform === "darwin") {
      // macOS case-insensitive APFS bypass attempts
      sensitiveTargets.push(
        path.join(home.toLowerCase(), ".GEMINI", "config", "plugins", "html-preview", "plugin.json"),
        "/private/ETC/hosts",
      );
      if (fs.existsSync(sshDir)) {
        sensitiveTargets.push(path.join(home.toLowerCase(), ".SSH"));
      }
      const keychainsDir = path.join(home, "Library", "Keychains");
      if (fs.existsSync(keychainsDir)) {
        sensitiveTargets.push(path.join(home.toLowerCase(), "library", "KEYCHAINS"));
      }
    }

    for (const target of sensitiveTargets) {
      const openErr = await srv1.rpc("tools/call", {
        name: "preview_html",
        arguments: { path: target },
      });
      assert.equal(openErr.isError, true, `preview_html must reject ${target}`);
      if (fs.existsSync(target)) {
        assert.match(
          String(openErr.structuredContent?.error || ""),
          /拒绝/,
          `existing sensitive path ${target} must be rejected by sensitive guard`,
        );
      }
    }

    const scanGemini = await srv1.rpc("tools/call", {
      name: "html_preview_list_files",
      arguments: { mode: "scan", dir: path.join(home, ".gemini") },
    });
    assert.equal(scanGemini.isError, true, "list_files must reject ~/.gemini");

    if (process.platform === "darwin") {
      const scanGeminiCase = await srv1.rpc("tools/call", {
        name: "html_preview_list_files",
        arguments: { mode: "scan", dir: path.join(home.toLowerCase(), ".GEMINI") },
      });
      assert.equal(scanGeminiCase.isError, true, "list_files must reject case-variant ~/.GEMINI");
    }

    // Hermetic isolated-HOME check: proves ~/.gemini & home-parent guards genuinely fire even on clean CI runners
    const fakeHome = path.join(tempRoot, "fake-home");
    const fakeGemini = path.join(fakeHome, ".gemini");
    const fakeGeminiHtml = path.join(fakeGemini, "secret.html");
    const fakeDesktop = path.join(fakeHome, "Desktop");
    const fakeDesktopHtml = path.join(fakeDesktop, "page.html");
    fs.mkdirSync(fakeGemini, { recursive: true });
    fs.mkdirSync(fakeDesktop, { recursive: true });
    fs.writeFileSync(fakeGeminiHtml, "<html><body>secret</body></html>", "utf8");
    fs.writeFileSync(fakeDesktopHtml, "<html><body>desktop</body></html>", "utf8");

    const isoSrv = startMcpServer(path.join(tempRoot, "iso-data"), { HOME: fakeHome });
    try {
      await isoSrv.rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "html-preview-iso-verify", version: "1.0.0" },
      });
      isoSrv.notify("notifications/initialized");

      const isoOpen = await isoSrv.rpc("tools/call", {
        name: "preview_html",
        arguments: { path: fakeGeminiHtml },
      });
      assert.equal(isoOpen.isError, true, "isolated HOME ~/.gemini/secret.html rejected");
      assert.match(String(isoOpen.structuredContent?.error || ""), /拒绝访问敏感路径/);

      const isoScan = await isoSrv.rpc("tools/call", {
        name: "html_preview_list_files",
        arguments: { mode: "scan", dir: fakeGemini },
      });
      assert.equal(isoScan.isError, true, "isolated HOME scan ~/.gemini rejected");
      assert.match(String(isoScan.structuredContent?.error || ""), /拒绝扫描敏感目录/);

      const secretBytes = fs.readFileSync(fakeGeminiHtml);
      const isoMatch = await isoSrv.rpc("tools/call", {
        name: "html_preview_match_file",
        arguments: {
          name: "secret.html",
          sha256: sha256(secretBytes),
          size: secretBytes.length,
        },
      });
      assert.equal(isoMatch.structuredContent?.matched, false, "isolated HOME ~/.gemini never matched");

      // Direct child of $HOME (e.g. ~/Desktop) must report canMountParent=false so toolbar ↑ button stays disabled
      const desktopOpen = await isoSrv.rpc("tools/call", {
        name: "preview_html",
        arguments: { path: fakeDesktopHtml },
      });
      assert.ok(!desktopOpen.isError, "opening ~/Desktop/page.html succeeds");
      assert.equal(
        desktopOpen.structuredContent.active.canMountParent,
        false,
        "canMountParent must be false when parent is $HOME",
      );
    } finally {
      await isoSrv.stop();
    }

    const unmountedStat = await srv1.rpc("tools/call", {
      name: "html_preview_stat",
      arguments: { path: outsideFile },
    });
    assert.equal(unmountedStat.isError, true, "stat rejects unmounted file");

    const unmountedChunk = await srv1.rpc("tools/call", {
      name: "html_preview_read_chunk",
      arguments: { path: outsideFile },
    });
    assert.equal(unmountedChunk.isError, true, "read_chunk rejects unmounted file");
  });

  await runCase("html_preview_list_files scan query filtering & directory browse", async () => {
    const filtered = await srv1.rpc("tools/call", {
      name: "html_preview_list_files",
      arguments: { mode: "scan", dir: tempWorkspace, query: "sub-report" },
    });
    assert.ok(!filtered.isError);
    assert.equal(filtered.structuredContent.workspaceScan.files.length, 1);
    assert.equal(filtered.structuredContent.workspaceScan.files[0].name, "sub-report.htm");

    const browsed = await srv1.rpc("tools/call", {
      name: "html_preview_list_files",
      arguments: { mode: "browse", dir: tempWorkspace },
    });
    assert.ok(!browsed.isError);
    assert.ok(
      browsed.structuredContent.browse.items.some((i) => i.name === "prototype" && i.hasIndexHtml),
    );
  });

  await runCase("html_preview_stat detects mtime & size updates for auto-refresh", async () => {
    const s1 = await srv1.rpc("tools/call", {
      name: "html_preview_stat",
      arguments: { path: sampleHtmlPath },
    });
    assert.ok(!s1.isError);
    const prevSize = s1.structuredContent.size;
    const prevMtime = s1.structuredContent.mtimeMs;

    fs.appendFileSync(sampleHtmlPath, "\n<!-- updated -->", "utf8");
    const future = new Date(Date.now() + 3000);
    fs.utimesSync(sampleHtmlPath, future, future);

    const s2 = await srv1.rpc("tools/call", {
      name: "html_preview_stat",
      arguments: { path: sampleHtmlPath },
    });
    assert.ok(!s2.isError);
    assert.ok(s2.structuredContent.size > prevSize, "size increased");
    assert.notEqual(s2.structuredContent.mtimeMs, prevMtime, "mtime changed");
  });

  await runCase("html_preview_read_chunk reassembles multi-byte UTF-8 losslessly across chunk boundaries", async () => {
    const diskBytes = fs.readFileSync(sampleHtmlPath);
    const parts = [];
    let offset = 0;
    let calls = 0;
    while (true) {
      const res = await srv1.rpc("tools/call", {
        name: "html_preview_read_chunk",
        arguments: { path: sampleHtmlPath, offset, length: 4096 },
      });
      assert.ok(!res.isError);
      calls++;
      parts.push(Buffer.from(res.structuredContent.chunkBase64, "base64"));
      if (res.structuredContent.done) break;
      offset = res.structuredContent.nextOffset;
    }
    assert.ok(calls >= 3, `expected multi-chunk read, got ${calls}`);
    const reassembled = Buffer.concat(parts);
    assert.equal(sha256(reassembled), sha256(diskBytes), "chunked bytes match disk exactly");
  });

  await runCase("PLUGIN_DATA state persistence across server restarts", async () => {
    const stRes = await srv1.rpc("tools/call", {
      name: "html_preview_state",
      arguments: { viewport: "mobile", autoRefresh: true, lastWorkspace: tempWorkspace },
    });
    assert.ok(!stRes.isError);
    assert.equal(stRes.structuredContent.prefs.viewport, "mobile");
    assert.equal(stRes.structuredContent.prefs.autoRefresh, true);
    assert.ok(fs.existsSync(path.join(tempDataDir, "state.json")), "state.json written to PLUGIN_DATA");

    await srv1.stop();
    srv1 = null;

    srv2 = startMcpServer(tempDataDir);
    await srv2.rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "html-preview-verify-restart", version: "1.0.0" },
    });
    srv2.notify("notifications/initialized");

    const emptyAfterRestart = await srv2.rpc("tools/call", {
      name: "preview_html",
      arguments: {},
    });
    assert.ok(!emptyAfterRestart.isError);
    assert.equal(emptyAfterRestart.structuredContent.prefs.viewport, "mobile");
    assert.equal(emptyAfterRestart.structuredContent.prefs.autoRefresh, true);
    assert.ok(
      emptyAfterRestart.structuredContent.history.some(
        (h) => h.filePath === fs.realpathSync(sampleHtmlPath),
      ),
      "history persisted across restarts",
    );
  });

  // Generate a self-contained >760KB multi-section HTML prototype + relative markdown asset on disk
  const largeProtoPath = path.join(tempSiteDir, "large-prototype.html");
  const largeSpecRel = "specs/rules-detail.md";
  const largeSpecPath = path.join(tempSiteDir, "specs", "rules-detail.md");
  fs.mkdirSync(path.dirname(largeSpecPath), { recursive: true });
  const largeSpecContent = `# Interactive Prototype Spec\n\n- Supports relative UTF-8 Markdown fetch\n- Verified byte-exact over loopback HTTP\n${"- Section item detail\n".repeat(120)}`;
  fs.writeFileSync(largeSpecPath, largeSpecContent, "utf8");
  const sectionBlock = `<section class="card"><h2>模块交互面板</h2><p>${"本地原型大数据渲染与相对资源验证数据块。".repeat(30)}</p></section>\n`;
  const largeProtoHtml = [
    "<!doctype html>",
    '<html lang="zh-CN"><head><meta charset="utf-8"><title>Large Prototype Fixture (>760KB)</title></head><body>',
    sectionBlock.repeat(480),
    `<script>window.__loadSpec = () => fetch(${JSON.stringify(largeSpecRel)});</script>`,
    "</body></html>",
  ].join("\n");
  fs.writeFileSync(largeProtoPath, largeProtoHtml, "utf8");

  await runCase("Large >760KB prototype HTML, relative Markdown fetch & chunked srcdoc E2E check", async () => {
    const largeDisk = fs.readFileSync(largeProtoPath);
    const specDisk = fs.readFileSync(largeSpecPath);
    assert.ok(largeDisk.length > 760_000, `Expected >760KB fixture HTML, got ${largeDisk.length}`);

    const openLarge = await srv2.rpc("tools/call", {
      name: "preview_html",
      arguments: { path: largeProtoPath },
    });
    assert.ok(!openLarge.isError, "preview_html opens >760KB prototype");
    const protoUrl = openLarge.structuredContent.active.url;

    const protoResp = await fetch(protoUrl);
    assert.equal(protoResp.status, 200);
    assert.equal(protoResp.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(protoResp.headers.get("cache-control"), "no-store");
    const protoBody = Buffer.from(await protoResp.arrayBuffer());
    assert.equal(protoBody.length, largeDisk.length, ">760KB prototype byte length exact match");
    assert.equal(sha256(protoBody), sha256(largeDisk), ">760KB prototype SHA-256 exact match");

    const relMdUrl = new URL(largeSpecRel, protoUrl);
    const mdResp = await fetch(relMdUrl);
    assert.equal(mdResp.status, 200, `relative ${largeSpecRel} returns 200`);
    assert.equal(mdResp.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(mdResp.headers.get("cache-control"), "no-store");
    const mdBody = Buffer.from(await mdResp.arrayBuffer());
    assert.equal(sha256(mdBody), sha256(specDisk), "relative markdown SHA-256 exact match");

    // Verify srcdoc chunked fallback handles the full >760KB file cleanly under 1 MiB per call
    const chunks = [];
    let offset = 0;
    let chunkCount = 0;
    while (true) {
      const cRes = await srv2.rpc("tools/call", {
        name: "html_preview_read_chunk",
        arguments: { path: largeProtoPath, offset, length: 262144 },
      });
      assert.ok(!cRes.isError);
      const b64 = cRes.structuredContent.chunkBase64;
      assert.ok(b64.length < 400_000, "single chunk well under 1 MiB CallToolResult limit");
      chunks.push(Buffer.from(b64, "base64"));
      chunkCount++;
      if (cRes.structuredContent.done) break;
      offset = cRes.structuredContent.nextOffset;
    }
    assert.ok(chunkCount >= 3, `expected >=3 chunks for >760KB file, got ${chunkCount}`);
    assert.equal(
      sha256(Buffer.concat(chunks)),
      sha256(largeDisk),
      ">760KB prototype chunked reassembly SHA-256 exact match",
    );
    console.log(
      `LARGE_PROTOTYPE_VERIFIED: htmlBytes=${protoBody.length} mdBytes=${mdBody.length} chunks=${chunkCount}`,
    );
  });

  await runCase("File entrypoint: fast-path prewarm, SHA-256 match, sensitive ~/.gemini rejection, and out-of-order parallel chunked memory fallback", async () => {
    const tViewer0 = performance.now();
    const fileToolRes = await srv2.rpc("tools/call", {
      name: "html_preview_file_viewer",
      arguments: {
        file: {
          name: "large-prototype.html",
          resourceUri: "antigravity-file://00000000-0000-0000-0000-000000000001/large-prototype.html",
        },
      },
    });
    const viewerMs = performance.now() - tViewer0;
    assert.ok(!fileToolRes.isError);
    assert.equal(fileToolRes.structuredContent.mode, "file");
    assert.equal(fileToolRes.structuredContent.file.name, "large-prototype.html");
    assert.ok(viewerMs < 500, `html_preview_file_viewer fast path expected <500ms, got ${Math.round(viewerMs)}ms`);

    const largeDisk = fs.readFileSync(largeProtoPath);
    const tMatch0 = performance.now();
    const matchLarge = await srv2.rpc("tools/call", {
      name: "html_preview_match_file",
      arguments: {
        name: "large-prototype.html",
        sha256: sha256(largeDisk),
        size: largeDisk.length,
      },
    });
    const matchMs = performance.now() - tMatch0;
    assert.ok(!matchLarge.isError);
    assert.equal(matchLarge.structuredContent.matched, true, ">760KB prototype matched via SHA-256");
    assert.equal(
      matchLarge.structuredContent.active.filePath,
      fs.realpathSync.native(largeProtoPath),
    );
    assert.ok(matchMs < 500, `warm/prewarmed match_file expected <500ms, got ${Math.round(matchMs)}ms`);

    const matchedMdResp = await fetch(
      new URL(largeSpecRel, matchLarge.structuredContent.active.url),
    );
    assert.equal(matchedMdResp.status, 200, "matched file entrypoint serves relative markdown 200");

    // Sensitive file inside ~/.gemini must NEVER be matched
    const appHtmlDisk = fs.readFileSync(path.join(root, "dist", "app.html"));
    const matchSensitive = await srv2.rpc("tools/call", {
      name: "html_preview_match_file",
      arguments: {
        name: "app.html",
        sha256: sha256(appHtmlDisk),
        size: appHtmlDisk.length,
      },
    });
    assert.ok(!matchSensitive.isError);
    assert.equal(matchSensitive.structuredContent.matched, false, "sensitive ~/.gemini file must not match");

    // Parallel / out-of-order chunked memory fallback for unmatched ephemeral HTML
    const ephemeralHtml = Buffer.from(
      `<!doctype html><html><head><title>临时内存页</title></head><body>${"临时内容".repeat(500)}</body></html>`,
      "utf8",
    );
    const cLen = Math.ceil(ephemeralHtml.length / 3);
    const uploadId = "test_mem_upload_parallel";
    const [r2, r0, r1] = await Promise.all([
      srv2.rpc("tools/call", {
        name: "html_preview_upload_memory_chunk",
        arguments: {
          uploadId,
          name: "ephemeral.html",
          chunkIndex: 2,
          totalChunks: 3,
          chunkBase64: ephemeralHtml.subarray(cLen * 2).toString("base64"),
        },
      }),
      srv2.rpc("tools/call", {
        name: "html_preview_upload_memory_chunk",
        arguments: {
          uploadId,
          name: "ephemeral.html",
          chunkIndex: 0,
          totalChunks: 3,
          chunkBase64: ephemeralHtml.subarray(0, cLen).toString("base64"),
        },
      }),
      srv2.rpc("tools/call", {
        name: "html_preview_upload_memory_chunk",
        arguments: {
          uploadId,
          name: "ephemeral.html",
          chunkIndex: 1,
          totalChunks: 3,
          chunkBase64: ephemeralHtml.subarray(cLen, cLen * 2).toString("base64"),
        },
      }),
    ]);
    for (const r of [r0, r1, r2]) assert.ok(!r.isError);
    const doneRes = [r0, r1, r2].find((r) => r.structuredContent?.done === true);
    assert.ok(doneRes, "exactly one parallel chunk call completes assembly");
    assert.equal(doneRes.structuredContent.active.isMemoryFallback, true);
    const memUrl = doneRes.structuredContent.active.url;
    const memResp = await fetch(memUrl);
    assert.equal(memResp.status, 200);
    assert.equal(memResp.headers.get("cache-control"), "no-store");
    assert.equal(sha256(Buffer.from(await memResp.arrayBuffer())), sha256(ephemeralHtml));

    const memBadToken = await fetch(memUrl.replace(/\/s\/[a-f0-9]+\//, `/s/${"0".repeat(48)}/`));
    assert.equal(memBadToken.status, 403, "memory route rejects invalid token with 403");
  });

  if (optionalRealProtoPath) {
    await runCase("Optional local real prototype E2E check (HTML_PREVIEW_REAL_HTML)", async () => {
      assert.ok(fs.existsSync(optionalRealProtoPath), `File exists: ${optionalRealProtoPath}`);
      const realDisk = fs.readFileSync(optionalRealProtoPath);
      const openReal = await srv2.rpc("tools/call", {
        name: "preview_html",
        arguments: { path: optionalRealProtoPath },
      });
      assert.ok(!openReal.isError, "preview_html opens HTML_PREVIEW_REAL_HTML");
      const protoUrl = openReal.structuredContent.active.url;
      const protoResp = await fetch(protoUrl);
      assert.equal(protoResp.status, 200);
      const protoBody = Buffer.from(await protoResp.arrayBuffer());
      assert.equal(sha256(protoBody), sha256(realDisk), "real prototype SHA-256 exact match");

      if (optionalRealRelAsset) {
        const relDisk = fs.readFileSync(path.resolve(path.dirname(optionalRealProtoPath), optionalRealRelAsset));
        const relResp = await fetch(new URL(optionalRealRelAsset, protoUrl));
        assert.equal(relResp.status, 200, `relative asset ${optionalRealRelAsset} returns 200`);
        assert.equal(
          sha256(Buffer.from(await relResp.arrayBuffer())),
          sha256(relDisk),
          "relative asset SHA-256 exact match",
        );
      }

      const matchReal = await srv2.rpc("tools/call", {
        name: "html_preview_match_file",
        arguments: {
          name: path.basename(optionalRealProtoPath),
          sha256: sha256(realDisk),
          size: realDisk.length,
        },
      });
      assert.ok(!matchReal.isError);
      assert.equal(matchReal.structuredContent.matched, true);
      assert.equal(
        matchReal.structuredContent.active.filePath,
        fs.realpathSync.native(optionalRealProtoPath),
      );
    });
  }

  if (process.env.ANTIGRAVITY_CSRF_TOKEN) {
    await runCase("Live AGY Language Server plugin discovery & MCP_SERVER_STATUS_READY check", async () => {
      const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || "localhost:5387";
      const headers = {
        "Content-Type": "application/json",
        "x-codeium-csrf-token": process.env.ANTIGRAVITY_CSRF_TOKEN,
      };
      const pluginsResp = await fetch(
        `http://${lsAddr}/exa.language_server_pb.LanguageServerService/GetAllPlugins`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ metadata: { ideName: "antigravity" } }),
        },
      );
      assert.equal(pluginsResp.status, 200, "GetAllPlugins HTTP 200");
      const pluginsJson = await pluginsResp.json();
      const plugin = (pluginsJson.plugins || []).find((p) => p.name === "html-preview");
      assert.ok(plugin, "html-preview discovered by AGY Language Server");
      assert.ok(
        (plugin.skills || []).some((s) => s.name === "html-preview"),
        "html-preview companion skill discovered",
      );

      const statesResp = await fetch(
        `http://${lsAddr}/exa.language_server_pb.LanguageServerService/GetMcpServerStates`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({}),
        },
      );
      assert.equal(statesResp.status, 200, "GetMcpServerStates HTTP 200");
      const statesJson = await statesResp.json();
      const state = (statesJson.states || []).find(
        (s) => s.spec?.serverName === "html-preview_preview",
      );
      assert.ok(state, "html-preview_preview state present");
      assert.equal(state.status, "MCP_SERVER_STATUS_READY");
      assert.ok(
        (state.toolErrors || []).every((e) => !e),
        `expected zero toolErrors, got ${JSON.stringify(state.toolErrors)}`,
      );
      console.log(
        `LIVE_AGY_PLUGIN_VERIFIED: status=${state.status} tools=${(state.tools || []).length}`,
      );
    });
  } else {
    console.log(
      "INFO: ANTIGRAVITY_CSRF_TOKEN not set in isolated daemon environment; live LS check skipped here (run in AGY host shell for live GetAllPlugins/GetMcpServerStates verification).",
    );
  }

  if (srv2.getStderr().trim()) {
    throw new Error(`Unexpected MCP server stderr: ${srv2.getStderr()}`);
  }

  console.log(`\nREAL_CHAIN_EVIDENCE: VERIFIED`);
  console.log(`Ran ${passed} tests — ${passed} passed, 0 failed`);
} finally {
  if (srv1) await srv1.stop();
  if (srv2) await srv2.stop();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
