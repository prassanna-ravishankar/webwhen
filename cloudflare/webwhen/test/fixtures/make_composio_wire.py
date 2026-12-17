"""Record what webwhen.connectors.client sends to Composio and makes of the answers.

The real SDK (composio 0.11.5, composio_client 1.33.0) runs over an httpx
MockTransport, so nothing leaves the process. Run from backend/ on prod's
Python (3.11):
  UV_PROJECT_ENVIRONMENT=/tmp/venv311 uv run --python 3.11 python ../cloudflare/webwhen/test/fixtures/make_composio_wire.py
Writes composio-wire.json beside this file. Per case: the call, the canned
responses, the requests made (method, path with query, sorted headers minus
the host-specific ones, JSON body) and the outcome: a value, or the error
kind ("client" for webwhen's ComposioClientError, "other" for anything else).
"""

import asyncio
import json
from pathlib import Path

import httpx
import webwhen.connectors.client as cl
from composio import Composio

BASE = "http://stub.test"
J = {"content-type": "application/json"}
# Headers that vary per host, per run, or per transport.
DROP = {
    "host",
    "accept-encoding",
    "connection",
    "content-length",
    "x-api-key",
    "x-request-id",
    "x-stainless-os",
    "x-stainless-arch",
    "x-stainless-runtime",
    "x-stainless-runtime-version",
}
USER = "5a5a5a5a-0000-4000-8000-000000000001"
CB = f"https://api.example.test/api/v1/connectors/callback?user_id={USER}"


def page(items, next_cursor=None):
    return {"status": 200, "body": {"items": items, "next_cursor": next_cursor}}


def item(id_, status, toolkit="notion", reason=None):
    return {"id": id_, "status": status, "toolkit": toolkit, "status_reason": reason}


def created(val, scheme="OAUTH2", id_="ca_new"):
    return {
        "status": 201,
        "body": {"id": id_, "connectionData": {"authScheme": scheme, "val": val}},
    }


EMPTY = page([])
CASES = [
    (
        "list",
        [
            "list",
            [
                page(
                    [
                        item("ca_1", "ACTIVE", {"slug": "notion"}),
                        item("ca_2", "EXPIRED", "github", "token expired"),
                    ]
                )
            ],
        ],
    ),
    (
        "list pages",
        [
            "list",
            [
                page([item("ca_1", "ACTIVE")], "a b+c/=*~"),
                page([item("ca_2", "INITIATED", "linear")]),
            ],
        ],
    ),
    (
        "list malformed items",
        [
            "list",
            [
                page(
                    [
                        {"id": "x"},
                        item("ca_1", "ACTIVE", None),
                        "x",
                        item("ca_2", "ACTIVE"),
                    ]
                )
            ],
        ],
    ),
    ("list items string", ["list", [{"status": 200, "body": {"items": "abc"}}]]),
    ("list items object", ["list", [{"status": 200, "body": {"items": {"a": 1}}}]]),
    ("list items number", ["list", [{"status": 200, "body": {"items": 5}}]]),
    ("list items missing", ["list", [{"status": 200, "body": {"next_cursor": None}}]]),
    ("list unknown status", ["list", [page([item("ca_1", "WEIRD")])]]),
    ("list reason not str", ["list", [page([item("ca_1", "ACTIVE", "notion", 5)])]]),
    ("list bad json", ["list", [{"status": 200, "raw": "not json"}]]),
    (
        "list text body",
        [
            "list",
            [
                {
                    "status": 200,
                    "raw": "not json",
                    "headers": {"content-type": "text/plain"},
                }
            ],
        ],
    ),
    ("list 503 then ok", ["list", [{"status": 503}, page([])]]),
    ("list 503 x3", ["list", [{"status": 503}, {"status": 503}, {"status": 503}]]),
    ("list 400", ["list", [{"status": 400, "body": {"error": "bad"}}]]),
    (
        "list 400 should-retry",
        ["list", [{"status": 400, "headers": {"x-should-retry": "true"}}, page([])]],
    ),
    (
        "list 500 should-not-retry",
        ["list", [{"status": 500, "headers": {"x-should-retry": "false"}}]],
    ),
    (
        "initiate",
        [
            "initiate",
            [
                EMPTY,
                created(
                    {
                        "status": "INITIATED",
                        "redirectUrl": "https://auth.example.test/x",
                    }
                ),
            ],
        ],
    ),
    (
        "initiate snake redirect",
        [
            "initiate",
            [
                EMPTY,
                created(
                    {"status": "INITIATED", "redirect_url": "https://s.example.test/"}
                ),
            ],
        ],
    ),
    (
        "initiate initializing",
        [
            "initiate",
            [
                EMPTY,
                created(
                    {"status": "INITIALIZING", "redirectUrl": "https://r.example.test/"}
                ),
            ],
        ],
    ),
    (
        "initiate active",
        [
            "initiate",
            [
                EMPTY,
                created({"status": "ACTIVE", "redirectUrl": "https://r.example.test/"}),
            ],
        ],
    ),
    (
        "initiate oauth1",
        [
            "initiate",
            [
                EMPTY,
                created(
                    {"status": "INITIATED", "redirectUrl": "https://r.example.test/"},
                    "OAUTH1",
                ),
            ],
        ],
    ),
    (
        "initiate redirect not str",
        ["initiate", [EMPTY, created({"status": "INITIATED", "redirectUrl": 5})]],
    ),
    (
        "initiate no status",
        ["initiate", [EMPTY, created({"redirectUrl": "https://r.example.test/"})]],
    ),
    (
        "initiate no connectionData",
        ["initiate", [EMPTY, {"status": 201, "body": {"id": "ca_new"}}]],
    ),
    (
        "initiate val null",
        [
            "initiate",
            [
                EMPTY,
                {
                    "status": 201,
                    "body": {
                        "id": "ca_new",
                        "connectionData": {"authScheme": "OAUTH2", "val": None},
                    },
                },
            ],
        ],
    ),
    ("initiate already active", ["initiate", [page([item("ca_1", "ACTIVE")])]]),
    (
        "initiate pre-check items string",
        ["initiate", [{"status": 200, "body": {"items": "x"}}]],
    ),
    (
        "initiate pre-check items empty object",
        [
            "initiate",
            [
                {"status": 200, "body": {"items": {}}},
                created({"status": "INITIATED", "redirectUrl": "r"}),
            ],
        ],
    ),
    (
        "initiate create 409",
        ["initiate", [EMPTY, {"status": 409}, {"status": 409}, {"status": 409}]],
    ),
    ("delete", ["delete", [{"status": 200, "body": {"success": True}}]]),
    ("delete 204 empty", ["delete", [{"status": 204, "raw": ""}]]),
    ("delete 404", ["delete", [{"status": 404, "body": {"error": "nope"}}]]),
    (
        "delete path chars",
        ["delete", [{"status": 200, "body": {}}], "a$&+,;=:@!*'()~ /?#%é"],
    ),
    ("delete dot", ["delete", [{"status": 200, "body": {}}], "."]),
    ("delete dot dot", ["delete", [{"status": 200, "body": {}}], ".."]),
    (
        "list no content type",
        [
            "list",
            [
                {
                    "status": 200,
                    "raw": '{"items": [{"id": "ca_1", "status": "ACTIVE", "toolkit": "notion"}]}',
                    "headers": {"content-type": None},
                }
            ],
        ],
    ),
    (
        "list json text type",
        [
            "list",
            [
                {
                    "status": 200,
                    "raw": '{"items": []}',
                    "headers": {"content-type": "text/plain; charset=utf-8"},
                }
            ],
        ],
    ),
    (
        "list upper JSON type",
        [
            "list",
            [
                {
                    "status": 200,
                    "raw": "nope",
                    "headers": {"content-type": "application/JSON"},
                }
            ],
        ],
    ),
    (
        "list vendor json type",
        [
            "list",
            [
                {
                    "status": 200,
                    "raw": "nope",
                    "headers": {"content-type": "application/vnd.api+json; v=1"},
                }
            ],
        ],
    ),
    (
        "initiate pre-check text type",
        [
            "initiate",
            [
                {
                    "status": 200,
                    "raw": '{"items": [{"id": "ca_1"}]}',
                    "headers": {"content-type": "text/plain"},
                }
            ],
        ],
    ),
    ("initiate pre-check list body", ["initiate", [{"status": 200, "body": []}]]),
    ("initiate pre-check null body", ["initiate", [{"status": 200, "raw": "null"}]]),
    (
        "initiate pre-check text body",
        [
            "initiate",
            [
                {
                    "status": 200,
                    "raw": "hello",
                    "headers": {"content-type": "text/plain"},
                }
            ],
        ],
    ),
    (
        "initiate pre-check no items",
        [
            "initiate",
            [
                {"status": 200, "body": {}},
                created({"status": "INITIATED", "redirectUrl": "r"}),
            ],
        ],
    ),
]


def respond(r):
    # A header given as None is left out.
    headers = {k: v for k, v in {**J, **r.get("headers", {})}.items() if v is not None}
    if "raw" in r:
        return httpx.Response(r["status"], headers=headers, content=r["raw"].encode())
    return httpx.Response(r["status"], headers=headers, json=r.get("body", {}))


def run(call, responses, account_id):
    queue = list(responses)
    seen = []

    def handler(req):
        seen.append(
            {
                "method": req.method,
                "path": req.url.raw_path.decode(),
                "headers": dict(
                    sorted((k, v) for k, v in req.headers.items() if k not in DROP)
                ),
                "body": json.loads(req.content) if req.content else None,
            }
        )
        if not queue:
            raise AssertionError("unplanned request")
        # The last response repeats.
        return respond(queue.pop(0) if len(queue) > 1 else queue[0])

    # The client prod builds (connectors/client.py _sdk), with only the httpx
    # transport swapped and the retry delay zeroed.
    sdk = Composio(api_key="synthetic-key")
    http = sdk.connected_accounts._client
    http._client._transport = httpx.MockTransport(handler)
    http._client._mounts = {}  # proxy mounts from the environment would bypass it
    http._calculate_retry_timeout = lambda *a, **k: 0
    cl._sdk = lambda: sdk
    try:
        if call == "list":
            out = [
                c.model_dump(mode="json")
                for c in asyncio.run(cl.list_user_connections(USER))
            ]
        elif call == "initiate":
            out = asyncio.run(cl.initiate_connection(USER, "notion", CB)).model_dump(
                mode="json"
            )
        else:
            out = asyncio.run(cl.delete_connection(account_id))
        result = {"value": out}
    except cl.ComposioClientError:
        result = {"error": "client"}
    except Exception:  # noqa: BLE001 - any other error is the "other" outcome
        result = {"error": "other"}
    return seen, result


def main():
    cases = []
    for name, (call, responses, *rest) in CASES:
        account_id = rest[0] if rest else "ca/n 1"
        seen, result = run(call, responses, account_id)
        cases.append(
            {
                "name": name,
                "call": call,
                "account_id": account_id,
                "responses": responses,
                "requests": seen,
                **result,
            }
        )
    out = Path(__file__).with_name("composio-wire.json")
    out.write_text(
        json.dumps({"user_id": USER, "callback_url": CB, "cases": cases}, indent=1)
        + "\n"
    )
    print(f"{len(cases)} cases -> {out}")


if __name__ == "__main__":
    main()
