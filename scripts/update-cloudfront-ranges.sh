#!/bin/sh
# Refreshes src/web/cloudfront-ranges.json from AWS's published list (the addresses CloudFront uses to reach origins).
# The bot trusts CloudFront-Viewer-Address only from these. Run it now and then (AWS announces changes) and commit.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
curl -fsS https://ip-ranges.amazonaws.com/ip-ranges.json | python3 -c '
import json, sys
d = json.load(sys.stdin)
v4 = sorted({p["ip_prefix"] for p in d["prefixes"] if p["service"] == "CLOUDFRONT_ORIGIN_FACING"})
v6 = sorted({p["ipv6_prefix"] for p in d["ipv6_prefixes"] if p["service"] == "CLOUDFRONT_ORIGIN_FACING"})
assert len(v4) > 10, "suspiciously few ranges"
json.dump({"source": "https://ip-ranges.amazonaws.com/ip-ranges.json (service CLOUDFRONT_ORIGIN_FACING)", "createDate": d["createDate"], "ranges": v4 + v6}, sys.stdout, indent=1)
' > "$ROOT/src/web/cloudfront-ranges.json.new"
mv "$ROOT/src/web/cloudfront-ranges.json.new" "$ROOT/src/web/cloudfront-ranges.json"
echo "updated: $(grep -c '/' "$ROOT/src/web/cloudfront-ranges.json") ranges"
