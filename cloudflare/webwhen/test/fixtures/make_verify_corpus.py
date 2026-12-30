"""Record POST /api/v1/webhooks/verify answers from the Python router.

Run from backend/ on prod's Python (3.11, backend/Dockerfile), whose json
recursion limits differ from 3.12+:
  UV_PROJECT_ENVIRONMENT=/tmp/venv311 uv run --python 3.11 python ../cloudflare/webwhen/test/fixtures/make_verify_corpus.py
Writes verify-corpus.json beside this file: {body_b64, status, response} per case,
where response is the exact response body (null for a 500).
"""

import base64
import json
from pathlib import Path

from fastapi.testclient import TestClient

from webwhen.api.main import app

# The deployed app, middleware included: its stack depth sets where nesting
# turns into a RecursionError.
client = TestClient(app, raise_server_exceptions=False)

TEXT = [
    '{"challenge": "abc"}', '{"type": "url_verification"}', '{"type": "url_verification", "challenge": 7}',
    '{"type": "other"}', "{}", '["challenge"]', '["type"]', '["x"]', '"has challenge"', '"a type"', '"plain"',
    "5", "true", "null", "", "{bad", "  ", '{"challenge": 1}  ', '{"challenge": 1} x',
    '{"x": NaN}', '{"challenge": NaN}', '{"challenge": Infinity}', '{"challenge": -Infinity}', '{"x": [Infinity, -Infinity]}',
    '{"challenge": 12345678901234567890}', '{"challenge": -0}', '{"challenge": -0.0}', '{"challenge": 1.0}', '{"challenge": 1e5}',
    '{"challenge": 1E16}', '{"challenge": 1.5e16}', '{"challenge": 1e-5}', '{"challenge": 0.0001}', '{"challenge": 123456789012345678.5}',
    '{"challenge": 1e400}', '{"challenge": -1e400}', '{"challenge": 1e-400}', '{"challenge": 0.1}', '{"challenge": 2.5e-7}',
    '{"challenge": "\\ud800"}', '{"challenge": "\\ud83d\\ude00"}', '{"challenge": ["\\udc00"]}', '{"\\ud800": 1, "challenge": 2}',
    '{"challenge": {"\\ud800": 1}}', '{"x": "\\ud800"}', '{"challenge": "caf\\u00e9 \\u20ac"}', '{"challenge": "é"}',
    '{"challenge": {"a": [1, 2.0, {"b": null}]}}', '{"challenge": "a", "challenge": "b"}', '{"type": "url_verification", "challenge": NaN}',
    '{"challenge": "x\\u0000y"}', '{"challenge": "\\/"}', '{"challenge": 1' + "0" * 4300 + "}", '{"challenge": 1' + "0" * 4299 + "}",
    '{"challenge": 0.' + "1" * 400 + "}", '{"challenge": "\\ud83d\\ude00\\ud83d"}', '{"challenge": "\\ude00\\ud83d"}', '{"challenge": "\\ud83d\\u0041"}',
    '{"x":' + "[" * 980 + "]" * 980 + "}", '{"x":' + "[" * 981 + "]" * 981 + "}", "[" * 981 + "]" * 981, "[" * 982 + "]" * 982,
    '{"challenge":' + "[" * 976 + "]" * 976 + "}", '{"challenge":' + "[" * 977 + "]" * 977 + "}", '{"challenge":' + '{"a":' * 977 + "1" + "}" * 977 + "}",
    "[" * 500, "[" * 3000, "[" * 8000 + "]" * 8000, "[NaN]", "NaN", "Infinity", "-Infinity", '{"challenge": nan}', '{"challenge": +1}',
]
RAW = [
    b"\xef\xbb\xbf" + b'{"challenge": 1}',
    b"\xff",
    b'{"challenge": "\xed\xa0\x80"}',
    b'{"challenge": "\xc3"}',
    '{"challenge": "x"}'.encode("utf-16"),
    '{"challenge": "x"}'.encode("utf-16-le"),
    '{"challenge": "x"}'.encode("utf-16-be"),
    '{"challenge": "x"}'.encode("utf-32"),
    '{"challenge": "x"}'.encode("utf-32-le"),
    '{"challenge": "x"}'.encode("utf-32-be"),
    '{"challenge": "\U0001f600"}'.encode("utf-16-le"),
    b"\xfe\xff\x00{\x00}",
    "{}".encode("utf-16-le")[:-1],
    b"\x00",
    b'"\x00"',
    b'{"challenge": "\xed\xa0\xbd\xed\xb8\x80"}',
    b'{"challenge": "\\ud83d\xed\xb8\x80"}',
    b'{"challenge": "\xed\xa0\xbd\\ude00"}',
    b'{"x": "\xed\xa0\xbd\xed\xb8\x80"}',
    b'{"\xed\xa0\xbd\xed\xb8\x80": 1, "challenge": 2}',
    b'{"challenge": {"\\ud83d\xed\xb8\x80": 1}}',
    b'{"challenge": {"\xed\xa0\xbd\xed\xb8\x80": 1}}',
    b'{"challenge": {"\xed\xa0\xbd\\ude00": 1}}',
    '{"challenge": {"'.encode("utf-16-le") + bytes.fromhex("3dd8") + '\\ude00": 1}}'.encode("utf-16-le"),
    b'"\\ud800"',
    b'"\xed\xa0\x80"',
    b'"\\ud800challenge"',
    '{"challenge": "x"}'.encode("utf-32-le")[:-12] + bytes.fromhex("3dd80000") + bytes.fromhex("00de0000") + '"}'.encode("utf-32-le"),
]

cases = [t.encode() for t in TEXT] + RAW
out = []
for body in cases:
    r = client.post("/api/v1/webhooks/verify", content=body, headers={"content-type": "application/json"})
    out.append({"body_b64": base64.b64encode(body).decode(), "status": r.status_code, "response": None if r.status_code == 500 else r.content.decode()})
Path(__file__).with_name("verify-corpus.json").write_text(json.dumps(out, indent=0) + "\n")
print(len(out), "cases;", sum(o["status"] == 500 for o in out), "500s")
