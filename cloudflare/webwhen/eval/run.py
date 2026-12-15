# /// script
# requires-python = ">=3.11"
# dependencies = ["onepassword-sdk>=0.3", "pyyaml>=6"]
# ///
"""Run the watch judge's real-model evals through the webwhen-dev AI Gateway.

    uv run eval/run.py probe            # one priced request; required before any eval
    uv run eval/run.py run <suite.eval.ts> [--model gemini-3.5-flash-lite]
    uv run eval/run.py status           # this week's spend, no requests

Run from cloudflare/webwhen. Keys are read with the 1Password SDK
(OP_SERVICE_ACCOUNT_TOKEN from its export line in ~/.zshrc, into this process
only) and passed to the vitest child through its environment. No value is
printed or written.

Spend is capped twice:
- the harness: before every model request, the eval worker's ledger refuses
  once this UTC week (Monday 00:00) reaches WEEKLY_CAP_USD. The week starts
  from the larger of the ledger file and the gateway's own logs;
- the gateway: its $15/week spend limit (Terraform, clusterkit).
"""

import argparse
import asyncio
import datetime as dt
import json
import os
import shlex
import subprocess
import sys
import urllib.parse
import urllib.request
import uuid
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
WEEKLY_CAP_USD = 12.0
# Must match eval/entry.ts PRICE_PER_M: used only when a log has no cost.
PRICE_PER_M = {"input": 0.5, "output": 3.0}
DEFAULT_MODEL = "gemini-3.5-flash-lite"

VAULT = "Hermes"
ITEMS = {
    "GATEWAY_TOKEN": "cloudflare-tf webwhen-dev-ai-gateway",
    "GEMINI_PRIMARY": "torale GEMINI_API_KEY_FREE (from GKE)",
    "GEMINI_FALLBACK": "torale GEMINI_API_KEY_PAID (from GKE)",
    "PERPLEXITY_KEY": "torale PERPLEXITY_API_KEY (from GKE)",
    "PARALLEL_KEY": "torale PARALLEL_API_KEY (from GKE)",
    "TWITTER_KEY": "torale TWITTERIO_API_KEY (from GKE)",
}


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
    (vault,) = [v for v in await op.vaults.list() if v.title == VAULT]
    ids = {i.title: i.id for i in await op.items.list(vault.id)}
    missing = [t for t in ITEMS.values() if t not in ids]
    if missing:
        sys.exit(f"missing in {VAULT}: {', '.join(missing)}")
    keys = {}
    for name, title in ITEMS.items():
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
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.load(res)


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
            {"start_date": week_start().isoformat(), "per_page": 50, "page": page},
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


def cases_json() -> str:
    data = yaml.safe_load((REPO / "torale-agent" / "evals" / "cases.yaml").read_text())
    return json.dumps(data["cases"])


def main() -> None:
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("probe")
    sub.add_parser("status")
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
    code, _ = spawn(keys, args.suite, extra)
    sys.exit(code)


if __name__ == "__main__":
    main()
