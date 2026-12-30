"""A cut-off export is refused, never loaded."""

import gzip
import json

import pytest

from migrate import read_export

LINES = [
    {"meta": {"snapshot_at": "2026-12-14T00:00:00+00:00"}},
    {"table": "reserved_usernames", "columns": {"username": "varchar"}},
    {"table": "reserved_usernames", "row": {"username": "admin"}},
    {"table": "reserved_usernames", "row": {"username": "root"}},
    {"end": {"rows": {"reserved_usernames": 2}}},
]


def _write(path, lines):
    path.write_text("".join(json.dumps(x) + "\n" for x in lines))
    return path


def test_complete_export_reads(tmp_path):
    export = read_export(_write(tmp_path / "ok.jsonl", LINES))
    assert len(export.rows["reserved_usernames"]) == 2


def test_missing_end_line_is_refused(tmp_path):
    with pytest.raises(SystemExit, match="no end line"):
        read_export(_write(tmp_path / "cut.jsonl", LINES[:-1]))


def test_row_lost_before_the_end_line_is_refused(tmp_path):
    with pytest.raises(SystemExit, match="incomplete"):
        read_export(_write(tmp_path / "short.jsonl", LINES[:2] + LINES[3:]))


def test_gzip_export_reads(tmp_path):
    path = tmp_path / "ok.jsonl.gz"
    path.write_bytes(gzip.compress("".join(json.dumps(x) + "\n" for x in LINES).encode()))
    assert len(read_export(path).rows["reserved_usernames"]) == 2


def test_cut_gzip_stream_is_refused(tmp_path):
    whole = gzip.compress("".join(json.dumps(x) + "\n" for x in LINES).encode())
    path = tmp_path / "cut.jsonl.gz"
    path.write_bytes(whole[: len(whole) // 2])
    with pytest.raises(SystemExit, match="incomplete"):
        read_export(path)
