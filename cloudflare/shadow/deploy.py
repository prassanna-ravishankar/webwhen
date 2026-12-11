# /// script
# requires-python = ">=3.11"
# dependencies = ["onepassword-sdk>=0.3"]
# ///
"""Build and deploy the webwhen shadow to Cloudflare.

    uv run cloudflare/shadow/deploy.py check     # which 1Password references resolve (no values)
    uv run cloudflare/shadow/deploy.py whoami    # the Cloudflare token works
    uv run cloudflare/shadow/deploy.py build     # base images from the repo at HEAD
    uv run cloudflare/shadow/deploy.py secrets   # 1Password -> wrangler secret put (stdin)
    uv run cloudflare/shadow/deploy.py deploy    # wrangler deploy

Secrets are read with the 1Password SDK. OP_SERVICE_ACCOUNT_TOKEN is read from its export line
in ~/.zshrc into this process only; values go to child processes through env or stdin and are never
printed. No command here touches DNS, routes or production.
"""

import asyncio
import os
import shlex
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote

from onepassword.client import Client

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
VAULT = "Hermes"
CLOUDFLARE = {
    "CLOUDFLARE_API_TOKEN": f"op://{VAULT}/cloudflare webwhen-shadow/credential",
    "CLOUDFLARE_ACCOUNT_ID": f"op://{VAULT}/cloudflare webwhen-shadow/account_id",
}
# Worker secret name -> 1Password reference. Items marked "pending" are not minted yet
# (see plan section 8); `check` reports them.
SECRETS = {
    "GCP_SA_KEY": f"op://{VAULT}/webwhen-shadow gcp-sa/credential",  # pending
    "GEMINI_API_KEY": f"op://{VAULT}/webwhen-shadow gemini/credential",  # pending
    "GEMINI_FALLBACK_API_KEY": f"op://{VAULT}/webwhen-shadow gemini/fallback",  # pending
    "PERPLEXITY_API_KEY": f"op://{VAULT}/webwhen-shadow perplexity/credential",  # pending
    "PARALLEL_API_KEY": f"op://{VAULT}/webwhen-shadow parallel/credential",  # pending
    "TWITTERIO_API_KEY": f"op://{VAULT}/webwhen-shadow twitterio/credential",  # pending
    "MEM0_API_KEY": f"op://{VAULT}/webwhen-shadow mem0/credential",  # pending
}
DB_PASSWORD = f"op://{VAULT}/webwhen-shadow db/password"  # pending
DB_URL = "postgresql://torale_shadow:{password}@127.0.0.1:5432/torale_shadow"
BASE_IMAGES = {
    "webwhen-shadow-api-base:local": ("backend/Dockerfile", "."),
    "webwhen-shadow-agent-base:local": ("torale-agent/Dockerfile", "torale-agent"),
}


def service_account_token() -> str:
    """Read only the token's export line; sourcing all of ~/.zshrc fails outside a terminal."""
    prefix = "export OP_SERVICE_ACCOUNT_TOKEN="
    for line in (Path.home() / ".zshrc").read_text().splitlines():
        if line.strip().startswith(prefix):
            (token,) = shlex.split(line.strip()[len(prefix) :])
            if token:
                return token
    sys.exit("OP_SERVICE_ACCOUNT_TOKEN is not exported in ~/.zshrc")


async def client() -> Client:
    return await Client.authenticate(
        auth=service_account_token(),
        integration_name="webwhen-shadow-deploy",
        integration_version="v1",
    )


async def resolve(op: Client, refs: dict[str, str]) -> dict[str, str]:
    return {name: await op.secrets.resolve(ref) for name, ref in refs.items()}


async def wrangler(*args: str, stdin: str | None = None) -> None:
    op = await client()
    env = {**os.environ, **await resolve(op, CLOUDFLARE)}
    await asyncio.to_thread(
        subprocess.run,
        ["npx", "wrangler", *args],
        cwd=HERE,
        env=env,
        input=stdin,
        text=True,
        check=True,
    )


async def check() -> None:
    op = await client()
    refs = {**CLOUDFLARE, **SECRETS, "DB_PASSWORD": DB_PASSWORD}
    missing = []
    for name, ref in refs.items():
        try:
            await op.secrets.resolve(ref)
            print(f"ok       {name}")
        except Exception:  # noqa: BLE001 - the SDK raises a plain Exception for a missing item or field
            print(f"MISSING  {name}  ({ref})")
            missing.append(name)
    if missing:
        sys.exit(f"{len(missing)} required reference(s) missing")


async def push_secrets() -> None:
    op = await client()
    values = await resolve(op, SECRETS)
    values["DATABASE_URL"] = DB_URL.format(
        password=quote(await op.secrets.resolve(DB_PASSWORD))
    )
    for name, value in values.items():
        await wrangler("secret", "put", name, stdin=value)
        print(f"set {name}")


def build() -> None:
    head = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"],
        cwd=REPO,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    dirty = subprocess.run(
        ["git", "status", "--porcelain"],
        cwd=REPO,
        capture_output=True,
        text=True,
        check=False,
    )
    print(
        f"building base images at {head}{' (uncommitted changes)' if dirty.stdout else ''}"
    )
    for tag, (dockerfile, context) in BASE_IMAGES.items():
        subprocess.run(
            [
                "docker",
                "build",
                "--platform",
                "linux/amd64",
                "-f",
                dockerfile,
                "-t",
                tag,
                context,
            ],
            cwd=REPO,
            check=True,
        )


def main() -> None:
    command = sys.argv[1] if len(sys.argv) > 1 else ""
    if command == "check":
        asyncio.run(check())
    elif command == "whoami":
        asyncio.run(wrangler("whoami"))
    elif command == "build":
        build()
    elif command == "secrets":
        asyncio.run(push_secrets())
    elif command == "deploy":
        asyncio.run(wrangler("deploy"))
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
