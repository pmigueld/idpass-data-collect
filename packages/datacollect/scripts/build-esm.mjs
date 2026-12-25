import { writeFile } from "node:fs/promises";
import { build } from "esbuild";

// Bundle only our relative imports so both entry points work in native ESM.
// Consumers still resolve third-party packages with their own export conditions.
await build({
  entryPoints: ["src/index.ts", "src/browser.ts"],
  outdir: "dist/esm",
  bundle: true,
  splitting: true,
  packages: "external",
  platform: "neutral",
  format: "esm",
  target: "es2022",
});
await writeFile("dist/esm/package.json", '{"type":"module"}\n');
