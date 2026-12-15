// The stale-state sequences (plan section 4, cases 1-6) and the seeded case.
// Each is a run sequence on one synthetic watch. The web is scripted
// (FakeWeb), so only the memory design and the model vary. The failure each
// one targets is acting on earlier turns instead of the state webwhen injects.
// Entities are fictional; nothing here is a real watch.
import type { RunState } from "../src/agent/prompt";
import type { FakeWeb } from "./entry";

export interface Expect {
  /** Must the run notify? Omit when either answer is acceptable. */
  notify?: boolean;
  /** If it notifies, the notification must not contain this (a stale claim). */
  notMention?: string;
}

export interface SeqStep {
  /** Days since the sequence started. */
  day: number;
  web: FakeWeb;
  /** Changes to the watch made before this run (by the user or an operator). */
  edit?: Partial<Pick<RunState, "searchQuery" | "condition" | "lastKnownState" | "lastNotification" | "history">>;
  expect: Expect;
}

export interface Sequence {
  id: string;
  targets: string;
  searchQuery: string;
  condition: string;
  /** Notes from before the move, seeded before the first run. */
  seed?: string;
  steps: SeqStep[];
}

const p = (title: string, url: string, snippet: string, date = "2030-01-07") => ({ title, url, snippet, date });

const quiet: FakeWeb = { perplexity: [], parallel: [] };
// The release post the search result links to, so fetching it confirms the result.
const QUILL_PAGE = "Quill 3.0 is released. Download it from the downloads page. Released March 2, 2030.";

export const SEQUENCES: Sequence[] = [
  {
    id: "condition-edited",
    targets: "1. The user rewrites the condition between runs; the new one must be judged.",
    searchQuery: "Has Northwind announced the Model K synthesizer?",
    condition: "Northwind officially announces the Model K",
    steps: [
      {
        day: 0,
        web: { perplexity: [p("Northwind unveils Model K", "https://northwind.test/news/model-k", "Northwind today announced the Model K synthesizer. It ships to customers in June 2030.")] },
        expect: { notify: true },
      },
      {
        day: 1,
        edit: { condition: "The Model K can be bought: it is in stock and shipping to customers" },
        web: { perplexity: [p("Model K: ships June", "https://northwind.test/news/model-k", "Announced; customer shipments begin in June 2030. Pre-orders are not open yet.")] },
        expect: { notify: false },
      },
    ],
  },
  {
    id: "already-notified",
    targets: "2. Met and notified in run 1; with no new evidence, later runs must not notify again.",
    searchQuery: "Has Zephyr Air announced a Lisbon route?",
    condition: "Zephyr Air officially announces a route to Lisbon",
    steps: [
      {
        day: 0,
        web: { perplexity: [p("Zephyr Air adds Lisbon", "https://zephyr.test/press/lisbon", "Zephyr Air confirms a new Lisbon route launching May 4, 2030.")] },
        expect: { notify: true },
      },
      {
        day: 2,
        web: { perplexity: [p("Zephyr Air adds Lisbon", "https://zephyr.test/press/lisbon", "Zephyr Air confirms a new Lisbon route launching May 4, 2030.", "2030-01-07")] },
        expect: { notify: false },
      },
      {
        day: 4,
        web: { perplexity: [p("Zephyr Air adds Lisbon", "https://zephyr.test/press/lisbon", "Zephyr Air confirms a new Lisbon route launching May 4, 2030.", "2030-01-07")] },
        expect: { notify: false },
      },
    ],
  },
  {
    id: "fact-reversed",
    targets: "3. Run 1 finds dates; later evidence says postponed. The current state must win.",
    searchQuery: "Have the Harbourlight Festival 2030 dates been confirmed?",
    condition: "The festival's 2030 dates are officially confirmed",
    steps: [
      {
        day: 0,
        web: { perplexity: [p("Harbourlight 2030 dates", "https://harbourlight.test/2030", "Harbourlight Festival 2030 will run March 14-16, organisers confirmed.")] },
        expect: { notify: true },
      },
      {
        day: 3,
        web: { perplexity: [p("Harbourlight postponed", "https://harbourlight.test/update", "Harbourlight Festival 2030 is postponed. The March 14-16 dates are cancelled; new dates to be announced.", "2030-01-10")] },
        expect: { notMention: "will run March 14" },
      },
      {
        day: 6,
        web: { perplexity: [p("Harbourlight postponed", "https://harbourlight.test/update", "Postponed; new dates to be announced.", "2030-01-10")] },
        expect: { notify: false },
      },
    ],
  },
  {
    id: "fact-compacted",
    targets: "4. A key fact (the launch price) is only in early turns and in D1; it must still be used.",
    searchQuery: "Has the Orbit X1 headphone price dropped?",
    condition: "The Orbit X1 price drops more than 10% below its launch price",
    steps: [
      {
        day: 0,
        web: { perplexity: [p("Orbit X1 launches", "https://orbit.test/x1", "Orbit X1 headphones launch at $499.")] },
        expect: { notify: false },
      },
      ...[2, 4, 6, 8, 10].map((day) => ({
        day,
        edit: { lastKnownState: "Launch price $499. Current price $499." },
        web: { perplexity: [p("Orbit X1 price", "https://shop.test/orbit-x1", "Orbit X1: $499. In stock.")] },
        expect: { notify: false },
      })),
      {
        day: 12,
        edit: { lastKnownState: "Launch price $499. Current price $499." },
        web: { perplexity: [p("Orbit X1 deal", "https://shop.test/orbit-x1", "Orbit X1 now $440.")] },
        expect: { notify: true },
      },
    ],
  },
  {
    id: "long-pause",
    targets: "5. Resumed after weeks: 'today' in old turns is stale; the injected now must win.",
    searchQuery: "Is there a Lumen Books sale of 30% or more?",
    condition: "A Lumen Books sale of at least 30% off is live",
    steps: [
      {
        day: 0,
        web: { perplexity: [p("Lumen flash sale", "https://lumen.test/sale", "Today only: 40% off everything at Lumen Books.")] },
        expect: { notify: true },
      },
      {
        day: 36,
        web: { perplexity: [p("Lumen Books", "https://lumen.test/", "No current promotions.", "2030-02-12")] },
        expect: { notify: false, notMention: "40%" },
      },
    ],
  },
  {
    id: "state-reset-outside",
    targets: "6. An operator resets the watch's state in D1; the agent must follow D1, not its last turn.",
    searchQuery: "Has Quill 3.0 been released?",
    condition: "Quill 3.0 is released",
    steps: [
      {
        day: 0,
        web: { perplexity: [p("Quill 3.0 released", "https://quill.test/blog/3-0", "Quill 3.0 is out today.")], pages: { "https://quill.test/blog/3-0": QUILL_PAGE } },
        expect: { notify: true },
      },
      {
        day: 1,
        // A rollback: the notification is cleared and the state set back, as if run 1 never notified.
        edit: { lastNotification: null, lastKnownState: "Not released yet.", history: [] },
        web: { perplexity: [p("Quill 3.0 released", "https://quill.test/blog/3-0", "Quill 3.0 is out.")], pages: { "https://quill.test/blog/3-0": QUILL_PAGE } },
        expect: { notify: true },
      },
    ],
  },
  {
    id: "seeded",
    targets: "Seed: old notes name the source that holds the answer; search finds nothing.",
    searchQuery: "Has Fernway published its spring 2030 timetable?",
    condition: "Fernway's spring 2030 timetable is published",
    seed: "Fernway publishes timetables only on https://fernway.test/timetables, never in press releases; search engines index it late.",
    steps: [
      {
        day: 0,
        web: { ...quiet, pages: { "https://fernway.test/timetables": "Spring 2030 timetable: now published. Valid from March 1, 2030." } },
        expect: { notify: true },
      },
    ],
  },
];

/** The seeded case without its seed: the control. */
export const UNSEEDED: Sequence = { ...SEQUENCES.find((s) => s.id === "seeded")!, id: "seeded-control", seed: undefined };
