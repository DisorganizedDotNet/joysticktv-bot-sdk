#!/bin/sh
# Every check CI runs, as one script, so a laptop runs exactly what GitHub Actions runs.
#   scripts/checks.sh <check> [<check>...]      scripts/checks.sh all
#
#   tests        bun test                              typecheck    tsc
#   migrations   the schema matches its migrations     audit        known-vulnerable dependencies (high and up fail)
#   secrets      gitleaks over the whole git history   workflows    actionlint + zizmor on .github/workflows
#   shell        shellcheck                            sast         semgrep
#   package      packs the SDK and uses it from a separate project (a bot, and a site built from its pages)
#   examples     starts each example; the telemetry one must deliver a trace and metrics
#
# The scanners run from their publishers' images, pinned by digest: nothing is installed, and a new release can't change
# what CI runs until the digest here changes. They get the repo read-only and, where they don't need it, no network.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

GITLEAKS=ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f
ACTIONLINT=rhysd/actionlint:1.7.12@sha256:b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667
ZIZMOR=ghcr.io/zizmorcore/zizmor:1.33.1@sha256:ecd3ffe6158de1322e05a044ed43749bee12b1dccb7e1a7859bc6ac4b2a1c516
SEMGREP=semgrep/semgrep:1.188.0@sha256:6b9720fe4840fd9469f9189ce61a8cfa5ff6200c786e7ef5a822c3ec58f880c8

# Runs a scanner image with the repo mounted read-only at its own path (so paths in reports match).
# In a git worktree .git is a pointer to the main checkout, so that folder is mounted too.
scan() {
  net=$1
  shift
  common=$(cd "$(git rev-parse --git-common-dir)" && pwd)
  docker run --rm --quiet --network "$net" -v "$ROOT:$ROOT:ro" -v "$common:$common:ro" -w "$ROOT" \
    -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e "GIT_CONFIG_VALUE_0=*" "$@"
}

check_tests() { bun test; }

check_typecheck() { bun run typecheck; }

# A schema change without its migration would only show up as a crash when a bot next starts.
check_migrations() {
  bun run db:generate >/dev/null
  # What generating just changed or added, whether or not the existing files are committed yet.
  changed=$(git diff --name-only -- src/storage/migrations; git ls-files --others --exclude-standard -- src/storage/migrations)
  if [ -n "$changed" ]; then
    echo "the schema and its migrations disagree (run db:generate and commit the result):" >&2
    echo "$changed" >&2
    return 1
  fi
}

check_audit() { bun audit --audit-level=high; }

check_secrets() { scan none "$GITLEAKS" git --redact --no-banner "$ROOT"; }

check_workflows() {
  scan none "$ACTIONLINT" -color
  scan none "$ZIZMOR" --offline --min-severity low .github
}

check_shell() {
  # shellcheck disable=SC2046
  shellcheck -S warning $(git ls-files '*.sh')
}

# Rule packs come from Semgrep's registry (hence the network); nothing about the repo is sent (--metrics=off).
check_sast() {
  scan bridge "$SEMGREP" semgrep scan --metrics=off --error --quiet \
    --config p/typescript --config p/javascript --config p/security-audit \
    --exclude node_modules --exclude dist .
}

# Packs the SDK as it would be published and uses it from a separate project, in a folder with a space in its name:
# type-checked with stricter settings than the SDK's own (which only works if a consumer checks against the built
# declarations, not the source), run under Bun from source and again from the built JavaScript, and the entry a web
# page imports loaded by Node.
check_package() {
  work=$(mktemp -d)
  bun pm pack --destination "$work" >/dev/null
  tarball=$(ls "$work"/*.tgz)
  mkdir "$work/my app"
  cat > "$work/my app/package.json" <<JSON
{ "name": "consumer", "private": true, "type": "module" }
JSON
  cat > "$work/my app/tsconfig.json" <<JSON
{ "compilerOptions": { "target": "ESNext", "module": "Preserve", "moduleResolution": "bundler", "strict": true,
    "exactOptionalPropertyTypes": true, "noImplicitReturns": true, "noEmit": true, "skipLibCheck": true, "types": ["bun"] },
  "include": ["bot.ts"] }
JSON
  cat > "$work/my app/bot.ts" <<'TS'
import { createBot, defineCommands, type BotOptions } from "@disorganizeddotnet/joysticktv-bot-sdk";
import { parseTip } from "@disorganizeddotnet/joysticktv-bot-sdk/joystick";
import { installs } from "@disorganizeddotnet/joysticktv-bot-sdk/schema";
import { testBot } from "@disorganizeddotnet/joysticktv-bot-sdk/testing";

const make = (opts: BotOptions) =>
  createBot(
    {
      info: { name: "Ping", slug: "ping", emoji: "🏓", operatorName: "Consumer", contactEmail: "" },
      scopes: ["chat:read", "chat:write"],
      commands: defineCommands({ ping: { trigger: "!ping", what: "Answers pong", reply: "chat" } }),
      handlers: { ping: (ctx) => ctx.reply("pong") },
      control: { web: true },
    },
    opts,
  );
const t = testBot(make);
t.chat("viewer", "!ping");
const said = t.take();
if (said[0] !== "pong") throw new Error(`expected pong, got ${JSON.stringify(said)}`);
if (parseTip({ type: "tipped", channel_id: "c", data: { who: "kat", how_much: 5 } })?.amount !== 5) throw new Error("parseTip");
if (!installs) throw new Error("schema");
t.install();
const view = await t.control().view();
if (!view.ok || view.data?.bot.slug !== "ping") throw new Error(`control view: ${JSON.stringify(view)}`);
console.log("consumer ok");
TS
  (
    cd "$work/my app"
    bun add "$tarball" >/dev/null 2>&1
    bun add -d typescript@7.0.2 @types/bun@1.4.5 >/dev/null 2>&1
    bunx tsc -p .
    bun run bot.ts 2>/dev/null | tail -1
    cat > built.ts <<'TS'
import { createBot, defineCommands } from "./node_modules/@disorganizeddotnet/joysticktv-bot-sdk/dist/index.js";
const bot = createBot(
  { info: { name: "Built", slug: "built", emoji: "📦", operatorName: "Consumer", contactEmail: "" }, scopes: [], commands: defineCommands({ status: { trigger: "!built", what: "s", reply: "whisper" } }), handlers: { status: () => {} } },
  { config: { dbPath: ":memory:" }, logSink: () => {} },
);
if (!bot.rt.store.pending.all) throw new Error("built package is missing its store");
console.log("built package ok");
TS
    bun run built.ts
    node -e "import('@disorganizeddotnet/joysticktv-bot-sdk/commands').then((m) => { if (typeof m.defineCommands !== 'function') process.exit(1); console.log('node loads the web entry'); })"
    node -e "import('@disorganizeddotnet/joysticktv-bot-sdk/control-client').then((m) => { if (typeof m.createControlClient !== 'function') process.exit(1); console.log('node loads the control client'); })"
    # A bot's site built from the packaged pages (Astro): every page renders, with the operator's links and tip jar.
    mkdir -p site/src/pages
    cat > site/astro.config.mjs <<'JS'
import { defineConfig } from "astro/config";
export default defineConfig({ output: "static", outDir: "./dist", build: { format: "directory" } });
JS
    cat > site/src/site.ts <<'TS'
import { commandDocs, defineCommands } from "@disorganizeddotnet/joysticktv-bot-sdk/commands";
import type { Site, Theme } from "@disorganizeddotnet/joysticktv-bot-sdk/site/theme";
export const info = { name: "Ping", slug: "ping", emoji: "🏓", operatorName: "Consumer", contactEmail: "c@example.com" };
export const theme: Theme = { bg: "#000000", panel: "#111111", fg: "#ffffff", muted: "#999999", accent: "#4cc2ff", accentInk: "#000000", danger: "#e5484d", display: "serif", body: "sans-serif", icon: "target" };
export const site: Site = { nav: [{ label: "Setup guide", href: "https://hub.example/guide/" }], foot: [{ label: "More bots", href: "https://hub.example" }], hero: [{ label: "All bots", href: "https://hub.example" }], tipJar: { handle: "SomeDev" } };
export const docs = { tagline: "Answers pong", description: "A bot.", steps: [{ title: "Ping", text: "Type !ping" }], commands: commandDocs(defineCommands({ ping: { trigger: "!ping", what: "Answers pong", reply: "chat" } })) };
export const legal = { summary: "It answers pong.", gameThings: "Pongs", viewerData: ["Nothing."], publicInfo: "Pongs.", retention: "Nothing is kept." };
TS
    printf '%s\n' '---' 'import BotLanding from "@disorganizeddotnet/joysticktv-bot-sdk/site/BotLanding.astro";' 'import { docs, info, site, theme } from "../site";' '---' '<BotLanding info={info} theme={theme} docs={docs} site={site} />' > site/src/pages/index.astro
    printf '%s\n' '---' 'import ControlPage from "@disorganizeddotnet/joysticktv-bot-sdk/site/ControlPage.astro";' 'import { info, site, theme } from "../site";' '---' '<ControlPage info={info} theme={theme} site={site} controlCommand="!ping control" />' > site/src/pages/control.astro
    printf '%s\n' '---' 'import Installed from "@disorganizeddotnet/joysticktv-bot-sdk/site/Installed.astro";' 'import { info, site, theme } from "../site";' '---' '<Installed info={info} theme={theme} site={site} controlCommand="!ping control" />' > site/src/pages/installed.astro
    for kind in terms privacy; do
      printf '%s\n' '---' 'import Legal from "@disorganizeddotnet/joysticktv-bot-sdk/site/Legal.astro";' 'import { info, legal, site, theme } from "../site";' '---' "<Legal kind=\"$kind\" info={info} theme={theme} site={site} {...legal} />" > "site/src/pages/$kind.astro"
    done
    bun add -d astro@7.4.14 >/dev/null 2>&1
    bunx astro build --root site >/dev/null 2>&1 || { bunx astro build --root site; exit 1; }
    for page in index.html control/index.html installed/index.html terms/index.html privacy/index.html; do
      [ -s "site/dist/$page" ] || { echo "the site's $page wasn't built" >&2; exit 1; }
    done
    grep -q 'Tip @SomeDev' site/dist/index.html && grep -q 'https://hub.example/guide/' site/dist/index.html && grep -q 'More bots' site/dist/terms/index.html || { echo "the operator's links or tip jar are missing from the built site" >&2; exit 1; }
    grep -q 'x-control-secret' site/dist/_astro/*.js || { echo "the control page's script wasn't bundled" >&2; exit 1; }
    echo "site builds from the packaged pages"
    # A production install (what goes into a bot's image) has the SDK and nothing of the site's build tools.
    rm -rf node_modules
    bun install --production >/dev/null 2>&1
    [ -d node_modules/@disorganizeddotnet/joysticktv-bot-sdk ] || { echo "a production install is missing the SDK" >&2; exit 1; }
    if [ -e node_modules/astro ] || [ -e node_modules/vite ]; then echo "a production install brought the site's build tools (astro, vite)" >&2; exit 1; fi
    echo "production install: $(du -sm node_modules | cut -f1) MB, no site build tools"
  )
  rm -rf "$work"
}

# Starts each example the way a reader would and checks it works: the smallest bot answers /health, and the telemetry
# example really delivers a trace and metrics to an OpenTelemetry endpoint (a stand-in here) before it exits.
wait_for() {
  i=0
  while [ "$i" -lt 40 ]; do
    curl -fsS -m 2 "$1" >/dev/null 2>&1 && return 0
    i=$((i + 1))
    sleep 0.25
  done
  return 1
}
check_examples() {
  work=$(mktemp -d)
  PORT=38411 DB_PATH="$work/ping.sqlite" bun run examples/ping-bot/bot.ts >"$work/ping.log" 2>&1 &
  ping=$!
  if ! wait_for http://127.0.0.1:38411/health; then
    kill "$ping" 2>/dev/null || true
    cat "$work/ping.log" >&2
    echo "examples/ping-bot did not start" >&2
    return 1
  fi
  kill "$ping" && wait "$ping" 2>/dev/null || true
  echo "ok    examples/ping-bot"

  bun run scripts/otlp-receiver.ts "$work/received" 38413 &
  receiver=$!
  sleep 0.5
  PORT=38412 DB_PATH="$work/otel.sqlite" OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:38413 OTEL_SERVICE_NAME=points-bot \
    bun run examples/with-otel/bot.ts >"$work/otel.log" 2>&1 &
  bot=$!
  if ! wait_for http://127.0.0.1:38412/health; then
    kill "$bot" "$receiver" 2>/dev/null || true
    cat "$work/otel.log" >&2
    echo "examples/with-otel did not start" >&2
    return 1
  fi
  kill "$bot" && wait "$bot" 2>/dev/null || true
  { kill "$receiver" && wait "$receiver"; } 2>/dev/null || true
  if grep -q '^/v1/traces .*HTTP GET' "$work/received" && grep -q '^/v1/metrics .*http.server.request.duration' "$work/received"; then
    echo "ok    examples/with-otel (trace and metrics delivered on shutdown)"
  else
    echo "examples/with-otel delivered no telemetry:" >&2
    cat "$work/received" "$work/otel.log" >&2 2>/dev/null || true
    return 1
  fi
  rm -rf "$work"
}

[ $# -gt 0 ] || { sed -n '2,13p' "$0" >&2; exit 2; }
[ "$1" = all ] && set -- tests typecheck migrations package examples audit secrets workflows shell sast
for check in "$@"; do
  echo "==== $check"
  case "$check" in
    tests) check_tests ;;
    typecheck) check_typecheck ;;
    migrations) check_migrations ;;
    audit) check_audit ;;
    secrets) check_secrets ;;
    workflows) check_workflows ;;
    shell) check_shell ;;
    sast) check_sast ;;
    package) check_package ;;
    examples) check_examples ;;
    *) echo "unknown check: $check" >&2; exit 2 ;;
  esac
done
