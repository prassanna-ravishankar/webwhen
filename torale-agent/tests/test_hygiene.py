"""Weekly memory hygiene: which watch memories go, and the guards around planning."""

from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from pydantic_ai.messages import ModelMessage, ModelResponse, ToolCallPart
from pydantic_ai.models.function import AgentInfo, FunctionModel

import hygiene
from agent import ConsolidationDeps, create_consolidation_agent
from models import Summary
from hygiene import (
    DATED_GUARD_SINCE,
    MAX_SUMMARIES,
    MEMORY_CAP,
    ConsolidationError,
    Plan,
    RosterError,
    apply_hygiene,
    check_summaries,
    is_instruction,
    steering,
    plan_hygiene,
    plan_watch,
)

KNOWN = "Hypebeast drop section provides structured schedules for upcoming streetwear collection releases."
REPEAT = "Hypebeast drop section provides launch information for upcoming streetwear collections."


def memory(text: str, n: int, **extra) -> dict:
    """Memory n, stored n minutes after the dated guard went live."""
    created = (DATED_GUARD_SINCE + timedelta(minutes=n)).isoformat()
    return {"id": f"m{n}", "memory": text, "created_at": created} | extra


def removed(plan: Plan) -> dict[str, str]:
    return {m["id"]: m["rule"] for m in plan.removals}


def test_dated_status_goes_and_patterns_stay():
    plan = Plan()

    kept = plan_watch(
        [
            memory("Silver dipped below $40 in late November 2026.", 1),
            memory("The Steam Summer Sale usually starts in late June.", 2),
        ],
        plan,
    )

    assert removed(plan) == {"m1": "dated"}
    assert kept == 1


def test_dated_memories_from_before_the_guard_were_reviewed_and_stay():
    older = memory("Search results for tour dates surface 2017 articles.", 1)
    older["created_at"] = "2026-11-20T08:00:00-08:00"
    plan = Plan()

    plan_watch([older], plan)

    assert removed(plan) == {}


def test_a_newer_repeat_goes_and_the_oldest_stays():
    plan = Plan()

    plan_watch([memory(REPEAT, 2), memory(KNOWN, 1)], plan)

    assert removed(plan) == {"m2": "repeat"}


def test_a_repeat_naming_a_new_source_stays():
    plan = Plan()

    plan_watch(
        [
            memory(KNOWN, 1),
            memory(
                "Hypebeast and Highsnobiety drop sections provide schedules for upcoming streetwear collection releases.",
                2,
            ),
        ],
        plan,
    )

    assert removed(plan) == {}


def test_a_repeat_starting_with_a_different_source_stays():
    plan = Plan()

    plan_watch(
        [memory(KNOWN, 1), memory(KNOWN.replace("Hypebeast", "Highsnobiety"), 2)], plan
    )

    assert removed(plan) == {}


def test_over_the_cap_sourceless_memories_go_first_then_the_oldest():
    sourced = [
        memory(f"Source number {n} is on site{n}.example.com", n) for n in range(1, 81)
    ]
    sourceless = [
        memory("quiet weeks are common", 81),
        memory("prices barely move overnight", 82),
    ]
    plan = Plan()

    kept = plan_watch(sourced + sourceless, plan)

    assert kept == MEMORY_CAP
    assert removed(plan) == {"m81": "cap", "m82": "cap"}


def test_over_the_cap_with_every_memory_sourced_the_oldest_go():
    plan = Plan()

    plan_watch(
        [memory(f"Source {n} is on site{n}.example.com", n) for n in range(1, 83)], plan
    )

    assert removed(plan) == {"m1": "cap", "m2": "cap"}


def fake_mem0(apps: dict[str, list[dict]], watches: dict[tuple[str, str], list[dict]]):
    """A mem0 client whose entities are the app ids and whose get_all serves the filters."""

    async def get_all(filters, page, page_size):
        if "app_id" in filters:
            return {"results": apps[filters["app_id"]]}
        user, app = (
            f[k] for f, k in zip(filters["AND"], ("user_id", "app_id"), strict=True)
        )
        return {"results": watches.get((user, app), [])}

    entities = MagicMock()
    entities.json.return_value = {
        "results": [
            {"name": a, "type": "app"} for a in [*apps, *(a for _, a in watches)]
        ]
        + [{"name": "webwhen-system", "type": "app"}, {"name": "u1", "type": "user"}],
        "next": None,
    }
    return SimpleNamespace(
        get_all=AsyncMock(side_effect=get_all),
        async_client=SimpleNamespace(get=AsyncMock(return_value=entities)),
        batch_delete=AsyncMock(return_value={"message": "ok"}),
    )


@pytest.mark.asyncio
async def test_memories_of_watches_not_in_the_roster_go_and_shared_memory_is_untouched():
    mem0 = fake_mem0(
        apps={
            "deleted-watch": [
                memory("A pattern from a deleted watch.", 1, user_id="u1")
            ]
        },
        watches={
            ("u1", "w1"): [memory(KNOWN, 2), memory("Palace drops on Fridays.", 3)]
        },
    )

    plan = await plan_hygiene(mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"])

    assert plan["counts"] == {"gone": 1}
    assert [m["id"] for m in plan["removals"]] == ["m1"]
    assert plan["kept"] == 2
    queried = [c.kwargs["filters"] for c in mem0.get_all.await_args_list]
    assert {"app_id": "webwhen-system"} not in queried


@pytest.mark.parametrize(
    ("roster_size", "previous"),
    [(0, 0), (4, 10)],
    ids=["empty roster", "roster under half of last run's"],
)
@pytest.mark.asyncio
async def test_a_missing_or_shrunk_roster_plans_nothing(roster_size, previous):
    mem0 = fake_mem0(apps={}, watches={})
    roster = [{"task_id": f"w{n}", "user_id": "u1"} for n in range(roster_size)]

    with pytest.raises(RosterError):
        await plan_hygiene(mem0, roster, previous, ["u1"])

    mem0.get_all.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_foreign_roster_that_would_mostly_remove_unknown_watches_plans_nothing():
    """Staging shares prod's mem0 project: its roster sees prod's watches as deleted."""
    mem0 = fake_mem0(
        apps={
            "prod-watch": [
                memory(f"Prod pattern {n}.", n, user_id="u1") for n in range(1, 4)
            ]
        },
        watches={("u1", "staging-watch"): [memory("A staging pattern.", 5)]},
    )

    with pytest.raises(RosterError):
        await plan_hygiene(
            mem0, [{"task_id": "staging-watch", "user_id": "u1"}], 0, ["u1"]
        )


@pytest.mark.asyncio
async def test_memories_of_another_environments_users_are_never_gone():
    """Staging shares prod's mem0 project; its users are not in prod's user list."""
    mem0 = fake_mem0(
        apps={
            "staging-watch": [memory("A staging pattern.", 1, user_id="staging-user")]
        },
        watches={("u1", "w1"): [memory(KNOWN, 2)]},
    )

    plan = await plan_hygiene(mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"])

    assert plan["removals"] == []


@pytest.mark.asyncio
async def test_a_watch_with_more_memories_than_one_page_stops_the_plan(monkeypatch):
    monkeypatch.setattr(hygiene, "PAGE_SIZE", 1)
    mem0 = fake_mem0(apps={}, watches={})
    mem0.get_all = AsyncMock(
        return_value={"results": [memory(KNOWN, 1)], "next": "page 2"}
    )

    with pytest.raises(RuntimeError, match="PAGE_SIZE"):
        await plan_hygiene(mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"])


@pytest.mark.asyncio
async def test_apply_deletes_exactly_the_given_ids_in_batches(monkeypatch):
    monkeypatch.setattr(hygiene, "DELETE_BATCH", 2)
    mem0 = fake_mem0(apps={}, watches={})

    result = await apply_hygiene(mem0, ["a", "b", "c", "a"])

    assert result == {"deleted": 3}
    batches = [c.args[0] for c in mem0.batch_delete.await_args_list]
    assert batches == [[{"memory_id": "a"}, {"memory_id": "b"}], [{"memory_id": "c"}]]


@pytest.mark.asyncio
async def test_a_dropped_connection_on_a_listing_is_retried(monkeypatch):
    monkeypatch.setattr(hygiene, "RETRY_DELAY", 0)
    mem0 = fake_mem0(apps={}, watches={("u1", "w1"): [memory(KNOWN, 1)]})
    listing = mem0.get_all.side_effect
    failures = [hygiene.NetworkError("dropped", "NET_001")]

    async def flaky(**kwargs):
        if failures:
            raise failures.pop()
        return await listing(**kwargs)

    mem0.get_all = AsyncMock(side_effect=flaky)

    plan = await plan_hygiene(mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"])

    assert plan["kept"] == 1
    assert mem0.get_all.await_count == 2


@pytest.mark.asyncio
async def test_a_listing_that_keeps_failing_ends_the_plan(monkeypatch):
    monkeypatch.setattr(hygiene, "RETRY_DELAY", 0)
    mem0 = fake_mem0(apps={}, watches={})
    mem0.get_all = AsyncMock(side_effect=hygiene.NetworkError("down", "NET_001"))

    with pytest.raises(hygiene.NetworkError):
        await plan_hygiene(mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"])

    assert mem0.get_all.await_count == hygiene.LIST_ATTEMPTS


def over_cap_watch() -> list[dict]:
    """82 memories: 80 sourced and two sourceless, so two are over the cap."""
    return [
        memory(f"Source number {n} is on site{n}.example.com", n) for n in range(1, 81)
    ] + [
        memory("quiet weeks are common", 81),
        memory("prices barely move overnight", 82),
    ]


@pytest.mark.asyncio
async def test_an_over_cap_watch_is_consolidated_into_summaries():
    mem0 = fake_mem0(apps={}, watches={("u1", "w1"): over_cap_watch()})
    seen = {}

    async def consolidator(notes, staying):
        seen["notes"], seen["staying"] = notes, staying
        sites = ", ".join(f"site{n}.example.com" for n in range(1, MAX_SUMMARIES + 1))
        return [
            Summary(
                text=f"Source {sites}; quiet weeks are common.",
                carries=list(range(3, MAX_SUMMARIES + 3)),
            )
        ]

    result = await plan_hygiene(
        mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"], consolidator
    )

    # Two over the cap plus MAX_SUMMARIES more: the sourceless pair, then the oldest.
    assert len(seen["notes"]) == 2 + MAX_SUMMARIES
    assert seen["notes"][:2] == [
        "quiet weeks are common",
        "prices barely move overnight",
    ]
    assert len(seen["staying"]) == 82 - 2 - MAX_SUMMARIES
    assert result["counts"] == {"consolidate": 2 + MAX_SUMMARIES}
    assert result["kept"] == 82 - 2 - MAX_SUMMARIES + 1
    [consolidation] = result["consolidations"]
    assert consolidation["user_id"] == "u1" and consolidation["app_id"] == "w1"
    assert consolidation["original_ids"] == ["m81", "m82"] + [
        f"m{n}" for n in range(1, MAX_SUMMARIES + 1)
    ]
    assert consolidation["summaries"][0].startswith("Source site1.example.com")
    assert result["consolidate_failed"] == []


@pytest.mark.asyncio
async def test_a_failed_or_invalid_consolidation_leaves_the_watch_to_the_cap_rule():
    mem0 = fake_mem0(apps={}, watches={("u1", "w1"): over_cap_watch()})

    async def invents(notes, staying):
        return [Summary(text="Quiet weeks are common, says Reuters.")]

    result = await plan_hygiene(
        mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"], invents
    )

    assert result["counts"] == {"cap": 2}
    assert result["kept"] == MEMORY_CAP
    assert result["consolidations"] == []
    [failure] = result["consolidate_failed"]
    assert failure["app_id"] == "w1" and "Reuters" in failure["reason"]


@pytest.mark.asyncio
async def test_a_watch_under_the_cap_makes_no_model_call():
    mem0 = fake_mem0(apps={}, watches={("u1", "w1"): [memory(KNOWN, 1)]})
    consolidator = AsyncMock()

    result = await plan_hygiene(
        mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"], consolidator
    )

    consolidator.assert_not_awaited()
    assert result["consolidations"] == []


NOTES = [
    "User indicates no notification is needed unless a breakthrough tool launch occurs.",
    "Oracle earnings calls follow the release on the same or the next day.",
    "Hacker News threads debate orchestration patterns at length.",
]


@pytest.mark.parametrize(
    "note",
    [
        "User recommends checking Zacks before earnings.",
        "User wants alerts only for major launches.",
        "Results go stale fast, so browse recent threads directly.",
        "Earnings dates are announced about a week ahead.",
        "Oracle typically reports earnings in the second week of March.",
        "Search Reuters and Bloomberg for filings.",
        "Filings land on example.com first.",
        "Hypebeast drop section provides launch information.",
        "Security researchers from Snyk and Kaspersky are primary sources for disclosures.",
        "D.A. Davidson and Scotiabank are key firms to monitor for rating shifts.",
        "Oracle's Q3 earnings are a major event that requires immediate monitoring.",
        "Earnings guidance needs close attention.",
    ],
)
def test_user_wishes_cadence_sources_alerting_and_timing_are_instructions(note):
    assert is_instruction(note)


def test_facts_and_observations_are_not_instructions():
    assert not is_instruction("Oracle has over $100B net debt.")
    assert not is_instruction(NOTES[2])


def test_every_instruction_note_must_be_carried_and_facts_may_go():
    carried = [
        Summary(
            text="No notification unless a breakthrough tool launch occurs; "
            "Oracle earnings calls follow the release the same or next day.",
            carries=[1, 2],
        )
    ]
    assert check_summaries(carried, NOTES, []) == [carried[0].text]

    with pytest.raises(ConsolidationError, match=r"not carried: \[2\]"):
        check_summaries(
            [
                Summary(
                    text="No notification unless a breakthrough tool launch occurs.",
                    carries=[1, 2],
                )
            ],
            NOTES,
            [],
        )


def test_a_claimed_instruction_must_keep_enough_of_its_words():
    with pytest.raises(ConsolidationError, match=r"not carried: \[1\]"):
        check_summaries(
            [
                Summary(
                    text="Oracle earnings calls follow the release the same or next day.",
                    carries=[1, 2],
                )
            ],
            NOTES,
            [],
        )


@pytest.mark.parametrize(
    "summary",
    [
        "GuruFocus covers Oracle earnings calls the same or next day.",
        "Oracle earnings calls follow the release within 2 days.",
        "Oracle earnings calls are listed on gurufocus.com the same or next day.",
    ],
)
def test_summaries_may_name_nothing_the_notes_do_not(summary):
    with pytest.raises(ConsolidationError, match="names what no note does"):
        check_summaries([Summary(text=summary, carries=[2])], NOTES[1:], [])


def test_a_carried_instruction_keeps_its_names():
    notes = [
        "User states that news about key partners such as OpenAI is the main catalyst.",
        "User notes that future catalysts matter.",
    ]
    with pytest.raises(ConsolidationError, match=r"note 1 needs \['openai'\]"):
        check_summaries(
            [
                Summary(
                    text="News about key partners is the main catalyst; future "
                    "catalysts matter.",
                    carries=[1, 2],
                )
            ],
            notes,
            [],
        )
    # "Future" leads a sentence but is written in lowercase too: not a name.
    text = "News about key partners such as OpenAI is the main catalyst. Future catalysts matter."
    assert check_summaries([Summary(text=text, carries=[1, 2])], notes, []) == [text]


def test_directive_openers_are_not_names_to_keep():
    text = "Check sec.gov for weekly filings."
    assert check_summaries(
        [Summary(text=text, carries=[1])], ["Use sec.gov for weekly filings."], []
    ) == [text]


def test_a_carried_instruction_keeps_its_domains():
    notes = ["Check sec.gov and example.com for filings weekly."]
    with pytest.raises(ConsolidationError, match=r"not carried: \[1\]"):
        check_summaries(
            [Summary(text="Check sec.gov for filings weekly.", carries=[1])], notes, []
        )


def test_a_dropped_repeat_carries_only_what_the_staying_note_says():
    notes = [KNOWN, "User wants notifications only for major launches."]
    with pytest.raises(ConsolidationError, match=r"not carried: \[2\]"):
        check_summaries(
            [
                Summary(text=KNOWN, carries=[1, 2]),
                Summary(text="Watch major launches closely."),
            ],
            notes,
            [REPEAT],
        )


@pytest.mark.parametrize(
    "text",
    [
        "Conduct checks on Oracle earnings calls the same or next day.",
        "Pre-earnings: Oracle earnings calls follow the release the same or next day.",
    ],
)
def test_ordinary_words_opening_a_sentence_need_no_grounding(text):
    assert check_summaries([Summary(text=text, carries=[1])], NOTES[1:2], []) == [text]


def test_parts_of_a_hyphenated_note_word_are_grounded():
    notes = ["User recommends tracking GPT-5 and Qwen-AgentWorld releases weekly."]
    text = "Track GPT 5 and Qwen AgentWorld releases weekly."
    assert check_summaries([Summary(text=text, carries=[1])], notes, []) == [text]


def test_a_camel_case_name_opening_a_sentence_still_needs_grounding():
    with pytest.raises(ConsolidationError, match="GuruFocus"):
        check_summaries(
            [
                Summary(
                    text="GuruFocus: Oracle calls the same or next day.", carries=[1]
                )
            ],
            NOTES[1:2],
            [],
        )


def test_a_dated_summary_is_refused_naming_the_dated_phrase():
    with pytest.raises(ConsolidationError, match="remove '2026'"):
        check_summaries(
            [Summary(text="Key sources for March 2026 incidents include Reco.")],
            ["Key sources for March 2026 incidents include Reco."],
            [],
        )


@pytest.mark.parametrize(
    "text",
    [
        "Flowise was exploited through CVE-2025-59528.",
        "Pin the OpenClaw v2026.3 release notes.",
        "DeepSeek V3.2 ships open weights.",
    ],
)
def test_a_year_inside_an_identifier_is_not_a_date(text):
    assert not hygiene._dated_phrase(text)


@pytest.mark.parametrize(
    "text",
    [
        "User wants announcements during 2026-2027.",
        "Release expected in mid-2026.",
        "Release announced on 2026-12-02.",
    ],
)
def test_a_year_in_a_calendar_phrase_is_still_a_date(text):
    assert hygiene._dated_phrase(text)


DATED_SOURCES = [
    "Key sources for March 2026 AI agent security incidents include Snyk, Kodem and "
    "Kaspersky.",
    "User wants alerts only for actively exploited flaws.",
]


def test_a_dated_instruction_needs_its_names_in_some_summary_but_not_its_words():
    assert steering(DATED_SOURCES) == ([2], ["Kaspersky", "Kodem", "Snyk"])
    alerts = Summary(text="Alert only for actively exploited flaws.", carries=[2])
    sources = Summary(text="Snyk, Kodem and Kaspersky disclose agent flaws.")
    assert check_summaries([alerts, sources], DATED_SOURCES, []) == [
        alerts.text,
        sources.text,
    ]
    with pytest.raises(
        ConsolidationError, match=r"missing from every summary: \['Kaspersky'\]"
    ):
        check_summaries(
            [alerts, Summary(text="Snyk and Kodem disclose agent flaws.")],
            DATED_SOURCES,
            [],
        )


@pytest.mark.asyncio
async def test_a_provider_error_is_not_remembered_as_a_failure():
    mem0 = fake_mem0(apps={}, watches={("u1", "w1"): over_cap_watch()})
    consolidator = AsyncMock(side_effect=RuntimeError("503 from the model"))

    result = await plan_hygiene(
        mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"], consolidator
    )

    [failure] = result["consolidate_failed"]
    assert "notes" not in failure


def test_a_dated_notes_name_kept_by_a_staying_note_counts():
    staying = ["Snyk, Kodem and Kaspersky disclose agent security flaws."]
    alerts = Summary(text="Alert only for actively exploited flaws.", carries=[2])
    repeat = Summary(text="Snyk, Kodem and Kaspersky disclose agent security flaws.")
    assert check_summaries([alerts, repeat], DATED_SOURCES, staying) == [alerts.text]


@pytest.mark.asyncio
async def test_a_watch_that_failed_on_the_same_notes_is_not_sent_again():
    mem0 = fake_mem0(apps={}, watches={("u1", "w1"): over_cap_watch()})
    consolidator = AsyncMock(side_effect=ConsolidationError("no summaries left"))

    first = await plan_hygiene(
        mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"], consolidator
    )
    second = await plan_hygiene(
        mem0,
        [{"task_id": "w1", "user_id": "u1"}],
        1,
        ["u1"],
        consolidator,
        first["consolidate_failed"],
    )

    assert consolidator.await_count == 1
    [failure] = second["consolidate_failed"]
    assert failure["reason"] == "unchanged since its last failure"
    assert failure["notes"] == first["consolidate_failed"][0]["notes"]
    assert second["counts"] == {"cap": 2}


def test_an_undated_timing_rule_keeps_its_month():
    notes = ["Oracle typically reports Q3 earnings in the second week of March."]
    with pytest.raises(ConsolidationError, match="march"):
        check_summaries(
            [
                Summary(
                    text="Oracle typically reports Q3 earnings in the second week.",
                    carries=[1],
                )
            ],
            notes,
            [],
        )


def test_dated_notes_require_their_sources_not_their_acronyms_or_ids():
    notes = [
        "Key sources for March 2026 AI agent security incidents include OpenClawRadar, "
        "Orchesis.ai, and specialized threat intelligence newsletters.",
        "Flowise, an open-source AI agent platform, was actively exploited in April 2026 "
        "for a CVSS 10.0 code injection vulnerability (CVE-2025-59528), leading to RCE "
        "and the need to monitor all AI agent platforms.",
        "Snyk and Kodem are primary sources for March 2026 disclosures.",
    ]
    assert steering(notes) == ([], ["Kodem", "OpenClawRadar", "orchesis.ai", "Snyk"])


@pytest.mark.parametrize(
    ("note", "names"),
    [
        ("Reuters publishes technology news as of March 2026.", ["Reuters"]),
        ("Key sources for March 2026 include CNBC and BBC.", ["BBC", "CNBC"]),
        (
            "Key sources for March 2026 include Orchesis.ai, Snyk and Kodem.",
            ["Kodem", "orchesis.ai", "Snyk"],
        ),
        ("As of March 2026, check Reuters for technology news.", ["Reuters"]),
        ("As of March 2026, Reuters and BBC remain key sources.", ["BBC", "Reuters"]),
    ],
)
def test_dated_notes_require_publishing_subjects_and_uppercase_sources(note, names):
    assert steering([note]) == ([], names)


@pytest.mark.parametrize(
    "note",
    [
        "Monitoring insecure defaults via search tools like Shodan is essential.",
        "Tracking release feeds daily catches drops.",
        "Alerting on exploited flaws only keeps noise down.",
    ],
)
def test_instruction_verbs_match_on_their_stem(note):
    assert is_instruction(note)


def test_model_ids_stay_whole_and_generic_acronyms_are_not_required():
    note = (
        "User states that llm\u2011stats.com and ai-tldr.dev track releases such as "
        "Qwen3.8-2.4T-A95B, LFM2.5-VL-3B and API\u2011only GPT-5.6 previews."
    )
    carry, _ = steering([note])
    assert carry == [1]
    with pytest.raises(ConsolidationError, match=r"needs \['lfm2\.5-vl-3b'\]"):
        check_summaries(
            [
                Summary(
                    text="llm-stats.com and ai-tldr.dev track releases such as "
                    "Qwen3.8-2.4T-A95B and GPT-5.6.",
                    carries=[1],
                )
            ],
            [note],
            [],
        )
    text = (
        "llm-stats.com and ai-tldr.dev track releases such as Qwen3.8-2.4T-A95B, "
        "LFM2.5-VL-3B and GPT-5.6."
    )
    assert check_summaries([Summary(text=text, carries=[1])], [note], []) == [text]


def test_plain_sentence_openers_are_not_names():
    text = "Track Oracle earnings calls; expect them the same or next day."
    assert check_summaries([Summary(text=text, carries=[1])], NOTES[1:2], []) == [text]


def test_summaries_that_repeat_a_staying_note_are_dropped():
    notes = [KNOWN, "Check site1.example.com on Fridays."]
    assert check_summaries(
        [
            Summary(text=KNOWN, carries=[1]),
            Summary(text="Check site1.example.com on Fridays.", carries=[2]),
        ],
        notes,
        [REPEAT],
    ) == ["Check site1.example.com on Fridays."]


@pytest.mark.parametrize(
    ("summaries", "match"),
    [
        (["one"] * (MAX_SUMMARIES + 1), "at most"),
        (["x" * 801], "split it into two summaries"),
        (["As of December 2, 2026, the price is $5 on site1.example.com."], "dated"),
        (["", "  "], "no summaries"),
    ],
)
def test_invalid_summaries_are_refused(summaries, match):
    with pytest.raises(ConsolidationError, match=match):
        check_summaries(
            [Summary(text=t) for t in summaries],
            ["site1.example.com posts, as of December 2, 2026, $5 x"],
            [],
        )


def mem0_with_adds(stored: list[dict], statuses=("SUCCEEDED",)):
    """A mem0 whose add stores into `stored` and whose events report statuses in turn."""
    mem0 = fake_mem0(apps={}, watches={})

    async def get_all(filters, page, page_size):
        return {"results": list(stored)}

    async def add(messages, **kwargs):
        stored.append(
            {"id": f"s{len(stored)}", "memory": messages[0]["content"]}
            | {"metadata": kwargs["metadata"]}
        )
        return {"event_id": f"e{len(stored)}", "status": "PENDING"}

    events = iter(statuses)

    async def get(path, params=None):
        response = MagicMock()
        response.json.return_value = {"status": next(events, "SUCCEEDED")}
        return response

    async def batch_delete(items):
        ids = {i["memory_id"] for i in items}
        stored[:] = [m for m in stored if m["id"] not in ids]

    mem0.get_all = AsyncMock(side_effect=get_all)
    mem0.add = AsyncMock(side_effect=add)
    mem0.async_client = SimpleNamespace(get=AsyncMock(side_effect=get))
    mem0.batch_delete = AsyncMock(side_effect=batch_delete)
    return mem0


CONSOLIDATION = {
    "user_id": "u1",
    "app_id": "w1",
    "original_ids": ["o1", "o2"],
    "summaries": ["first summary", "second summary"],
}


@pytest.mark.asyncio
async def test_a_consolidation_adds_every_summary_before_deleting_the_originals(
    monkeypatch,
):
    monkeypatch.setattr(hygiene, "EVENT_POLL_DELAY", 0)
    stored = [{"id": "o1", "memory": "a"}, {"id": "o2", "memory": "b"}]
    mem0 = mem0_with_adds(stored, statuses=("RUNNING", "SUCCEEDED", "SUCCEEDED"))

    result = await apply_hygiene(mem0, ["g1"], [CONSOLIDATION], run_id=7)

    assert [m["memory"] for m in stored] == ["first summary", "second summary"]
    assert all(m["metadata"] == {"consolidated_in_run": "7"} for m in stored)
    assert mem0.add.await_args.kwargs["infer"] is False
    assert result == {"deleted": 3, "consolidated": 1, "consolidate_failed": []}


@pytest.mark.asyncio
async def test_a_failed_summary_add_removes_the_added_ones_and_keeps_the_originals(
    monkeypatch,
):
    monkeypatch.setattr(hygiene, "EVENT_POLL_DELAY", 0)
    stored = [{"id": "o1", "memory": "a"}, {"id": "o2", "memory": "b"}]
    mem0 = mem0_with_adds(stored, statuses=("SUCCEEDED", "FAILED"))

    result = await apply_hygiene(mem0, [], [CONSOLIDATION], run_id=7)

    assert [m["id"] for m in stored] == ["o1", "o2"]
    assert result["consolidated"] == 0
    assert "failed" in result["consolidate_failed"][0]["reason"]


@pytest.mark.asyncio
async def test_a_repeated_apply_never_adds_again_and_finishes_deleting_originals():
    stored = [
        {"id": "o2", "memory": "b"},
        {
            "id": "s1",
            "memory": "first summary",
            "metadata": {"consolidated_in_run": "7"},
        },
        {
            "id": "s2",
            "memory": "second summary",
            "metadata": {"consolidated_in_run": "7"},
        },
    ]
    mem0 = mem0_with_adds(stored)

    result = await apply_hygiene(mem0, [], [CONSOLIDATION], run_id=7)

    mem0.add.assert_not_awaited()
    assert [m["id"] for m in stored] == ["s1", "s2"]
    assert result == {"deleted": 1, "consolidated": 1, "consolidate_failed": []}


@pytest.mark.asyncio
async def test_a_repeated_apply_after_a_partial_add_changes_nothing():
    stored = [
        {"id": "o1", "memory": "a"},
        {
            "id": "s1",
            "memory": "first summary",
            "metadata": {"consolidated_in_run": "7"},
        },
    ]
    mem0 = mem0_with_adds(stored)

    result = await apply_hygiene(mem0, [], [CONSOLIDATION], run_id=7)

    mem0.add.assert_not_awaited()
    assert [m["id"] for m in stored] == ["o1", "s1"]
    assert result["consolidated"] == 0


@pytest.mark.asyncio
async def test_a_replayed_consolidation_whose_originals_are_gone_adds_nothing():
    stored = [{"id": "o1", "memory": "a"}]
    mem0 = mem0_with_adds(stored)

    result = await apply_hygiene(mem0, [], [CONSOLIDATION], run_id=7)

    mem0.add.assert_not_awaited()
    assert [m["id"] for m in stored] == ["o1"]
    assert "no longer stored" in result["consolidate_failed"][0]["reason"]


@pytest.mark.asyncio
async def test_an_add_answered_at_once_is_counted_without_waiting_for_an_event():
    stored = [{"id": "o1", "memory": "a"}, {"id": "o2", "memory": "b"}]
    mem0 = mem0_with_adds(stored)
    add = mem0.add.side_effect

    async def answered_at_once(messages, **kwargs):
        await add(messages, **kwargs)
        return {"results": [{"id": "new", "event": "ADD"}]}

    mem0.add.side_effect = answered_at_once

    result = await apply_hygiene(mem0, [], [CONSOLIDATION], run_id=7)

    mem0.async_client.get.assert_not_awaited()
    assert result == {"deleted": 2, "consolidated": 1, "consolidate_failed": []}


@pytest.mark.asyncio
async def test_a_consolidation_answer_that_drops_an_instruction_is_sent_back_once():
    first = {
        "text": "Oracle earnings calls follow the release the same or next day.",
        "carries": [2],
    }
    second = {
        "text": "No notification unless a breakthrough tool launch occurs; earnings "
        "Oracle calls follow the release the same or next day.",
        "carries": [1, 2],
    }
    answers = iter([[first], [second]])
    calls = []

    def model(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        calls.append(messages)
        tool = info.output_tools[0]
        return ModelResponse(
            parts=[ToolCallPart(tool.name, {"summaries": next(answers)})]
        )

    agent = create_consolidation_agent()
    with agent.override(model=FunctionModel(model)):
        result = await agent.run(
            "notes", deps=ConsolidationDeps(notes=NOTES, staying=[])
        )

    assert result.output.summaries[0].text == second["text"]
    assert len(calls) == 2
    assert "not carried: [1]" in str(calls[1][-1])
