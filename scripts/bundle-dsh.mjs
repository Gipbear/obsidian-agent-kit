import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const distDir = resolve(rootDir, "dist");

mkdirSync(distDir, { recursive: true });

await esbuild.build({
  entryPoints: [resolve(rootDir, "src/adapters/dsh-plugin.ts")],
  outfile: resolve(distDir, "dsh.js"),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  sourcemap: true,
});

console.log("Bundled DSH host plugin -> dist/dsh.js");
