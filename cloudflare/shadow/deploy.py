# /// script
# requires-python = ">=3.11"
# dependencies = ["onepassword-sdk>=0.3"]
# ///
"""Build and deploy the webwhen shadow to Cloudflare.

    uv run cloudflare/shadow/deploy.py check     # which 1Password references resolve (no values)
    uv run cloudflare/shadow/deploy.py whoami    # the Cloudflare token works
    uv run cloudflare/shadow/deploy.py build     # base images from the repo at HEAD
    uv run cloudflare/shadow/deploy.py secrets   # 1Password -> wrangler secret put (stdin)
    uv run cloudflare/shadow/deploy.py roles     # sql/roles.sql as postgres (ADMIN_DSN from env)
    uv run cloudflare/shadow/deploy.py verify    # sql/verify.sql against the scrubbed shadow DB
    uv run cloudflare/shadow/deploy.py deploy    # verify, then wrangler deploy

roles, verify and deploy reach Cloud SQL through a local Cloud SQL Auth Proxy on
127.0.0.1:5432. deploy refuses to run unless verify passes: the scheduler starts on deploy.

Secrets are read with the 1Password SDK. OP_SERVICE_ACCOUNT_TOKEN is read from its export line
in ~/.zshrc into this process only; values go to child processes through env or stdin and are never
printed. No command here touches DNS, routes or production.
"""

import asyncio
import base64
import hashlib
import hmac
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
    "CLOUDFLARE_API_TOKEN": f"op://{VAULT}/cloudflare-tf webwhen-shadow-deploy/password",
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
SHADOW_DSN = (
    "postgresql://torale_shadow@127.0.0.1:5432/torale_shadow"  # password via PGPASSWORD
)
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


def scram_verifier(password: str, iterations: int = 4096) -> str:
    """A PostgreSQL SCRAM-SHA-256 verifier (RFC 7677), so the password never reaches the server."""
    salt = os.urandom(16)
    salted = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, iterations)
    client_key = hmac.new(salted, b"Client Key", "sha256").digest()
    stored_key = hashlib.sha256(client_key).digest()
    server_key = hmac.new(salted, b"Server Key", "sha256").digest()
    b64 = lambda b: base64.b64encode(b).decode()
    return f"SCRAM-SHA-256${iterations}:{b64(salt)}${b64(stored_key)}:{b64(server_key)}"


def psql(dsn: str, script: str, env: dict[str, str]) -> int:
    """Run a SQL file; secrets go in env, never argv. Returns psql's exit code."""
    return subprocess.run(
        [
            "psql",
            dsn,
            "-X",
            "-q",
            "-v",
            "ON_ERROR_STOP=1",
            "-f",
            str(HERE / "sql" / script),
        ],
        env={**os.environ, **env},
        check=False,
    ).returncode


async def roles() -> None:
    admin = os.environ.get("ADMIN_DSN")
    if not admin:
        sys.exit(
            "export ADMIN_DSN (postgres on clusterkit-db, via the local proxy) first"
        )
    op = await client()
    verifier = scram_verifier(await op.secrets.resolve(DB_PASSWORD))
    if psql(admin, "roles.sql", {"SHADOW_PASSWORD_VERIFIER": verifier}):
        sys.exit("roles.sql failed; nothing was committed")


async def verify() -> None:
    op = await client()
    if psql(
        SHADOW_DSN, "verify.sql", {"PGPASSWORD": await op.secrets.resolve(DB_PASSWORD)}
    ):
        sys.exit("verify.sql failed: the shadow database is not safe to run against")
    print("verify passed")


async def deploy() -> None:
    await verify()
    await wrangler("deploy")


async def check() -> None:
    op = await client()
    refs = {**CLOUDFLARE, **SECRETS, "DB_PASSWORD": DB_PASSWORD}
    missing = []
    for name, ref in refs.items():
        try:
            await op.secrets.resolve(ref)
            print(f"ok       {name}")
        except Exception:  # noqa: BLE001 - the SDK raises a plain Exception for a missing item or field
            print(f"MISSING  {name}")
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
    elif command == "roles":
        asyncio.run(roles())
    elif command == "verify":
        asyncio.run(verify())
    elif command == "deploy":
        asyncio.run(deploy())
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
