"""Extract the API contract of the FastAPI app, from code.

Run inside the backend environment:

    cd backend && uv run python ../cloudflare/contract/extract.py --out ../cloudflare/contract/fixtures/gke-api.json

The contract holds the OpenAPI document (generated even where the app does not
serve it) and, for every route:

- auth: the strongest auth dependency in its tree (admin, developer, user) or none;
- rate_limit: the slowapi limits on the handler and what they are keyed on;
- raises: the status codes of HTTPExceptions raised in the handler, or in a
  function of the same module that the handler calls by name (one level deep;
  errors raised further down, in services and providers, are not listed);
- response: the response class and the success status code.

App-wide error shapes (401, 404, 405, 422, 429) come from probe.py, which
observes them on a running server.
"""

import argparse
import ast
import inspect
import json
import subprocess
import sys
import textwrap
from pathlib import Path

from fastapi import status as http_status
from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute
from starlette.routing import Mount

from webwhen.access.auth import get_current_user, require_admin, require_developer
from webwhen.api.main import app
from webwhen.api.rate_limiter import limiter

AUTH_DEPENDENCIES = {
    require_admin: "admin",
    require_developer: "developer",
    get_current_user: "user",
}
AUTH_RANK = ["none", "user", "developer", "admin"]


def auth_of(dependant: Dependant) -> str:
    found = "none"
    stack = [dependant]
    while stack:
        d = stack.pop()
        kind = AUTH_DEPENDENCIES.get(d.call)
        if kind and AUTH_RANK.index(kind) > AUTH_RANK.index(found):
            found = kind
        stack.extend(d.dependencies)
    return found


def status_code_of(node: ast.expr) -> int | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, int):
        return node.value
    if isinstance(node, ast.Attribute):
        value = getattr(http_status, node.attr, None)
        return value if isinstance(value, int) else None
    return None


def raised_codes(func, seen: set | None = None, depth: int = 0) -> set[int]:
    seen = seen if seen is not None else set()
    func = inspect.unwrap(func)
    if func in seen:
        return set()
    seen.add(func)
    try:
        tree = ast.parse(textwrap.dedent(inspect.getsource(func)))
    except (OSError, TypeError):
        return set()
    module = sys.modules.get(func.__module__)
    codes: set[int] = set()
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        name = node.func.id if isinstance(node.func, ast.Name) else None
        if name == "HTTPException":
            args = [kw.value for kw in node.keywords if kw.arg == "status_code"] + node.args[:1]
            code = status_code_of(args[0]) if args else None
            if code is not None:
                codes.add(code)
        elif name and depth == 0 and module is not None:
            helper = getattr(module, name, None)
            if inspect.isfunction(helper) and helper.__module__ == func.__module__:
                codes |= raised_codes(helper, seen, depth + 1)
    return codes


def rate_limits(endpoint) -> list[dict]:
    func = inspect.unwrap(endpoint)
    limits = limiter._route_limits.get(f"{func.__module__}.{func.__name__}", [])
    return [{"limit": str(item.limit), "key": item.key_func.__name__} for item in limits]


def api_routes(routes) -> list:
    # FastAPI 0.16x includes routers lazily; their routes, with prefixes and
    # nested routers resolved, come from effective_route_contexts().
    out = []
    for route in routes:
        if isinstance(route, APIRoute):
            out.append(route)
        elif hasattr(route, "effective_route_contexts"):
            out.extend(route.effective_route_contexts())
    return out


def response_class(route) -> str:
    cls = getattr(route.response_class, "value", route.response_class)
    return cls.__name__ if isinstance(cls, type) else "JSONResponse"


def routes() -> list[dict]:
    out = [
        {"method": "GET", "path": route.path + "/{path}", "kind": "static"}
        for route in app.routes
        if isinstance(route, Mount)
    ]
    for route in api_routes(app.routes):
        for method in sorted(route.methods - {"HEAD"}):
            out.append(
                {
                    "method": method,
                    "path": route.path,
                    "kind": "api",
                    "operation_id": route.unique_id,
                    "auth": auth_of(route.dependant),
                    "rate_limit": rate_limits(route.endpoint),
                    "raises": sorted(raised_codes(route.endpoint)),
                    "response": {
                        "class": response_class(route),
                        "status": route.status_code or 200,
                    },
                    "in_schema": route.include_in_schema,
                }
            )
    return sorted(out, key=lambda r: (r["path"], r["method"]))


def commit() -> str:
    return subprocess.run(
        ["git", "rev-parse", "HEAD"], capture_output=True, text=True, check=True
    ).stdout.strip()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    contract = {
        "source": {"kind": "code", "app": "webwhen.api.main:app", "commit": commit()},
        "routes": routes(),
        "openapi": app.openapi(),
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(contract, indent=1, sort_keys=True) + "\n")
    print(
        f"{len(contract['routes'])} routes, {len(contract['openapi']['paths'])} OpenAPI paths -> {args.out}"
    )


if __name__ == "__main__":
    main()
