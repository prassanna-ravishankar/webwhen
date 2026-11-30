// Landing page copy that more than one surface reads: the hero rotation,
// the example cards, and the FAQ (rendered on the page and emitted as
// FAQPage JSON-LD from page.tsx). Keep claims here true to the product:
// every FAQ answer was checked against the backend when written.

export interface HeroExample {
  prompt: string
  tag: string
  /** Illustrative timeline under the composer. Last step is the moment. */
  steps: { when: string; text: string }[]
}

// Illustrative examples, not live watches. First entry renders at first
// paint so prerendered HTML stays deterministic.
export const HERO_EXAMPLES: HeroExample[] = [
  {
    prompt: 'Tell me if anyone applies for planning permission on my street.',
    tag: 'example · your street',
    steps: [
      { when: 'week 1', text: "checked the council's planning pages · nothing new" },
      { when: 'week 2', text: 'checked again · nothing new' },
      { when: 'week 3', text: 'new application found · email sent' },
    ],
  },
  {
    prompt: 'Tell me what the April energy price cap is as soon as Ofgem announces it.',
    tag: 'example · bills',
    steps: [
      { when: 'jan', text: 'checked Ofgem and the news · not announced' },
      { when: 'feb', text: 'checked again · not announced' },
      { when: 'feb', text: 'new cap announced · email sent' },
    ],
  },
  {
    prompt: 'Tell me when BBC Proms 2027 tickets go on sale.',
    tag: 'example · tickets',
    steps: [
      { when: 'mar', text: 'checked the Proms site · no dates yet' },
      { when: 'apr', text: 'season announced · booking date not out' },
      { when: 'apr', text: 'booking date published · email sent' },
    ],
  },
  {
    prompt: 'Tell me when someone lists a pair of Quad ESL-57s on a hi-fi forum.',
    tag: 'example · second-hand',
    steps: [
      { when: 'mon', text: 'checked 3 forums · nothing listed' },
      { when: 'wed', text: 'checked again · nothing listed' },
      { when: 'fri', text: 'new listing found · email sent' },
    ],
  },
  {
    prompt: "Tell me when Baldur's Gate 3 is at least half price on Steam.",
    tag: 'example · sales',
    steps: [
      { when: 'day 1', text: 'checked the store page · full price' },
      { when: 'day 9', text: 'checked again · full price' },
      { when: 'day 14', text: 'price dropped · email sent' },
    ],
  },
]

export const EXAMPLE_CARDS: { tag: string; prompt: string }[] = [
  { tag: 'Your street', prompt: 'Tell me if anyone applies for planning permission on my street.' },
  { tag: 'Bills', prompt: 'Tell me what the April energy price cap is as soon as Ofgem announces it.' },
  { tag: 'Tickets', prompt: 'Tell me when BBC Proms 2027 tickets go on sale.' },
  { tag: 'Second-hand finds', prompt: 'Tell me when someone lists a pair of Quad ESL-57s on a hi-fi forum.' },
  { tag: 'School', prompt: "Tell me when my kids' school publishes next year's term dates." },
  { tag: 'Announcements', prompt: 'Tell me when Apple announces the dates for WWDC 2027.' },
]

export const FAQ_ITEMS: { question: string; answer: string }[] = [
  {
    question: 'Is it free?',
    answer:
      "Yes. webwhen is free while it's in beta, and you don't need a credit card. Places are limited during the beta, so if it's full you can join the waitlist.",
  },
  {
    question: 'Do I need to be technical?',
    answer:
      "No. You write what you're waiting for in plain words. There's nothing to set up beyond that.",
  },
  {
    question: 'How often does it check?',
    answer:
      'It checks right after you create a watch. After that, webwhen picks the next check itself: sooner when something looks close, later when nothing is moving.',
  },
  {
    question: 'How will I hear about it?',
    answer: "By email. If you're technical, you can also send it to a webhook.",
  },
  {
    question: 'How is this different from news alerts or page trackers?',
    answer:
      'News alerts send you every new mention. Page trackers tell you when anything on a page changes. webwhen waits for the one thing you asked about and stays quiet until it happens.',
  },
  {
    question: 'What if it gets it wrong?',
    answer:
      'Every email shows where webwhen found the answer, with links, so you can check for yourself. You can edit or pause a watch at any time.',
  },
]
