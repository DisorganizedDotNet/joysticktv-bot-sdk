/**
 * Reloads the page when the bot is updated, so an overlay left open for days (an OBS browser source) never runs old
 * code against a newer server, e.g. a clock reading a field the server no longer sends ("NaN:NaN").
 * Checks the bot's /health build id once a minute; errors and restarts in progress are ignored. `healthPath` is the
 * bot's HEALTH_PATH, for a bot that moved it.
 */
export function reloadOnUpdate(everyMs = 60_000, healthPath = "/health") {
  let first: string | undefined;
  const check = async () => {
    try {
      const res = await fetch(healthPath, { cache: "no-store" });
      if (!res.ok) return;
      const { build } = (await res.json()) as { build?: unknown };
      if (typeof build !== "string") return;
      if (first === undefined) first = build;
      else if (build !== first) location.reload();
    } catch {}
  };
  void check();
  setInterval(check, everyMs);
}
