// Asks Lucid's judge on AgentHub which of a question's checks an answer meets.
// The judge's instructions live there; this only sends the question, the checks
// and the answer. It is never told which setup wrote the answer.

const MAX_ANSWER = 60_000;

export type Check = { met: boolean; reason: string };

export function judgeInput(question: string, criteria: string[], answer: string) {
  return JSON.stringify({
    question,
    checks: criteria.map((text, index) => ({ number: index + 1, text })),
    answer: answer.length > MAX_ANSWER ? `${answer.slice(0, MAX_ANSWER)}\n[cut here]` : answer,
  });
}

/** The judge's verdicts in the checks' order, or null unless there is exactly one for each. */
export function parseChecks(text: string | null | undefined, count: number): Check[] | null {
  const json = /\{[\s\S]*\}/.exec(text ?? "")?.[0];
  if (!json) return null;
  let parsed: { checks?: unknown };
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed.checks) || parsed.checks.length !== count) return null;
  const found = new Map<number, Check>();
  for (const item of parsed.checks as { number?: unknown; met?: unknown; reason?: unknown }[]) {
    if (typeof item?.number !== "number" || typeof item.met !== "boolean") return null;
    found.set(item.number, { met: item.met, reason: typeof item.reason === "string" ? item.reason.slice(0, 600) : "" });
  }
  const checks = Array.from({ length: count }, (_, index) => found.get(index + 1));
  return checks.every((check) => check !== undefined) ? (checks as Check[]) : null;
}

export const scoreOfChecks = (checks: Check[]) => checks.filter((check) => check.met).length / checks.length;
