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
only) and passed to the vitest child through its environment. No value is
printed or written.

Spend is capped twice:
- the harness: before every model request, the ledger books a worst-case
  reserve (RESERVE_USD), or refuses once this UTC week (Monday 00:00) would pass
  WEEKLY_CAP_USD; the reserve is replaced by the request's cost once its usage
  is known. The week starts from the larger of the ledger file and the
  gateway's own logs, and only one run.py runs at a time;
- the gateway: its $5/week spend limit (Terraform, clusterkit).
"""

import argparse
import asyncio
import datetime as dt
import fcntl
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
    "TWITTER_KEY",
)


def week_start(now: dt.datetime | None = None) -> dt.datetime:
    now = now or dt.datetime.now(dt.UTC)
    monday = now.date() - dt.timedelta(days=now.weekday())
    return dt.datetime.combine(monday, dt.time(), tzinfo=dt.UTC)


def week_key() -> str:
    return week_start().date().isoformat()


def ledger_spent() -> float:
    if not LEDGER.exists():
        return 0.0
    data = json.loads(LEDGER.read_text())
    return float(data.get(week_key(), {}).get("spent", 0.0))


def write_ledger(spent: float, requests: int) -> None:
    STATE.mkdir(parents=True, exist_ok=True)
    data = json.loads(LEDGER.read_text()) if LEDGER.exists() else {}
    data[week_key()] = {"spent": spent, "requests": requests}
    LEDGER.write_text(json.dumps(data, indent=2))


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
    items = {name: cfg["items"][name] for name in KEY_NAMES}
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
    keys: dict[str, str], suite: str, env_extra: dict[str, str]
) -> tuple[int, list[dict]]:
    run_id = env_extra["EVAL_RUN_ID"]
    out_dir = STATE / "runs" / run_id
    out_dir.mkdir(parents=True, exist_ok=True)
    env = {
        "PATH": os.environ["PATH"],
        "HOME": os.environ["HOME"],
        "ACCOUNT_ID": ACCOUNT_ID,
        "EVAL_SUITE": suite,
        **keys,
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
    assert proc.stdout is not None
    with results.open("a") as out:
        for line in proc.stdout:
            if "EVAL_SPEND " in line:
                spend = json.loads(line.split("EVAL_SPEND ", 1)[1])
                write_ledger(spend["spent"], spend["requests"])
            elif "EVAL_RESULT " in line:
                out.write(line.split("EVAL_RESULT ", 1)[1].strip() + "\n")
                out.flush()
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
RESERVE_USD = 0.1  # as eval/entry.ts: booked before each request, replaced by its cost


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the keys to another host: answer it as an error instead."""

    def redirect_request(self, *args, **kwargs):
        return None


GATEWAY_OPENER = urllib.request.build_opener(NoRedirect)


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

    def __init__(self, keys: dict[str, str], spent: float, run_id: str, model: str):
        self.keys, self.spent, self.requests = keys, spent, 0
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
            if self.spent + RESERVE_USD > WEEKLY_CAP_USD:
                return self.refuse(
                    h, f"weekly eval cap: ${self.spent:.4f} spent of ${WEEKLY_CAP_USD}"
                )
            # Booked before sending: a request that fails or never reports its
            # usage keeps the reserve.
            self.spent += RESERVE_USD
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
                self.spent += cost - RESERVE_USD
                write_ledger(self.spent, ledger_requests())
        h.send_response(status)
        h.send_header("content-type", ctype or "application/json")
        h.send_header("content-length", str(len(body)))
        h.end_headers()
        h.wfile.write(body)


def ledger_requests() -> int:
    if not LEDGER.exists():
        return 0
    return int(json.loads(LEDGER.read_text()).get(week_key(), {}).get("requests", 0))


def run_pyref(keys: dict[str, str], extra: dict[str, str], spent: float) -> int:
    proxy = GuardedProxy(keys, spent, extra["EVAL_RUN_ID"], extra["MODEL_ID"])
    out_dir = STATE / "runs" / extra["EVAL_RUN_ID"]
    out_dir.mkdir(parents=True, exist_ok=True)
    env = {
        "PATH": os.environ["PATH"],
        "HOME": os.environ["HOME"],
        "WEBWHEN_SHADOW": "true",
        "GOOGLE_GEMINI_BASE_URL": proxy.url,
        "GEMINI_API_KEY": "pyref-primary",
        "GEMINI_FALLBACK_API_KEY": "pyref-fallback",
        "PERPLEXITY_API_KEY": keys["PERPLEXITY_KEY"],
        "PARALLEL_API_KEY": keys["PARALLEL_KEY"],
        "TWITTERIO_API_KEY": keys["TWITTER_KEY"],
        "LOGFIRE_SEND_TO_LOGFIRE": "false",
        "EVAL_RUN_ID": extra["EVAL_RUN_ID"],
        "EVAL_CASES": extra["EVAL_CASES"],
        "EVAL_PLAN": extra["EVAL_PLAN"],
        "MODEL_ID": extra["MODEL_ID"],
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
    return code


def cases_json() -> str:
    data = yaml.safe_load((REPO / "torale-agent" / "evals" / "cases.yaml").read_text())
    return json.dumps(data["cases"])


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
    r = sub.add_parser("run")
    r.add_argument("suite")
    r.add_argument("--model", default=DEFAULT_MODEL)
    r.add_argument(
        "--plan",
        default="{}",
        help="suite options as JSON: arms, repeats, only (case names or sequence ids), compactAfter",
    )
    args = p.parse_args()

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
    if args.cmd == "pyref":
        sys.exit(run_pyref(keys, extra, spent))
    code, _ = spawn(keys, args.suite, extra)
    sys.exit(code)


if __name__ == "__main__":
    main()
