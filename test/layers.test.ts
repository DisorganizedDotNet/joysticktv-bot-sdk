// The source is layered: each folder may import only the folders below it. This is what keeps the Joystick client free
// of the database and the web server, and the entry points a bot's web pages import free of server code.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const SRC = new URL("../src", import.meta.url).pathname;
const ALLOWED: Record<string, string[]> = {
  telemetry: [],
  joystick: ["telemetry"],
  storage: ["telemetry"],
  runtime: ["joystick", "storage", "telemetry"],
  web: ["runtime", "joystick", "storage", "telemetry"],
};

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
const layerOf = (file: string) => relative(SRC, file).split("/")[0]!;
/** Relative imports of a file: `[specifier, typeOnly]`. */
function imports(file: string): [string, boolean][] {
  const src = readFileSync(file, "utf8");
  const out: [string, boolean][] = [];
  for (const m of src.matchAll(/^\s*(import|export)\s+(type\s+)?[^;]*?from\s+"([^"]+)"/gm)) out.push([m[3]!, !!m[2]]);
  for (const m of src.matchAll(/import\("([^"]+)"\)/g)) out.push([m[1]!, false]);
  return out;
}
const target = (file: string, spec: string) => {
  const base = resolve(dirname(file), spec);
  return [`${base}.ts`, join(base, "index.ts")].find((p) => files(SRC).includes(p));
};

test("each layer imports only the layers below it", () => {
  const broken: string[] = [];
  for (const file of files(SRC)) {
    const layer = layerOf(file);
    const allowed = ALLOWED[layer];
    if (!allowed) continue; // the files at the top of src/ and testing/ put everything together
    for (const [spec] of imports(file)) {
      if (!spec.startsWith(".")) continue;
      const to = target(file, spec);
      if (!to) continue;
      const toLayer = layerOf(to);
      if (toLayer !== layer && !allowed.includes(toLayer)) broken.push(`${relative(SRC, file)} imports ${relative(SRC, to)}`);
    }
  }
  expect(broken).toEqual([]);
});

test("the Joystick client needs no database, web framework or SQLite", () => {
  const outside = files(join(SRC, "joystick")).flatMap((f) => imports(f).filter(([s]) => !s.startsWith(".")).map(([s]) => `${relative(SRC, f)}: ${s}`));
  expect(outside).toEqual([]);
});

test("what a bot's web pages import pulls in no server code", () => {
  // Followed through value imports only: `import type` is erased when the page is built.
  const SERVER = /^(bun:|node:|elysia|drizzle-orm|@elysiajs|@opentelemetry|@openfeature)/;
  for (const entry of ["types.ts", "runtime/commands.ts", "runtime/settings.ts", "web/control-client.ts", "site/theme.ts", "site/control-client.ts", "site/reload.ts", "site/icons.ts"]) {
    const seen = new Set<string>();
    const reached: string[] = [];
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const [spec, typeOnly] of imports(file)) {
        if (typeOnly) continue;
        if (!spec.startsWith(".")) {
          if (SERVER.test(spec)) reached.push(`${relative(SRC, file)}: ${spec}`);
          continue;
        }
        const to = target(file, spec);
        if (to) walk(to);
      }
    };
    walk(join(SRC, entry));
    expect(reached, entry).toEqual([]);
  }
});
