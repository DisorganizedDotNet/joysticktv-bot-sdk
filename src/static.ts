import { Elysia } from "elysia";
import { resolve, sep } from "node:path";

/**
 * Serves a built static site (written for Astro's output, whose hashed assets live in /_astro/). `/a/b` tries `a/b`, `a/b/index.html` and `a/b.html`.
 * `/control` (and old `/control/<secret>` links) serve the control page; its script reads the secret from the fragment.
 */
export function staticSite(dist: string | undefined) {
  const root = dist ? resolve(dist) : null;

  const find = async (path: string) => {
    if (!root) return null;
    if (path.includes("\0")) return null;
    for (const candidate of [path, `${path}/index.html`, `${path}.html`]) {
      const full = resolve(root, `.${candidate.startsWith("/") ? "" : "/"}${candidate}`);
      if (full !== root && !full.startsWith(root + sep)) return null; // no escaping the site folder
      const file = Bun.file(full);
      if ((await file.exists()) && !full.endsWith(sep)) {
        const stat = await file.stat().catch(() => null);
        if (stat?.isFile()) return file;
      }
    }
    return null;
  };

  const notFound = async () => {
    const page = await find("/404");
    return new Response(page ?? "Not found", { status: 404, headers: page ? {} : { "content-type": "text/plain" } });
  };

  const cache = (path: string) =>
    path.startsWith("/_astro/") ? "public, max-age=31536000, immutable" : "public, max-age=60";

  const controlPage = async ({ set }: { set: { headers: Record<string, string | number> } }) => {
    const file = await find("/control");
    if (!file) return notFound();
    set.headers["cache-control"] = "no-store";
    set.headers["referrer-policy"] = "no-referrer";
    return file;
  };

  return new Elysia()
    // Current links are /control#k=<secret>; /control/<secret> still works for old links (the page moves the
    // secret into the fragment).
    .get("/control", controlPage)
    .get("/control/:secret", controlPage)
    .get("/*", async ({ params, set }) => {
      let path: string;
      try {
        path = "/" + decodeURIComponent(params["*"] ?? "");
      } catch {
        return notFound(); // malformed %-escape
      }
      const file = await find(path === "/" ? "/index.html" : path);
      if (!file) return notFound();
      set.headers["cache-control"] = cache(path);
      return file;
    });
}
