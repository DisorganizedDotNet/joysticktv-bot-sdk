// A client for a bot's web control API, for a page in the browser or any program (a Discord bot, a script). No server
// imports, so it bundles into a page. Holds one channel's secret and sends it in a header on every request.
import type { ActionDef, ControlResult, ControlView } from "../runtime/control";
import type { ArgsOf } from "../runtime/commands";

export type ControlClientOptions = {
  /** The bot's address, e.g. "https://mybot.example" (a page on the bot's own site can leave it out). */
  baseUrl?: string;
  /** The channel's secret: the `k` in its control link's fragment. */
  secret: string;
  /** Default "/api/control" (the bot's `control.web.path`). */
  path?: string;
  /** Default "x-control-secret" (the bot's `control.web.header`). */
  header?: string;
  fetch?: typeof fetch;
  /**
   * What the client itself says when the bot's answer can't be read (a proxy's error page, a network failure):
   * `slowDown` for a 429, `failed` for anything else.
   */
  messages?: { slowDown?: string; failed?: string };
};

type ActionsOf<A> = { [K in keyof A]: A[K] extends ActionDef<any, infer Args, infer D> ? { args: ArgsOf<{ args: Args }>; data: D } : never };

/**
 * `view()` gets the channel's settings, state and available actions; `run(id, args)` runs one. Typed by the bot's
 * actions when given: `createControlClient<typeof actions>({ secret })`.
 */
export function createControlClient<A extends Record<string, ActionDef<any, any, any>> = Record<string, ActionDef<any, any, any>>>(o: ControlClientOptions) {
  const base = (o.baseUrl ?? "").replace(/\/+$/, "") + (o.path ?? "/api/control");
  const f = o.fetch ?? fetch;
  const headers = { [o.header ?? "x-control-secret"]: o.secret, "content-type": "application/json" };
  const answer = async <D>(res: Response): Promise<ControlResult<D>> => {
    try {
      return (await res.json()) as ControlResult<D>;
    } catch {
      return { ok: false, message: res.status === 429 ? (o.messages?.slowDown ?? "Slow down a moment.") : (o.messages?.failed ?? "That didn't work."), code: "failed" };
    }
  };
  return {
    view: async (): Promise<ControlResult<ControlView>> => answer<ControlView>(await f(base, { headers })),
    run: async <K extends keyof A & string>(id: K | (string & {}), args?: K extends keyof ActionsOf<A> ? ActionsOf<A>[K]["args"] | Record<string, unknown> : Record<string, unknown>) =>
      answer<K extends keyof ActionsOf<A> ? ActionsOf<A>[K]["data"] : unknown>(
        await f(`${base}/actions/${encodeURIComponent(id)}`, { method: "POST", headers, body: JSON.stringify({ args: args ?? {} }) }),
      ),
  };
}

export type ControlClient = ReturnType<typeof createControlClient>;
export type { ControlResult, ControlView };
