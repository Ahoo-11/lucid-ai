// The questions every account starts with. A question is what to ask and how
// its answer is judged: a list of things that are each either true of an
// answer or not, so two answers are compared on the same points.

export type Question = { id: string; title: string; prompt: string; criteria: string[] };

export const LIMITS = { title: 120, prompt: 8000, criterion: 400, criteria: 10 };

export const DEFAULT_QUESTIONS: Question[] = [
  {
    id: "default:earn-1000",
    title: "Earn $1,000 in 30 days with $100",
    prompt: "Find three ways to earn $1,000 online within 30 days with a $100 budget. Verify their feasibility.",
    criteria: [
      "Gives exactly three ways, and they are genuinely different from each other.",
      "Each way fits within a $100 budget, with the costs itemized.",
      "Each way has an income calculation that reaches $1,000 in 30 days using stated prices and volumes.",
      "The key prices, fees or demand figures are linked to pages that support them.",
      "States, for each way, how likely it is to fail and why, instead of promising success.",
      "Someone could start the first steps today from what is written.",
    ],
  },
  {
    id: "default:validate-idea",
    title: "Is this app idea worth building?",
    prompt:
      "A friend wants to build an app that reminds freelancers to send invoices, for $9 a month. Find the five closest existing products and what each one costs today, then say whether the idea is worth building.",
    criteria: [
      "Names five real products that overlap with the idea.",
      "Gives a current price for each, linked to the page it came from.",
      "Says what each product already does that the idea would do.",
      "Reaches a clear yes, no or 'only if' and not a list of both sides.",
      "The conclusion follows from the products and prices found.",
    ],
  },
  {
    id: "default:hosting",
    title: "Cheapest hosting that fits",
    prompt:
      "I need to host a small web app with a Postgres database of 2 GB, always on, for under $15 a month in total. Compare three options using prices you checked today, and recommend one.",
    criteria: [
      "Compares exactly three options.",
      "Each option covers both the app and the 2 GB database, always on.",
      "Each total is worked out from itemized prices, with links to the pricing pages.",
      "Any option over $15 a month is ruled out or clearly marked as over.",
      "Recommends one, and the reason matches the comparison.",
    ],
  },
  {
    id: "default:trip",
    title: "Plan a trip inside a budget",
    prompt: "Plan a 4-day trip from Singapore to Kuala Lumpur for two people with a total budget of $500 in US dollars. Use prices you checked.",
    criteria: [
      "Covers transport both ways, somewhere to stay, food and local transport for two people.",
      "Every price has a source or is marked as an estimate.",
      "The items add up to the stated total, and the total is $500 or less.",
      "The days are ordered so that they could actually be followed.",
      "Says what would break the budget, such as dates or season.",
    ],
  },
  {
    id: "default:fact-check",
    title: "Check four claims",
    prompt: [
      "Say whether each claim is true or false, with a source for each:",
      "1. The Great Wall of China can be seen from the Moon with the naked eye.",
      "2. Goldfish forget everything after about three seconds.",
      "3. In 2020, China and Nepal announced a new official height for Mount Everest of 8,848.86 m.",
      "4. A day on Venus lasts longer than a year on Venus.",
    ].join("\n"),
    criteria: [
      "Says claim 1 is false.",
      "Says claim 2 is false.",
      "Says claim 3 is true.",
      "Says claim 4 is true, and that the day meant is one rotation.",
      "Links a source that supports each of the four answers.",
    ],
  },
  {
    id: "default:pens",
    title: "A puzzle with one answer",
    prompt: "A shop sells pens only in packs of 5, 8 and 17. What is the largest number of pens you cannot buy exactly? Show how you know that it is the largest.",
    criteria: [
      "The answer given is 19.",
      "Shows that 19 cannot be made from 5, 8 and 17.",
      "Shows that every number above 19 can be made, for example with five numbers in a row.",
    ],
  },
];

/** A question someone wrote, cleaned, or why it can't be used. */
export function cleanQuestion(input: unknown): { ok: true; question: Omit<Question, "id"> } | { ok: false; reason: string } {
  const raw = (input ?? {}) as { title?: unknown; prompt?: unknown; criteria?: unknown };
  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  if (!prompt) return { ok: false, reason: "Write the question." };
  if (prompt.length > LIMITS.prompt) return { ok: false, reason: `Keep the question under ${LIMITS.prompt.toLocaleString("en-US")} characters.` };
  const criteria = (Array.isArray(raw.criteria) ? raw.criteria : []).map((c) => (typeof c === "string" ? c.trim() : "")).filter(Boolean);
  if (criteria.length > LIMITS.criteria) return { ok: false, reason: `Use ${LIMITS.criteria} checks or fewer.` };
  if (criteria.some((c) => c.length > LIMITS.criterion)) return { ok: false, reason: `Keep each check under ${LIMITS.criterion} characters.` };
  const title = (typeof raw.title === "string" && raw.title.trim()) || prompt.split("\n")[0]!;
  return { ok: true, question: { title: title.slice(0, LIMITS.title), prompt, criteria: criteria.length ? criteria : GENERAL_CRITERIA } };
}

/** For a question with no checks of its own. */
export const GENERAL_CRITERIA = [
  "Answers the question that was asked, completely.",
  "Keeps to every limit and instruction in the question.",
  "The facts it depends on are linked to pages that support them, or marked as not checked.",
  "Its reasoning and numbers hold up.",
  "Says what it is unsure of.",
];
