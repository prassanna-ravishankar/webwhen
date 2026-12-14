"""Tests for the contract tools, on synthetic contracts only."""

import copy
import json
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE.parent))

import diff  # noqa: E402
import probe  # noqa: E402

BASE = {
    "routes": [
        {
            "method": "GET",
            "path": "/api/v1/things/{thing_id}",
            "kind": "api",
            "auth": "user",
            "rate_limit": [],
            "raises": [404],
            "response": {"class": "JSONResponse", "status": 200},
        },
        {
            "method": "POST",
            "path": "/public/signup",
            "kind": "api",
            "auth": "none",
            "rate_limit": [{"limit": "5 per 1 minute", "key": "get_remote_address"}],
            "raises": [409],
            "response": {"class": "JSONResponse", "status": 200},
        },
    ],
    "openapi": {
        "paths": {
            "/api/v1/things/{thing_id}": {
                "get": {
                    "parameters": [
                        {
                            "in": "path",
                            "name": "thing_id",
                            "required": True,
                            "schema": {"type": "string", "title": "Thing Id"},
                        }
                    ],
                    "responses": {
                        "200": {
                            "content": {
                                "application/json": {
                                    "schema": {"$ref": "#/components/schemas/Thing"}
                                }
                            }
                        }
                    },
                }
            }
        },
        "components": {
            "schemas": {
                "Thing": {
                    "type": "object",
                    "title": "Thing",
                    "properties": {"name": {"type": "string"}},
                    "required": ["name"],
                }
            }
        },
    },
    "probes": {
        "GET /api/v1/things/{thing_id} [no token]": {
            "status": 401,
            "media": "application/json",
            "headers": {},
            "body": {"detail": "str"},
            "error": "Not authenticated",
        },
    },
}


def differences(candidate):
    return {where for where, _, _ in diff.compare(BASE, candidate)[0]}


def test_identical_contracts_have_no_differences():
    assert diff.compare(BASE, copy.deepcopy(BASE)) == ([], [])


def test_route_removed_and_auth_changed():
    c = copy.deepcopy(BASE)
    c["routes"][0]["auth"] = "none"
    del c["routes"][1]
    assert differences(c) == {
        "routes GET /api/v1/things/{thing_id} auth",
        "routes POST /public/signup",
    }


def test_schema_change_behind_a_ref_is_found_and_titles_are_ignored():
    c = copy.deepcopy(BASE)
    c["openapi"]["components"]["schemas"]["Thing"]["title"] = "Renamed"
    assert differences(c) == set()
    c["openapi"]["components"]["schemas"]["Thing"]["required"] = []
    assert differences(c) == {
        "openapi GET /api/v1/things/{thing_id} responses.200.application/json.schema.required"
    }


def test_probe_status_and_error_text():
    c = copy.deepcopy(BASE)
    c["probes"]["GET /api/v1/things/{thing_id} [no token]"].update(status=403, error="Forbidden")
    found = differences(c)
    assert found == {
        "probes GET /api/v1/things/{thing_id} [no token] status",
        "probes GET /api/v1/things/{thing_id} [no token] error",
    }


def test_sections_missing_on_one_side_are_skipped_not_failed():
    only_probes = {"probes": copy.deepcopy(BASE["probes"])}
    assert diff.compare(BASE, only_probes) == ([], ["routes", "openapi"])


def test_cli_exit_status_and_accepted_differences(tmp_path):
    c = copy.deepcopy(BASE)
    c["routes"][0]["raises"] = [404, 410]
    (tmp_path / "base.json").write_text(json.dumps(BASE))
    (tmp_path / "cand.json").write_text(json.dumps(c))
    run = [
        sys.executable,
        str(HERE.parent / "diff.py"),
        "--baseline",
        str(tmp_path / "base.json"),
        "--candidate",
        str(tmp_path / "cand.json"),
    ]
    assert subprocess.run(run, capture_output=True).returncode == 1
    (tmp_path / "accept.json").write_text(
        json.dumps({"routes GET /api/v1/things/{thing_id} raises": "410 for deleted things"})
    )
    done = subprocess.run(
        run + ["--accept", str(tmp_path / "accept.json")], capture_output=True, text=True
    )
    assert done.returncode == 0
    assert "[accepted: 410 for deleted things]" in done.stdout


def test_probe_fills_path_parameters_with_synthetic_values():
    assert probe.fill("/api/v1/tasks/{task_id}/fork") == f"/api/v1/tasks/{probe.SYNTHETIC_ID}/fork"
    assert probe.fill("/static/{path:path}") == "/static/contract-probe.txt"
    assert probe.fill("/x/{email}") == "/x/probe@example.test"


def test_probe_keeps_shapes_and_error_text_not_values():
    seen = probe.observe(
        200,
        {"content-type": "application/json"},
        json.dumps({"name": "Zoë", "items": [{"n": 1}], "gone": None}).encode(),
    )
    assert seen["body"] == {"gone": "null", "items": [{"n": "int"}], "name": "str"}
    assert "Zoë" not in json.dumps(seen)
    error = probe.observe(
        422,
        {"content-type": "application/json"},
        json.dumps(
            {"detail": [{"type": "missing", "loc": ["body", "email"], "input": "secret"}]}
        ).encode(),
    )
    assert error["error"] == {"type": "missing", "loc": ["body", "email"]}
    assert "secret" not in json.dumps(error)


def test_local_probes_refuse_a_remote_host():
    with pytest.raises(SystemExit, match="refusing"):
        probe.probe(BASE, "https://api.example.test", local=True)


def test_one_accept_pattern_covers_a_route_move_across_sections():
    c = copy.deepcopy(BASE)
    moved = "/api/v1/stuff/{thing_id}"
    c["routes"][0]["path"] = moved
    c["openapi"]["paths"] = {moved: c["openapi"]["paths"].pop("/api/v1/things/{thing_id}")}
    c["probes"] = {
        f"GET {moved} [no token]": c["probes"].pop("GET /api/v1/things/{thing_id} [no token]")
    }
    found = [where for where, _, _ in diff.compare(BASE, c)[0]]
    assert len(found) == 6
    assert all(diff.accepts("*GET /api/v1/*/{thing_id}*", where) for where in found)
    assert not diff.accepts("*GET /api/v1/*/{thing_id}*", "routes POST /public/signup")
