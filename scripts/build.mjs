import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist");
fs.mkdirSync(distDir, { recursive: true });

// Drop 44 unused Zod v4 i18n locale tables (~260 KB) while keeping English locale intact.
const enLocalePath = path.join(root, "node_modules/zod/v4/locales/en.js");
const slimZodLocalesPlugin = fs.existsSync(enLocalePath)
  ? {
      name: "slim-zod-locales",
      setup(build) {
        build.onResolve({ filter: /locales\/index\.js$/ }, (args) => {
          if (args.importer.replace(/\\/g, "/").includes("/zod/v4/")) {
            return { path: "zod-locales-en", namespace: "slim" };
          }
          return null;
        });
        build.onLoad({ filter: /^zod-locales-en$/, namespace: "slim" }, () => ({
          contents: `export { default as en } from ${JSON.stringify(enLocalePath)};`,
          loader: "js",
          resolveDir: root,
        }));
      },
    }
  : null;
const sharedPlugins = slimZodLocalesPlugin ? [slimZodLocalesPlugin] : [];

// 1. Bundle MCP server into a standalone executable ESM file (zero runtime node_modules needed).
const serverOut = path.join(distDir, "server.mjs");
await esbuild.build({
  entryPoints: [path.join(root, "src/server.ts")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  minify: true,
  plugins: sharedPlugins,
  outfile: serverOut,
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
});
fs.chmodSync(serverOut, 0o755);

// 2. Bundle MCP App client JS and inline into a single self-contained app.html.
const appResult = await esbuild.build({
  entryPoints: [path.join(root, "src/app.ts")],
  bundle: true,
  platform: "browser",
  target: "es2022",
  format: "esm",
  minify: true,
  plugins: sharedPlugins,
  write: false,
});

const bundledJs = appResult.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const template = fs.readFileSync(path.join(root, "src/app.template.html"), "utf8");
const marker = "/*__APP_BUNDLE__*/";
if (!template.includes(marker)) {
  throw new Error(`Template missing ${marker} placeholder`);
}
const finalHtml = template.replace(marker, () => bundledJs);
const appOut = path.join(distDir, "app.html");
fs.writeFileSync(appOut, finalHtml, "utf8");

console.log(
  `Built dist/server.mjs (${fs.statSync(serverOut).size} bytes) and dist/app.html (${fs.statSync(appOut).size} bytes)`,
);
