import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const distDir = resolve(rootDir, "dist");
const pkg = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8"));

mkdirSync(distDir, { recursive: true });

// 1. Build Node.js Host plugin bundle
await esbuild.build({
  entryPoints: [resolve(rootDir, "src/adapters/dsh-plugin.ts")],
  outfile: resolve(distDir, "dsh.js"),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  // Bundled CommonJS dependencies (e.g. YAML) still require Node built-ins.
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  sourcemap: true,
});

// 2. Build Browser Client UI panel wrapped in DSH's window.__ModuleLoader__.load({ id, factory }) protocol
const clientResult = await esbuild.build({
  entryPoints: [resolve(rootDir, "src/client/index.tsx")],
  bundle: true,
  write: false,
  platform: "browser",
  target: ["es2022"],
  format: "cjs",
  jsx: "automatic",
  sourcemap: false,
  minify: true,
  external: [
    "react",
    "react/jsx-runtime",
    "react-dom",
    "react-dom/client",
    "@deepseek-ai/cordis",
  ],
  define: {
    "process.env.NODE_ENV": '"production"',
  },
});

const rawClientCode = clientResult.outputFiles[0].text;
const wrappedClientCode = [
  `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory:function(require){`,
  `var module={exports:{}};var exports=module.exports;`,
  rawClientCode,
  `return module.exports;`,
  `}});`,
  "",
].join("\n");

writeFileSync(resolve(distDir, "client.js"), wrappedClientCode, "utf8");

console.log(
  `Bundled DSH plugin -> dist/dsh.js + dist/client.js (${(Buffer.byteLength(wrappedClientCode) / 1024).toFixed(1)} KB)`
);
