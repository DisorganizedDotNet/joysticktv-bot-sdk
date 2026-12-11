// Builds what gets published: dist/ with JavaScript and type declarations for every entry point.
// Bun runs the TypeScript in src/ directly (the "bun" condition in package.json), so the JavaScript here is for other
// tools, such as the bundler that builds a bot's web pages; the declarations are what every consumer type-checks against.
import { cpSync, rmSync } from "node:fs";

const ENTRIES = ["index", "types", "joystick/index", "storage/schema", "testing/index", "telemetry/index", "telemetry/otel", "runtime/commands", "runtime/settings", "web/control-client", "web/static", "web/cloudfront"];

rmSync("dist", { recursive: true, force: true });
const built = await Bun.build({
  entrypoints: ENTRIES.map((e) => `src/${e}.ts`).filter((p) => Bun.file(p).size > 0),
  root: "src",
  outdir: "dist",
  target: "bun",
  format: "esm",
  splitting: true,
  packages: "external",
});
if (!built.success) {
  for (const log of built.logs) console.error(log);
  process.exit(1);
}
const types = Bun.spawnSync(["bunx", "tsc", "-p", "tsconfig.build.json"], { stdout: "inherit", stderr: "inherit" });
if (types.exitCode !== 0) process.exit(types.exitCode ?? 1);
// The SDK's migrations are read from disk next to the code that applies them. The built code is bundled into the top
// of dist/, so that is where it looks.
cpSync("src/storage/migrations", "dist/migrations", { recursive: true });
console.log(`built ${built.outputs.length} files`);
