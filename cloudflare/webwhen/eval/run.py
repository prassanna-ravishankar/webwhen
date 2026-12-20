# /// script
# requires-python = ">=3.11"
# dependencies = ["onepassword-sdk>=0.3", "pyyaml>=6"]
# ///
"""Run the watch judge's real-model evals through the webwhen-dev AI Gateway.

    uv run eval/run.py probe            # one priced request; required before any eval
    uv run eval/run.py run <suite.eval.ts> [--model gemini-3.5-flash-lite]
    uv run eval/run.py pyref [--plan]   # the Python agent on the parity cases, same gateway and cap
    uv run eval/run.py status           # this week's spend, no requests

Run from cloudflare/webwhen. Keys are read with the 1Password SDK
(OP_SERVICE_ACCOUNT_TOKEN from its export line in ~/.zshrc, into this process
only). Model keys go to the vitest child through its environment; search keys
stay in this process, in the search proxy. No value is printed or written.

Spend is capped twice:
- the harness: before every model request, the ledger books a worst-case
  reserve (its body's size at a token per two bytes, plus the most output the
  model can return; never under RESERVE_USD), or refuses once this UTC week (Monday 00:00) would pass
  WEEKLY_CAP_USD; the reserve is replaced by the request's cost once its usage
  is known. The week starts from the larger of the ledger file and the
  gateway's own logs, and only one run.py runs at a time;
- the gateway: its $5/week spend limit (Terraform, clusterkit).

Paid search (Perplexity, Parallel, Twitter) goes through SearchProxy: each
distinct request is sent once, booked first at a flat SEARCH_PRICE_USD against
its own SEARCH_CAP_USD a week, and replayed from ~/.cache/webwhen-eval after
that, so the judge and the Python agent see the same answer to the same query.
"""

import argparse
import asyncio
import datetime as dt
import fcntl
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import yaml
from onepassword.client import Client

HERE = Path(__file__).resolve().parent
WORKER = HERE.parent
REPO = WORKER.parents[1]
STATE = Path.home() / ".cache" / "webwhen-eval"
LEDGER = STATE / "ledger.json"
PROBE = STATE / "probe.json"

ACCOUNT_ID = "44de3741e899093fa63d8486dd17bf6d"
GATEWAY_ID = "webwhen-dev"
WEEKLY_CAP_USD = 4.0
# Must match eval/entry.ts PRICE_PER_M: used only when a log has no cost.
PRICE_PER_M = {"input": 0.5, "output": 3.0}
DEFAULT_MODEL = "gemini-3.5-flash-lite"

# Where the keys live: a local file, not in the repo.
# {"vault": "<1Password vault>", "items": {"<name below>": "<item title>", ...}}
KEYS_CONFIG = Path.home() / ".config" / "webwhen-eval" / "keys.json"
KEY_NAMES = (
    "GATEWAY_TOKEN",
    "GEMINI_PRIMARY",
    "GEMINI_FALLBACK",
    "PERPLEXITY_KEY",
    "PARALLEL_KEY",
)


def week_start(now: dt.datetime | None = None) -> dt.datetime:
    now = now or dt.datetime.now(dt.UTC)
    monday = now.date() - dt.timedelta(days=now.weekday())
    return dt.datetime.combine(monday, dt.time(), tzinfo=dt.UTC)


def week_key() -> str:
    return week_start().date().isoformat()


# Every read-modify-write of the ledger file holds this lock, and writes are
# atomic (a whole new file renamed over the old), so the Gemini line and the
# search line, written from different threads, never lose each other's update
# and a reader never sees a half-written file.
LEDGER_LOCK = threading.RLock()


def _read_ledger() -> dict:
    return json.loads(LEDGER.read_text()) if LEDGER.exists() else {}


def _write_ledger_file(data: dict) -> None:
    STATE.mkdir(parents=True, exist_ok=True)
    tmp = LEDGER.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2))
    os.replace(tmp, LEDGER)


def ledger_spent() -> float:
    with LEDGER_LOCK:
        return float(_read_ledger().get(week_key(), {}).get("spent", 0.0))


def write_ledger(spent: float, requests: int) -> None:
    with LEDGER_LOCK:
        data = _read_ledger()
        data.setdefault(week_key(), {}).update(spent=spent, requests=requests)
        _write_ledger_file(data)


def search_ledger() -> dict:
    """This week's search line: spent (booked at SEARCH_PRICE_USD a live call), live calls, cache hits."""
    with LEDGER_LOCK:
        week = _read_ledger().get(week_key(), {})
    return {"spent": 0.0, "live": 0, "hits": 0, **week.get("search", {})}


def write_search_ledger(line: dict) -> None:
    with LEDGER_LOCK:
        data = _read_ledger()
        data.setdefault(week_key(), {"spent": 0.0, "requests": 0})["search"] = line
        _write_ledger_file(data)


def service_account_token() -> str:
    prefix = "export OP_SERVICE_ACCOUNT_TOKEN="
    for line in (Path.home() / ".zshrc").read_text().splitlines():
        if line.strip().startswith(prefix):
            (token,) = shlex.split(line.strip()[len(prefix) :])
            if token:
                return token
    sys.exit("OP_SERVICE_ACCOUNT_TOKEN is not exported in ~/.zshrc")


async def read_keys() -> dict[str, str]:
    """One vault list, then one get per item. Titles with parentheses cannot be op:// references."""
    op = await Client.authenticate(
        auth=service_account_token(),
        integration_name="webwhen-eval",
        integration_version="v1",
    )
    cfg = json.loads(KEYS_CONFIG.read_text())
    # Both eval clients still send the same request to the local search proxy.
    twitter_key = "BLIPBIRD_KEY" if "BLIPBIRD_KEY" in cfg["items"] else "TWITTER_KEY"
    items = {name: cfg["items"][name] for name in (*KEY_NAMES, twitter_key)}
    (vault,) = [v for v in await op.vaults.list() if v.title == cfg["vault"]]
    ids = {i.title: i.id for i in await op.items.list(vault.id)}
    missing = [t for t in items.values() if t not in ids]
    if missing:
        sys.exit(f"missing in the vault: {', '.join(missing)}")
    keys = {}
    for name, title in items.items():
        item = await op.items.get(vault.id, ids[title])
        keys[name] = next(
            f.value for f in item.fields if f.id in ("password", "credential")
        )
    return keys


def api(token: str, path: str, params: dict | None = None) -> dict:
    url = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai-gateway/gateways/{GATEWAY_ID}{path}"
    if params:
        url += "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return json.load(res)
    except urllib.error.HTTPError as e:
        errors = json.loads(e.read() or b"{}").get("errors")
        sys.exit(f"gateway API {path}: HTTP {e.code} {errors}")


def log_cost(log: dict) -> float:
    if isinstance(log.get("cost"), (int, float)):
        return float(log["cost"])
    return (
        (log.get("tokens_in") or 0) * PRICE_PER_M["input"]
        + (log.get("tokens_out") or 0) * PRICE_PER_M["output"]
    ) / 1_000_000


def gateway_week_spend(token: str) -> float:
    """Sum this week's cost from the gateway's logs. Any failure stops the run."""
    total, page = 0.0, 1
    while True:
        body = api(
            token,
            "/logs",
            {
                "start_date": week_start().strftime("%Y-%m-%dT%H:%M:%SZ"),
                "per_page": 50,
                "page": page,
            },
        )
        logs = body.get("result") or []
        total += sum(log_cost(log) for log in logs)
        info = body.get("result_info") or {}
        if not logs or page * 50 >= (info.get("total_count") or 0):
            return total
        page += 1


def spawn(
    keys: dict[str, str],
    suite: str,
    env_extra: dict[str, str],
    out_root: Path = STATE / "runs",
) -> tuple[int, list[dict]]:
    run_id = env_extra["EVAL_RUN_ID"]
    out_dir = out_root / run_id
    out_dir.mkdir(parents=True, exist_ok=True)
    env = {
        "PATH": os.environ["PATH"],
        "HOME": os.environ["HOME"],
        "ACCOUNT_ID": ACCOUNT_ID,
        "EVAL_SUITE": suite,
        **{k: v for k, v in keys.items() if k not in SEARCH_KEYS},
        **env_extra,
    }
    proc = subprocess.Popen(
        ["npx", "vitest", "run", "-c", "eval/vitest.config.ts"],
        cwd=WORKER,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    results, probes = out_dir / "results.jsonl", []
    # The worker's ledger counts this process's requests; the week's count adds them.
    week_requests = ledger_requests()
    assert proc.stdout is not None
    with results.open("a") as out:
        for line in proc.stdout:
            if "EVAL_SPEND " in line:
                spend = json.loads(line.split("EVAL_SPEND ", 1)[1])
                write_ledger(spend["spent"], week_requests + spend["requests"])
            elif "EVAL_RESULT " in line:
                out.write(line.split("EVAL_RESULT ", 1)[1].strip() + "\n")
                out.flush()
            elif "EVAL_TRACE " in line:
                with (out_dir / "trace.jsonl").open("a") as trace:
                    trace.write(line.split("EVAL_TRACE ", 1)[1].strip() + "\n")
            elif "EVAL_PROBE " in line:
                probes.append(json.loads(line.split("EVAL_PROBE ", 1)[1]))
            elif "Sourcemap" not in line:
                sys.stdout.write(line)
    code = proc.wait()
    print(f"results: {results}")
    return code, probes


def start_spend(keys: dict[str, str]) -> float:
    gateway = gateway_week_spend(keys["GATEWAY_TOKEN"])
    local = ledger_spent()
    spent = max(gateway, local)
    print(
        f"week {week_key()}: gateway logs ${gateway:.4f}, ledger ${local:.4f}; counting ${spent:.4f} of ${WEEKLY_CAP_USD}"
    )
    if spent >= WEEKLY_CAP_USD:
        sys.exit("weekly eval cap reached: no run")
    return spent


GEMINI_PATH = re.compile(
    r"^/v1beta/models/[\w.\-]+:(generateContent|streamGenerateContent)(\?alt=sse)?$"
)
# Placeholder keys the Python agent is given; the proxy swaps in the real ones.
PY_KEYS = {"pyref-primary": "GEMINI_PRIMARY", "pyref-fallback": "GEMINI_FALLBACK"}
RESERVE_USD = (
    0.1  # as eval/entry.ts: the least booked before a request, replaced by its cost
)
# The Python agent runs as production does, with no output cap, so its worst
# case is Gemini's own output ceiling.
PY_MAX_OUTPUT_TOKENS = 65_536


def reserve_for(request_bytes: int) -> float:
    worst = (
        -(-request_bytes // 2) * PRICE_PER_M["input"]
        + PY_MAX_OUTPUT_TOKENS * PRICE_PER_M["output"]
    ) / 1_000_000
    return max(RESERVE_USD, worst)


# Paid search, outside the gateway: its own weekly cap, a flat price per live
# call (above each provider's list price), and a record-and-replay cache so a
# query the judge and the Python agent both send is paid once and seen identically.
SEARCH_CAP_USD = 2.0
SEARCH_PRICE_USD = 0.01
SEARCH_CACHE = STATE / "search-cache"
# Real watch inputs (run.py --inputs), their results and their search cache all
# live here, outside every repo, and are deleted together after the report.
PRIVATE_DIR = STATE / "real-inputs"
SEARCH = {
    # name: (origin, allowed paths, key name, auth header, auth value prefix)
    "perplexity": (
        "https://api.perplexity.ai",
        {"/search"},
        "PERPLEXITY_KEY",
        "authorization",
        "Bearer ",
    ),
    "parallel": (
        "https://api.parallel.ai",
        {"/v1beta/search"},
        "PARALLEL_KEY",
        "x-api-key",
        "",
    ),
    "twitter": (
        "https://api.twitterapi.io",
        {"/twitter/tweet/advanced_search"},
        "TWITTER_KEY",
        "x-api-key",
        "",
    ),
}
# Request headers passed on to the provider; credentials are never taken from the caller.
SEARCH_HEADERS = ("content-type", "parallel-beta", "accept")
SEARCH_KEYS = {target[2] for target in SEARCH.values()} | {"BLIPBIRD_KEY"}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the keys to another host: answer it as an error instead."""

    def redirect_request(self, *args, **kwargs):
        return None


GATEWAY_OPENER = urllib.request.build_opener(NoRedirect)
# Cloudflare refuses urllib's default User-Agent on the gateway (error 1010).
GATEWAY_OPENER.addheaders = [("user-agent", "webwhen-eval/1")]


def usage_of(body: bytes) -> tuple[int, int]:
    """Input and output tokens (thoughts count as output) from a JSON or SSE Gemini response."""
    text = body.decode("utf-8", "replace").strip()
    chunks = [
        line[5:].strip() for line in text.splitlines() if line.startswith("data:")
    ] or [text]
    for chunk in reversed(chunks):
        try:
            meta = json.loads(chunk).get("usageMetadata") or {}
        except (ValueError, AttributeError):
            continue
        if meta:
            out = (meta.get("candidatesTokenCount") or 0) + (
                meta.get("thoughtsTokenCount") or 0
            )
            return meta.get("promptTokenCount") or 0, out
    raise ValueError("no usageMetadata in the response")


class GuardedProxy:
    """Gemini for the Python agent: one request at a time, each cleared against the
    week's ledger first and booked after, sent only to the webwhen-dev gateway."""

    def __init__(
        self,
        keys: dict[str, str],
        spent: float,
        run_id: str,
        model: str,
        private: bool = False,
    ):
        self.keys, self.spent, self.requests = keys, spent, 0
        self.private = private
        self.lock = threading.Lock()
        self.base = f"https://gateway.ai.cloudflare.com/v1/{ACCOUNT_ID}/{GATEWAY_ID}/google-ai-studio"
        self.meta = json.dumps(
            {"env": "dev", "lane": "phase2", "run": run_id, "arm": "py", "model": model}
        )
        proxy = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                proxy.handle(self)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server.server_address[1]}"

    def refuse(self, h: BaseHTTPRequestHandler, why: str) -> None:
        body = json.dumps(
            {"error": {"code": 400, "status": "INVALID_ARGUMENT", "message": why}}
        ).encode()
        h.send_response(400)
        h.send_header("content-type", "application/json")
        h.send_header("content-length", str(len(body)))
        h.end_headers()
        h.wfile.write(body)

    def handle(self, h: BaseHTTPRequestHandler) -> None:
        payload = h.rfile.read(int(h.headers.get("content-length") or 0))
        if not GEMINI_PATH.match(h.path):
            return self.refuse(h, f"pyref proxy: path not allowed: {h.path[:80]}")
        key_name = PY_KEYS.get(h.headers.get("x-goog-api-key", ""))
        if not key_name or not self.keys.get(key_name):
            return self.refuse(h, "pyref proxy: unknown key")
        with self.lock:
            held = reserve_for(len(payload))
            if self.spent + held > WEEKLY_CAP_USD:
                return self.refuse(
                    h, f"weekly eval cap: ${self.spent:.4f} spent of ${WEEKLY_CAP_USD}"
                )
            # Booked before sending: a request that fails or never reports its
            # usage keeps the reserve.
            self.spent += held
            self.requests += 1
            write_ledger(self.spent, ledger_requests() + 1)
            req = urllib.request.Request(
                self.base + h.path,
                data=payload,
                method="POST",
                headers={
                    "content-type": "application/json",
                    "x-goog-api-key": self.keys[key_name],
                    "cf-aig-authorization": f"Bearer {self.keys['GATEWAY_TOKEN']}",
                    "cf-aig-metadata": self.meta,
                    # Real inputs: the gateway logs metadata only, never bodies.
                    **({"cf-aig-collect-log-payload": "false"} if self.private else {}),
                },
            )
            try:
                with GATEWAY_OPENER.open(req, timeout=300) as res:
                    status, ctype, body = (
                        res.status,
                        res.headers.get("content-type", ""),
                        res.read(),
                    )
            except urllib.error.HTTPError as e:
                status, ctype, body = (
                    e.code,
                    e.headers.get("content-type", ""),
                    e.read(),
                )
            except OSError as e:
                return self.refuse(h, f"pyref proxy: gateway unreachable: {e}"[:200])
            cost = None
            if status == 200:
                try:
                    tin, tout = usage_of(body)
                    cost = (
                        tin * PRICE_PER_M["input"] + tout * PRICE_PER_M["output"]
                    ) / 1_000_000
                except ValueError:
                    pass  # unknown usage: the reserve stays
            elif not 300 <= status < 400:
                cost = 0.0  # Gemini bills no tokens for an error answer
            if cost is not None:
                self.spent += cost - held
                write_ledger(self.spent, ledger_requests())
        h.send_response(status)
        h.send_header("content-type", ctype or "application/json")
        h.send_header("content-length", str(len(body)))
        h.end_headers()
        h.wfile.write(body)


class SearchProxy:
    """Perplexity, Parallel and Twitter for every eval process. Callers send no
    keys; each distinct request is sent live once, booked against the weekly
    search cap first, and its answer replayed from the cache after that."""

    def __init__(self, keys: dict[str, str], cache: Path = SEARCH_CACHE):
        self.keys, self.cache = keys, cache
        self.lock = threading.Lock()
        self.live = self.hits = self.refused = 0
        proxy = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                proxy.handle(self, b"")

            def do_POST(self):
                proxy.handle(
                    self, self.rfile.read(int(self.headers.get("content-length") or 0))
                )

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def url(self, name: str) -> str:
        return f"http://127.0.0.1:{self.server.server_address[1]}/{name}"

    @staticmethod
    def reply(h: BaseHTTPRequestHandler, status: int, ctype: str, body: bytes) -> None:
        h.send_response(status)
        h.send_header("content-type", ctype or "application/json")
        h.send_header("content-length", str(len(body)))
        h.end_headers()
        h.wfile.write(body)

    def refuse(self, h: BaseHTTPRequestHandler, status: int, why: str) -> None:
        self.refused += 1
        self.reply(h, status, "application/json", json.dumps({"error": why}).encode())

    @staticmethod
    def cache_key(name: str, method: str, path: str, body: bytes) -> str:
        try:
            canon = (
                json.dumps(json.loads(body), sort_keys=True).encode() if body else b""
            )
        except ValueError:
            canon = body
        return hashlib.sha256(
            b"\0".join([name.encode(), method.encode(), path.encode(), canon])
        ).hexdigest()

    def handle(self, h: BaseHTTPRequestHandler, body: bytes) -> None:
        name, _, rest = h.path.lstrip("/").partition("/")
        target = SEARCH.get(name)
        path = "/" + rest
        if not target or urllib.parse.urlsplit(path).path not in target[1]:
            return self.refuse(h, 400, f"search proxy: path not allowed: {h.path[:80]}")
        origin, _, key_name, auth_header, auth_prefix = target
        if name == "twitter" and "BLIPBIRD_KEY" in self.keys:
            # Keep the allowlist, but never replay another provider's results.
            origin, key_name = "https://api.blipbird.com", "BLIPBIRD_KEY"
            name = "blipbird"
        key = self.cache_key(name, h.command, path, body)
        cached = self.cache / f"{key}.json"
        with self.lock:
            line = search_ledger()
            if cached.exists():
                hit = json.loads(cached.read_text())
                line["hits"] += 1
                self.hits += 1
                write_search_ledger(line)
                return self.reply(h, hit["status"], hit["ctype"], hit["body"].encode())
            if line["spent"] + SEARCH_PRICE_USD > SEARCH_CAP_USD:
                return self.refuse(
                    h,
                    429,
                    f"weekly search cap: ${line['spent']:.2f} of ${SEARCH_CAP_USD}",
                )
            # Booked before sending, at a flat price: a failed call stays booked.
            line["spent"] += SEARCH_PRICE_USD
            line["live"] += 1
            self.live += 1
            write_search_ledger(line)
        headers = {k: v for k, v in h.headers.items() if k.lower() in SEARCH_HEADERS}
        headers[auth_header] = auth_prefix + self.keys[key_name]
        req = urllib.request.Request(
            origin + path, data=body or None, method=h.command, headers=headers
        )
        try:
            with GATEWAY_OPENER.open(req, timeout=60) as res:
                status, ctype, out = (
                    res.status,
                    res.headers.get("content-type", ""),
                    res.read(),
                )
        except urllib.error.HTTPError as e:
            status, ctype, out = e.code, e.headers.get("content-type", ""), e.read()
        except OSError as e:
            return self.refuse(h, 502, f"search proxy: {name} unreachable: {e}"[:200])
        if status == 200:
            self.cache.mkdir(parents=True, exist_ok=True)
            cached.write_text(
                json.dumps(
                    {
                        "status": status,
                        "ctype": ctype,
                        "body": out.decode("utf-8", "replace"),
                    }
                )
            )
        self.reply(h, status, ctype, out)

    def report(self) -> str:
        line = search_ledger()
        return (
            f"search: {self.live} live, {self.hits} replayed, {self.refused} refused; "
            f"week ${line['spent']:.2f} of ${SEARCH_CAP_USD} ({line['live']} live calls)"
        )


def ledger_requests() -> int:
    with LEDGER_LOCK:
        return int(_read_ledger().get(week_key(), {}).get("requests", 0))


def run_pyref(
    keys: dict[str, str],
    extra: dict[str, str],
    spent: float,
    search: SearchProxy,
    inputs: Path | None = None,
) -> int:
    private = inputs is not None
    proxy = GuardedProxy(
        keys, spent, extra["EVAL_RUN_ID"], extra["MODEL_ID"], private=private
    )
    out_dir = (PRIVATE_DIR if private else STATE) / "runs" / extra["EVAL_RUN_ID"]
    out_dir.mkdir(parents=True, exist_ok=True)
    env = {
        "PATH": os.environ["PATH"],
        "HOME": os.environ["HOME"],
        "WEBWHEN_SHADOW": "true",
        "GOOGLE_GEMINI_BASE_URL": proxy.url,
        "GEMINI_API_KEY": "pyref-primary",
        "GEMINI_FALLBACK_API_KEY": "pyref-fallback",
        "PERPLEXITY_BASE_URL": search.url("perplexity"),
        "PARALLEL_BASE_URL": search.url("parallel"),
        "TWITTER_BASE_URL": search.url("twitter"),
        "PERPLEXITY_API_KEY": "via-proxy",
        "PARALLEL_API_KEY": "via-proxy",
        "TWITTERIO_API_KEY": "via-proxy",
        "LOGFIRE_SEND_TO_LOGFIRE": "false",
        "EVAL_RUN_ID": extra["EVAL_RUN_ID"],
        "EVAL_CASES": extra["EVAL_CASES"],
        "EVAL_PLAN": extra["EVAL_PLAN"],
        "MODEL_ID": extra["MODEL_ID"],
        **({"EVAL_INPUTS_PATH": str(inputs)} if private else {}),
    }
    agent_dir = REPO / "torale-agent"
    proc = subprocess.Popen(
        ["uv", "run", "--project", str(agent_dir), "python", str(HERE / "pyref.py")],
        cwd=agent_dir,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    results = out_dir / "results.jsonl"
    assert proc.stdout is not None
    with results.open("a") as out:
        for line in proc.stdout:
            if "EVAL_RESULT " in line:
                out.write(line.split("EVAL_RESULT ", 1)[1].strip() + "\n")
                out.flush()
            sys.stdout.write(line)
    code = proc.wait()
    proxy.server.shutdown()
    print(
        f"pyref: {proxy.requests} requests, week now ${proxy.spent:.4f}; results: {results}"
    )
    print(search.report())
    return code


def cases_json() -> str:
    data = yaml.safe_load((REPO / "torale-agent" / "evals" / "cases.yaml").read_text())
    return json.dumps(data["cases"])


def private_inputs(args: argparse.Namespace) -> Path | None:
    """The real-inputs file, checked: inside PRIVATE_DIR, readable by its owner only,
    and given only to the suites that expect it."""
    inputs = getattr(args, "inputs", None)
    suite = getattr(args, "suite", None)
    if inputs is None:
        if suite == "real.eval.ts":
            sys.exit("real.eval.ts needs --inputs")
        return None
    inputs = inputs.resolve()
    if PRIVATE_DIR.resolve() not in inputs.parents:
        sys.exit(f"--inputs must be inside {PRIVATE_DIR}")
    if inputs.stat().st_mode & 0o077:
        sys.exit("--inputs must be readable by its owner only (chmod 600)")
    if args.cmd == "run" and suite != "real.eval.ts":
        sys.exit("--inputs is for real.eval.ts or pyref")
    return inputs


def main() -> None:
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("probe")
    sub.add_parser("status")
    py = sub.add_parser("pyref")
    py.add_argument("--model", default=DEFAULT_MODEL)
    py.add_argument(
        "--plan", default="{}", help="suite options as JSON: repeats, only (case names)"
    )
    py.add_argument("--inputs", type=Path, help="real watch inputs (private mode)")
    r = sub.add_parser("run")
    r.add_argument("suite")
    r.add_argument("--model", default=DEFAULT_MODEL)
    r.add_argument(
        "--plan",
        default="{}",
        help="suite options as JSON: repeats, only (case names or sequence ids), trace",
    )
    r.add_argument("--inputs", type=Path, help="real watch inputs (private mode)")
    args = p.parse_args()

    inputs = private_inputs(args)

    if args.cmd == "status":
        print(f"week {week_key()}: ledger ${ledger_spent():.4f} of ${WEEKLY_CAP_USD}")
        return

    # One run at a time: two would each start from the same week and keep separate tallies.
    STATE.mkdir(parents=True, exist_ok=True)
    lock = (STATE / "run.lock").open("w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit("another eval run is in progress")
    keys = asyncio.run(read_keys())
    if inputs is not None:
        # The paid key only: the free key is not passed on at all.
        keys = {
            **keys,
            "GEMINI_PRIMARY": keys["GEMINI_FALLBACK"],
            "GEMINI_FALLBACK": "",
        }
    spent = start_spend(keys)
    run_id = uuid.uuid4().hex[:12]
    model = getattr(args, "model", DEFAULT_MODEL)
    extra = {
        "EVAL_RUN_ID": run_id,
        "WEEK_SPENT_USD": repr(spent),
        "MODEL_ID": model,
        "EVAL_CASES": cases_json(),
        "EVAL_PLAN": getattr(args, "plan", "{}"),
    }

    if args.cmd == "probe":
        code, probes = spawn(keys, "probe.eval.ts", extra)
        if code != 0 or not probes or not probes[0].get("logId"):
            sys.exit("probe failed: no request reached the gateway")
        log = (
            api(keys["GATEWAY_TOKEN"], f"/logs/{probes[0]['logId']}").get("result")
            or {}
        )
        cost = log.get("cost")
        print(f"probe log fields: {sorted(log)}")
        print(
            f"probe: model={log.get('model')} tokens_in={log.get('tokens_in')} tokens_out={log.get('tokens_out')} cost={cost}"
        )
        priced = isinstance(cost, (int, float)) and cost > 0
        STATE.mkdir(parents=True, exist_ok=True)
        PROBE.write_text(
            json.dumps(
                {
                    "model": model,
                    "priced": priced,
                    "at": dt.datetime.now(dt.UTC).isoformat(),
                }
            )
        )
        if not priced:
            sys.exit(
                "STOP: the gateway did not price this model, so its spend limit would not count it"
            )
        print("probe passed: the gateway prices this model")
        return

    probe = json.loads(PROBE.read_text()) if PROBE.exists() else {}
    if not (probe.get("priced") and probe.get("model") == model):
        sys.exit(f"run the probe for {model} first")
    private = inputs is not None
    search = SearchProxy(
        keys, PRIVATE_DIR / "search-cache" if private else SEARCH_CACHE
    )
    print(search.report())
    if args.cmd == "pyref":
        code = run_pyref(keys, extra, spent, search, inputs)
    else:
        env_extra = {**extra, "SEARCH_PROXY": search.url("")}
        if private:
            env_extra |= {"EVAL_PRIVATE": "1", "EVAL_INPUTS": inputs.read_text()}
        code, _ = spawn(
            keys,
            args.suite,
            env_extra,
            PRIVATE_DIR / "runs" if private else STATE / "runs",
        )
        print(search.report())
    search.server.shutdown()
    sys.exit(code)


if __name__ == "__main__":
    main()
