// A stand-in for an OpenTelemetry endpoint, for the examples check: writes one line per request it receives
// ("<path> <span or metric names>") to the file named in its first argument, on the port in its second.
import { appendFileSync } from "node:fs";
const [file, port] = [process.argv[2]!, Number(process.argv[3])];
Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = await req.json().catch(() => ({}) as any);
    const spans = (body.resourceSpans ?? []).flatMap((r: any) => r.scopeSpans.flatMap((s: any) => s.spans.map((x: any) => x.name)));
    const metrics = (body.resourceMetrics ?? []).flatMap((r: any) => r.scopeMetrics.flatMap((s: any) => s.metrics.map((x: any) => x.name)));
    appendFileSync(file, `${new URL(req.url).pathname} ${[...spans, ...metrics].join(",")}\n`);
    return Response.json({});
  },
});
