import { Elysia } from "elysia";
import { resolve, sep } from "node:path";

/**
 * Serves a built static site (written for Astro's output, whose hashed assets live in /_astro/). `/a/b` tries `a/b`, `a/b/index.html` and `a/b.html`.
 * `controlPage` (with web control on) is served with no caching and no referrer: the page it opens carries a channel's
 * secret in its fragment, which its script reads. `notFoundText` is the 404 body when the site has no 404 page.
 */
export function staticSite(dist: string | undefined, controlPage: string | null = null, notFoundText = "Not found") {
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
    return new Response(page ?? notFoundText, { status: 404, headers: page ? {} : { "content-type": "text/plain" } });
  };

  const cache = (path: string) =>
    path.startsWith("/_astro/") ? "public, max-age=31536000, immutable" : "public, max-age=60";

  const serveControl = async ({ set }: { set: { headers: Record<string, string | number> } }) => {
    const file = await find(controlPage!);
    if (!file) return notFound();
    set.headers["cache-control"] = "no-store";
    set.headers["referrer-policy"] = "no-referrer";
    return file;
  };

  const app = new Elysia();
  // Control links are <page>#k=<secret>: the secret rides in the fragment, which browsers never send to a server.
  if (controlPage) app.get(controlPage, serveControl);
  return app
    .get("/*", async ({ params, set }) => {
      let path: string;
      try {
        path = "/" + decodeURIComponent(params["*"] ?? "");
      } catch {
        return notFound(); // malformed %-escape
      }
      const file = await find(path === "/" ? "/index.html" : path);
      if (!file) return notFound();
      // A page the server already marked (no-store, for one that shows a control link) keeps what it was given.
      set.headers["cache-control"] ??= cache(path);
      return file;
    });
}
