// The bot's site sits behind CloudFront and a reverse proxy. The per-visitor rate limit must count each visitor, not
// the proxy, and a request that didn't come through CloudFront must not be able to pick its own address.
import { expect, test } from "bun:test";
import { createBot, type BotOptions } from "../../src";
import { minimalCommands, testBot } from "../../src/testing";
import { afterEach } from "bun:test";
import { CLOUDFRONT_RANGES, fromCloudFront, keepCloudFrontRangesFresh, rangesFrom, refreshCloudFrontRanges, resetCloudFrontRanges, viewerAddress, visitorIp } from "../../src/web/cloudfront";

afterEach(() => resetCloudFrontRanges());

const makeBot = (opts: BotOptions) => createBot({ info: { name: "Edge", slug: "cf", emoji: "☁️", operatorName: "T", contactEmail: "" }, scopes: [], ...minimalCommands, clientIp: visitorIp }, { ...opts, logSink: () => {} });
const EDGE = "130.176.1.10"; // a CloudFront origin-facing address
const hit = (t: ReturnType<typeof testBot>, headers: Record<string, string>) =>
  t.bot.app.handle(new Request("http://localhost/api/control/nope", { headers })).then((r) => r.status);

test("CloudFront's addresses are recognised, others aren't", () => {
  expect(fromCloudFront(EDGE)).toBe(true);
  expect(fromCloudFront("::ffff:64.252.70.1")).toBe(true);
  expect(fromCloudFront("2600:9000:1000::1")).toBe(true);
  expect(fromCloudFront("8.8.8.8")).toBe(false);
  expect(fromCloudFront("not an ip")).toBe(false);
});

test("CloudFront-Viewer-Address gives the address without its port", () => {
  expect(viewerAddress("198.51.100.10:46532")).toBe("198.51.100.10");
  expect(viewerAddress("2001:db8::8a2e:370:7334:46532")).toBe("2001:db8::8a2e:370:7334");
  expect(viewerAddress("[2001:db8::1]:443")).toBe("2001:db8::1");
  expect(viewerAddress("garbage")).toBeNull();
  expect(viewerAddress(undefined)).toBeNull();
});

test("the visitor's address comes from CloudFront-Viewer-Address only when CloudFront sent the request", () => {
  const h = (xff: string, viewer?: string) => new Headers({ "x-forwarded-for": xff, ...(viewer ? { "cloudfront-viewer-address": viewer } : {}) });
  expect(visitorIp(h(EDGE, "1.2.3.4:5555"), undefined)).toBe("1.2.3.4");
  expect(visitorIp(h("9.9.9.9", "1.2.3.4:5555"), undefined)).toBe("9.9.9.9"); // forged from outside CloudFront
  expect(visitorIp(h(EDGE, "garbage"), undefined)).toBe(EDGE);
  expect(visitorIp(new Headers(), "10.0.0.5")).toBe("10.0.0.5");
});

test("the bot's own pages: visitors behind one CloudFront server each get their own rate limit; a forged header gets nothing", async () => {
  const t = testBot(makeBot, { config: { apiRequestsPerMinute: 2 } });
  // Ten overlays open behind the same CloudFront server: none is refused for what the others did.
  for (let visitor = 1; visitor <= 10; visitor++)
    expect(await hit(t, { "x-forwarded-for": EDGE, "cloudfront-viewer-address": `198.51.100.${visitor}:40000` })).toBe(404);
  const forged = (n: number) => hit(t, { "x-forwarded-for": "9.9.9.9", "cloudfront-viewer-address": `5.5.5.${n}:1` });
  expect(await forged(1)).toBe(404);
  expect(await forged(2)).toBe(404);
  expect(await forged(3)).toBe(429);
});

// ---------- the list keeps itself current ----------

/** AWS's published list, with one CloudFront range the shipped list doesn't have (203.0.113.0/24). */
const awsList = (extra: string[] = ["203.0.113.0/24"]) => ({
  createDate: "2027-01-01-00-00-00",
  prefixes: [...CLOUDFRONT_RANGES.filter((r) => !r.includes(":")), ...extra].map((ip_prefix) => ({ ip_prefix, service: "CLOUDFRONT_ORIGIN_FACING" })).concat([{ ip_prefix: "198.18.0.0/15", service: "EC2" }]),
  ipv6_prefixes: CLOUDFRONT_RANGES.filter((r) => r.includes(":")).map((ipv6_prefix) => ({ ipv6_prefix, service: "CLOUDFRONT_ORIGIN_FACING" })),
});
const answering = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

test("a range AWS adds is recognised after a refresh, without a new build; other services' ranges never are", async () => {
  const NEW_EDGE = "203.0.113.7";
  const h = new Headers({ "x-forwarded-for": NEW_EDGE, "cloudfront-viewer-address": "1.2.3.4:5555" });
  expect(fromCloudFront(NEW_EDGE)).toBe(false);
  expect(visitorIp(h, undefined)).toBe(NEW_EDGE); // before: every visitor through it counts as that one address
  expect(await refreshCloudFrontRanges(answering(awsList()))).toBe(CLOUDFRONT_RANGES.length + 1);
  expect(fromCloudFront(NEW_EDGE)).toBe(true);
  expect(visitorIp(h, undefined)).toBe("1.2.3.4"); // after: each visitor is counted as themselves
  expect(fromCloudFront("198.18.0.1")).toBe(false); // an EC2 range in the same file
  expect(fromCloudFront(EDGE)).toBe(true);
});

test("a refresh that fails or answers nonsense keeps the list in use: it never empties it or lets a stranger in", async () => {
  await refreshCloudFrontRanges(answering(awsList()));
  const bad: [string, () => Promise<Response>][] = [
    ["an error status", answering({}, 503)],
    ["not the list", answering({ hello: "world" })],
    ["an empty list", answering({ prefixes: [], ipv6_prefixes: [] })],
    ["too few ranges", answering({ prefixes: [{ ip_prefix: "0.0.0.0/0", service: "CLOUDFRONT_ORIGIN_FACING" }], ipv6_prefixes: [] })],
    ["a range that isn't one", answering(awsList(["not-a-range/99x"]))],
    ["no answer", async () => Promise.reject(new Error("network down"))],
    ["not JSON", async () => new Response("<html>")],
  ];
  for (const [what, f] of bad) {
    expect(refreshCloudFrontRanges(f), what).rejects.toThrow();
    await refreshCloudFrontRanges(f).catch(() => {});
    expect([what, fromCloudFront("203.0.113.7"), fromCloudFront(EDGE), fromCloudFront("8.8.8.8")]).toEqual([what, true, true, false]);
  }
  expect(() => rangesFrom(null)).toThrow();
});

test("the bot refreshes at start and on a timer, retries sooner after a failure, logs counts only, and stops when told", async () => {
  const lines: [string, string, unknown][] = [];
  const log = { info: (e: string, _m: string, f?: unknown) => void lines.push(["info", e, f]), warn: (e: string, _m: string, f?: unknown) => void lines.push(["warn", e, f]) };
  let calls = 0;
  const stop = keepCloudFrontRangesFresh(log, { everyMs: 40, retryMs: 10, fetch: async () => (++calls === 2 ? Promise.reject(new Error("down")) : new Response(JSON.stringify(awsList()))) });
  await Bun.sleep(90);
  stop();
  const after = calls;
  expect(after).toBeGreaterThanOrEqual(3); // at start, the failed one, and its retry
  expect(lines[0]).toEqual(["info", "cloudfront.ranges_refreshed", { ranges: CLOUDFRONT_RANGES.length + 1 }]);
  expect(lines.some(([level, event]) => level === "warn" && event === "cloudfront.ranges_failed")).toBe(true);
  expect(fromCloudFront("203.0.113.7")).toBe(true); // the failure in between changed nothing
  await Bun.sleep(60);
  expect(calls).toBe(after);
});
