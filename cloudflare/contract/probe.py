"""Observe the auth and error behaviour of a running API, for every route in a contract.

    python3 cloudflare/contract/probe.py --contract cloudflare/contract/fixtures/gke-api.json \\
        --base http://127.0.0.1:8765 --out cloudflare/contract/fixtures/gke-probe.json

Every request is unauthenticated or carries a made-up token, and path
parameters are synthetic, so no request can read or change real data:

- a route that needs auth gets two requests, one without a token and one with
  an invalid token, both without a body; the auth dependency rejects them before
  the handler runs;
- a public GET route gets one request;
- a public route that writes is only probed with --local (an empty JSON body),
  and only against localhost;
- app-wide probes: an unknown path (404), a wrong method (405), a bad query
  parameter (422), a CORS preflight, and with --local a burst on a rate-limited
  route (429).

What is recorded per probe: status, media type, the auth, CORS, rate-limit and
security headers, the shape of a JSON body (keys and types, never values), and
the error text of an error response (`detail` when it is a string, the first
item's type and location for validation errors). Nothing else from a response
body is kept.
"""

import argparse
import json
import re
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

SYNTHETIC_ID = "00000000-0000-4000-8000-000000000000"
PATH_VALUES = {
    "toolkit_slug": "contract-probe",
    "email": "probe@example.test",
    "path": "contract-probe.txt",
}
INVALID_TOKEN = "Bearer contract-probe-invalid-token"
ORIGIN = "https://webwhen.ai"
KEPT_HEADERS = [
    "www-authenticate",
    "allow",
    "access-control-allow-origin",
    "access-control-allow-credentials",
    "access-control-allow-methods",
    "retry-after",
    "x-ratelimit-limit",
    "strict-transport-security",
    "x-content-type-options",
    "x-frame-options",
    "referrer-policy",
    "content-security-policy",
    "permissions-policy",
]
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}


def fill(path: str) -> str:
    return re.sub(r"\{(\w+)(?::\w+)?\}", lambda m: PATH_VALUES.get(m.group(1), SYNTHETIC_ID), path)


def shape(value):
    if isinstance(value, dict):
        return {k: shape(v) for k, v in sorted(value.items())}
    if isinstance(value, list):
        return [shape(value[0])] if value else []
    if value is None:
        return "null"
    return type(value).__name__


def observe(status: int, headers, body: bytes) -> dict:
    media = (headers.get("content-type") or "").split(";")[0].strip() or None
    seen = {
        "status": status,
        "media": media,
        "headers": {h: headers.get(h) for h in KEPT_HEADERS if headers.get(h) is not None},
    }
    if media == "application/json" and body:
        try:
            data = json.loads(body)
        except ValueError:
            seen["body"] = "invalid json"
            return seen
        seen["body"] = shape(data)
        if status >= 400 and isinstance(data, dict):
            detail = data.get("detail", data.get("error"))
            if isinstance(detail, str):
                seen["error"] = detail
            elif isinstance(detail, list) and detail and isinstance(detail[0], dict):
                seen["error"] = {"type": detail[0].get("type"), "loc": detail[0].get("loc")}
    return seen


def request(
    base: str, method: str, path: str, headers: dict | None = None, body: bytes | None = None
) -> dict:
    req = urllib.request.Request(
        base + path,
        data=body,
        method=method,
        headers={"User-Agent": "webwhen-contract-probe", **(headers or {})},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return observe(r.status, r.headers, r.read())
    except urllib.error.HTTPError as e:
        return observe(e.code, e.headers, e.read())


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def bad_query_param(openapi: dict) -> tuple[str, str] | None:
    """A public GET with an integer query parameter, for a 422 probe."""
    for path, ops in sorted(openapi.get("paths", {}).items()):
        op = ops.get("get")
        if not op or op.get("security") or "{" in path:
            continue
        for p in op.get("parameters", []):
            if p.get("in") == "query" and p.get("schema", {}).get("type") == "integer":
                return path, p["name"]
    return None


def probe(contract: dict, base: str, local: bool) -> dict:
    host = urlsplit(base).hostname
    if local and host not in LOCAL_HOSTS:
        raise SystemExit(f"--local probes write and burst; refusing against {host}")
    urllib.request.install_opener(urllib.request.build_opener(NoRedirect))
    out: dict[str, dict] = {}
    rate_limited = None
    for route in contract["routes"]:
        method, path = route["method"], route["path"]
        url = fill(path)
        key = f"{method} {path}"
        if route.get("kind") == "static":
            out[f"{key} [public]"] = request(base, "GET", "/static/changelog.json")
        elif route["auth"] != "none":
            out[f"{key} [no token]"] = request(base, method, url)
            out[f"{key} [invalid token]"] = request(
                base, method, url, {"Authorization": INVALID_TOKEN}
            )
        elif method == "GET":
            out[f"{key} [public]"] = request(base, method, url)
            if route.get("rate_limit") and rate_limited is None:
                rate_limited = (url, route["rate_limit"][0]["limit"])
        elif local:
            out[f"{key} [public, empty body]"] = request(
                base, method, url, {"Content-Type": "application/json"}, b"{}"
            )
        else:
            out[f"{key} [public write: not probed]"] = {}
        time.sleep(0.05)

    out["app: unknown path"] = request(base, "GET", "/contract-probe/no-such-route")
    out["app: wrong method"] = request(base, "DELETE", "/health")
    out["app: CORS preflight"] = request(
        base,
        "OPTIONS",
        "/api/v1/tasks/",
        {
            "Origin": ORIGIN,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization,content-type",
        },
    )
    bad = bad_query_param(contract.get("openapi", {}))
    if bad:
        out[f"app: bad query parameter ({bad[1]} on GET {bad[0]})"] = request(
            base, "GET", f"{bad[0]}?{bad[1]}=not-a-number"
        )
    if local and rate_limited:
        url, limit = rate_limited
        allowed = int(limit.split()[0])
        for _ in range(allowed + 1):
            last = request(base, "GET", url)
        out[f"app: rate limit ({limit} on GET {url})"] = last
    return dict(sorted(out.items()))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--contract", type=Path, required=True)
    parser.add_argument("--base", required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument(
        "--local",
        action="store_true",
        help="also probe public writes and a rate limit (localhost only)",
    )
    parser.add_argument("--label", help="what was probed, e.g. the commit or deployment")
    args = parser.parse_args()
    contract = json.loads(args.contract.read_text())
    probes = probe(contract, args.base.rstrip("/"), args.local)
    result = {
        "source": {"kind": "probe", "base": args.base, "label": args.label, "local": args.local},
        "probes": probes,
    }
    args.out.write_text(json.dumps(result, indent=1, sort_keys=True) + "\n")
    print(f"{len(probes)} probes -> {args.out}")


if __name__ == "__main__":
    main()
