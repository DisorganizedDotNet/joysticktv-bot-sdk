import { BlockList, isIP } from "node:net";
import published from "./cloudfront-ranges.json";

// A `clientIp` for a bot whose site sits behind Amazon CloudFront and a reverse proxy (optional: import it from
// `@disorganizeddotnet/joysticktv-bot-sdk/cloudfront`). Every request then reaches the bot from the proxy, and the
// per-visitor rate limit would count all visitors as one. `visitorIp` gives the real visitor:
//
//   const bot = createBot({ ..., clientIp: visitorIp });
//   bot.start();
//   keepCloudFrontRangesFresh(bot.rt.log);   // AWS adds address ranges without notice
//
// It relies on the reverse proxy in front of the bot: the proxy must set X-Forwarded-For itself (appending the address
// that connected to it) and should only let CloudFront through. Without such a proxy, don't use it: a visitor
// connecting directly could send both headers and pick their own address.

/**
 * The addresses CloudFront uses to reach origins (AWS's CLOUDFRONT_ORIGIN_FACING list) as this build shipped with them:
 * what the bot starts from, and falls back to when AWS's current list can't be fetched. The visitor's address is read
 * from CloudFront-Viewer-Address only when a request really came from one of CloudFront's addresses.
 */
export const CLOUDFRONT_RANGES: readonly string[] = published.ranges;
/** Where AWS publishes its current addresses. */
export const RANGES_URL = "https://ip-ranges.amazonaws.com/ip-ranges.json";
/** Fewer ranges than this is not a real answer (the list has dozens): the list in use is kept. */
const FEWEST_RANGES = 10;

function blockList(ranges: readonly string[]): BlockList {
  const list = new BlockList();
  for (const range of ranges) {
    const [addr, bits] = range.split("/") as [string, string];
    const family = isIP(addr);
    if (!family || !/^\d{1,3}$/.test(bits ?? "")) throw new Error("not an address range");
    list.addSubnet(addr, Number(bits), family === 6 ? "ipv6" : "ipv4");
  }
  return list;
}

let edges = blockList(CLOUDFRONT_RANGES);
let inUse = CLOUDFRONT_RANGES.length;

/** CloudFront's origin-facing ranges out of AWS's published list. Throws on anything that isn't that list. */
export function rangesFrom(doc: unknown): string[] {
  const d = doc as { prefixes?: { ip_prefix?: unknown; service?: unknown }[]; ipv6_prefixes?: { ipv6_prefix?: unknown; service?: unknown }[] } | null;
  if (!d || !Array.isArray(d.prefixes) || !Array.isArray(d.ipv6_prefixes)) throw new Error("not AWS's address list");
  const pick = (v: unknown) => (typeof v === "string" ? [v] : []);
  const ranges = [
    ...d.prefixes.filter((p) => p?.service === "CLOUDFRONT_ORIGIN_FACING").flatMap((p) => pick(p.ip_prefix)),
    ...d.ipv6_prefixes.filter((p) => p?.service === "CLOUDFRONT_ORIGIN_FACING").flatMap((p) => pick(p.ipv6_prefix)),
  ];
  const unique = [...new Set(ranges)].sort();
  if (unique.length < FEWEST_RANGES) throw new Error(`only ${unique.length} CloudFront ranges in AWS's list`);
  return unique;
}

/**
 * Replaces the list in use with AWS's current one. Returns how many ranges are in use now. If the list can't be
 * fetched or doesn't look right, it throws and the list in use stays as it was: a bad answer never empties it.
 */
export async function refreshCloudFrontRanges(fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch): Promise<number> {
  const res = await fetchImpl(RANGES_URL, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`AWS's address list answered ${res.status}`);
  const ranges = rangesFrom(await res.json());
  edges = blockList(ranges); // built whole before it replaces the old one: a bad range throws and changes nothing
  inUse = ranges.length;
  return inUse;
}

type RangeLog = { info(event: string, msg: string, fields?: Record<string, number | string>): void; warn(event: string, msg: string, fields?: Record<string, number | string>, err?: unknown): void };

/**
 * Fetches AWS's current list now and once a day, so a range AWS adds is recognised without a deploy (visitors arriving
 * through one the bot didn't know would all count as one visitor for the rate limit). A failed fetch is logged and
 * tried again an hour later; the bot carries on with the list it has. Returns a function that stops it.
 */
export function keepCloudFrontRangesFresh(log: RangeLog, o: { everyMs?: number; retryMs?: number; fetch?: (url: string, init?: RequestInit) => Promise<Response> } = {}): () => void {
  const { everyMs = 24 * 3_600_000, retryMs = 3_600_000 } = o;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const again = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(run, ms);
    (timer as { unref?: () => void }).unref?.();
  };
  const run = () =>
    void refreshCloudFrontRanges(o.fetch).then(
      (count) => (log.info("cloudfront.ranges_refreshed", "CloudFront's address list refreshed", { ranges: count }), again(everyMs)),
      (e) => (log.warn("cloudfront.ranges_failed", "couldn't refresh CloudFront's address list: keeping the one in use", { ranges: inUse }, e), again(retryMs)),
    );
  run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** For tests: back to the list this build shipped with. */
export function resetCloudFrontRanges() {
  edges = blockList(CLOUDFRONT_RANGES);
  inUse = CLOUDFRONT_RANGES.length;
}

/** Whether an address is one of CloudFront's (an IPv4 address written as IPv6, ::ffff:a.b.c.d, counts too). */
export function fromCloudFront(ip: string): boolean {
  const addr = ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  const v = isIP(addr);
  return v !== 0 && edges.check(addr, v === 6 ? "ipv6" : "ipv4");
}

/** The address in a CloudFront-Viewer-Address value ("198.51.100.10:46532", or an IPv6 address with its port). */
export function viewerAddress(value: string | null | undefined): string | null {
  const v = value?.trim();
  if (!v) return null;
  const bracketed = v.match(/^\[([^\]]+)\]/)?.[1];
  if (bracketed) return isIP(bracketed) ? bracketed : null;
  const withoutPort = v.slice(0, v.lastIndexOf(":"));
  if (isIP(withoutPort)) return withoutPort;
  return isIP(v) ? v : null;
}

/**
 * The visitor's address. The reverse proxy puts the address that connected to it last in X-Forwarded-For; when that's CloudFront,
 * the visitor is in CloudFront-Viewer-Address (which CloudFront sets itself). From anywhere else that header is ignored,
 * so a direct request can't pick its own address to dodge the per-address rate limit.
 */
export function visitorIp(headers: Headers, socketAddress: string | undefined): string {
  const peer = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || socketAddress || "";
  if (fromCloudFront(peer)) {
    const viewer = viewerAddress(headers.get("cloudfront-viewer-address"));
    if (viewer) return viewer;
  }
  return peer || "?";
}
