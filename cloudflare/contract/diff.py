"""Compare an API against the baseline contract.

    python3 cloudflare/contract/diff.py \\
        --baseline cloudflare/contract/fixtures/gke-api.json cloudflare/contract/fixtures/gke-probe.json \\
        --candidate worker-api.json worker-probe.json \\
        [--accept cloudflare/contract/accepted.json]

Each side is one or more files from extract.py (routes and OpenAPI) or
probe.py (observed behaviour). What both sides have is compared:

- routes: added or removed (method and path), and per route its auth, rate
  limit, raised status codes and success status;
- OpenAPI: per operation its parameters, request body and response schemas,
  with $refs resolved and titles and descriptions ignored;
- probes: per probe its status, media type, kept headers, body shape and error
  text.

A difference is printed as `<section> <key> <field>: baseline -> candidate`.
--accept takes a JSON object mapping a pattern to the reason it is accepted.
A pattern is matched (fnmatch, `*` and `?` only) against a difference's
`<section> <key> <field>`, so one entry can cover a change that shows up in
routes, OpenAPI and probes. Accepted differences are listed but do not fail.
The exit status is 1 if any difference is not accepted.
"""

import argparse
import fnmatch
import json
import sys
from pathlib import Path

IGNORED_SCHEMA_KEYS = {"title", "description", "examples", "example"}


def load(paths: list[Path]) -> dict:
    merged: dict = {}
    for path in paths:
        data = json.loads(path.read_text())
        for section in ("routes", "openapi", "probes"):
            if section in data:
                merged[section] = data[section]
    return merged


def resolve(schema, components: dict, seen: frozenset = frozenset()):
    if isinstance(schema, dict):
        ref = schema.get("$ref")
        if ref:
            name = ref.rsplit("/", 1)[-1]
            if name in seen:
                return {"$ref": name}
            return resolve(components.get(name, {}), components, seen | {name})
        return {
            k: resolve(v, components, seen)
            for k, v in schema.items()
            if k not in IGNORED_SCHEMA_KEYS
        }
    if isinstance(schema, list):
        return [resolve(v, components, seen) for v in schema]
    return schema


def operations(openapi: dict) -> dict:
    components = openapi.get("components", {}).get("schemas", {})
    out = {}
    for path, ops in openapi.get("paths", {}).items():
        for method, op in ops.items():
            if method.startswith("x-") or not isinstance(op, dict):
                continue
            params = {
                f"{p['in']}:{p['name']}": {
                    "required": p.get("required", False),
                    "schema": p.get("schema"),
                }
                for p in op.get("parameters", [])
            }
            body = op.get("requestBody", {})
            responses = {code: r.get("content", {}) for code, r in op.get("responses", {}).items()}
            out[f"{method.upper()} {path}"] = resolve(
                {
                    "parameters": params,
                    "requestBody": {
                        "required": body.get("required", False),
                        "content": body.get("content", {}),
                    },
                    "responses": responses,
                },
                components,
            )
    return out


def walk(a, b, field: str = ""):
    """Yield (field, a, b) for every leaf where a and b differ."""
    if isinstance(a, dict) and isinstance(b, dict):
        for k in sorted(set(a) | set(b)):
            sub = f"{field}.{k}" if field else str(k)
            if k not in a:
                yield sub, "<absent>", b[k]
            elif k not in b:
                yield sub, a[k], "<absent>"
            else:
                yield from walk(a[k], b[k], sub)
    elif a != b:
        yield field or "value", a, b


def keyed_routes(routes: list[dict]) -> dict:
    return {
        f"{r['method']} {r['path']}": {
            k: v for k, v in r.items() if k not in ("method", "path", "operation_id", "in_schema")
        }
        for r in routes
    }


def compare(baseline: dict, candidate: dict) -> tuple[list[tuple[str, object, object]], list[str]]:
    diffs: list[tuple[str, object, object]] = []
    skipped = []
    sections = {
        "routes": keyed_routes,
        "openapi": operations,
        "probes": lambda probes: probes,
    }
    for section, keyed in sections.items():
        if section not in baseline or section not in candidate:
            skipped.append(section)
            continue
        a, b = keyed(baseline[section]), keyed(candidate[section])
        for key in sorted(set(a) | set(b)):
            if key not in b:
                diffs.append((f"{section} {key}", "present", "<missing>"))
            elif key not in a:
                diffs.append((f"{section} {key}", "<missing>", "present"))
            else:
                diffs.extend(
                    (f"{section} {key} {field}", x, y) for field, x, y in walk(a[key], b[key])
                )
    return diffs, skipped


def accepts(pattern: str, where: str) -> bool:
    # Square brackets are literal: probe keys contain them ("[no token]").
    return fnmatch.fnmatchcase(where, pattern.replace("[", "[[]"))


def short(value) -> str:
    text = json.dumps(value, sort_keys=True) if not isinstance(value, str) else value
    return text if len(text) <= 120 else text[:117] + "..."


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", type=Path, nargs="+", required=True)
    parser.add_argument("--candidate", type=Path, nargs="+", required=True)
    parser.add_argument("--accept", type=Path)
    args = parser.parse_args()
    accepted = json.loads(args.accept.read_text()) if args.accept else {}
    diffs, skipped = compare(load(args.baseline), load(args.candidate))
    failing = 0
    for where, a, b in diffs:
        reason = next((r for pattern, r in accepted.items() if accepts(pattern, where)), None)
        if reason is None:
            failing += 1
        mark = f"  [accepted: {reason}]" if reason is not None else ""
        print(f"{where}: {short(a)} -> {short(b)}{mark}")
    if skipped:
        print(f"not compared (missing on one side): {', '.join(skipped)}")
    print(f"{len(diffs)} differences, {failing} not accepted")
    return 1 if failing else 0


if __name__ == "__main__":
    sys.exit(main())
