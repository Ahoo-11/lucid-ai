// What a benchmark's trials say about its setups. Pure, so the arithmetic that
// decides a winner is tested on its own.

export type TrialResult = {
  setupId: string;
  itemId: string;
  repeat: number;
  status: string;
  /** Share of the question's checks the answer met, 0 to 1. Null while unscored. */
  score: number | null;
  costUsd: number | null;
  latencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  modelCalls: number | null;
  toolCalls: number | null;
};

const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
const average = (values: (number | null)[]) => mean(values.filter((v): v is number => v !== null));

/** A run that did not finish answered nothing, so it counts as meeting none of the checks. */
const scoreOf = (trial: TrialResult) => (trial.status === "error" ? 0 : trial.status === "done" ? trial.score : null);

export type SetupResult = {
  setupId: string;
  /** Average share of checks met, each question counting once. */
  score: number | null;
  scored: number;
  failed: number;
  /** Everything spent on this setup, failed runs included, for each answer it gave. */
  avgCostUsd: number | null;
  avgLatencyMs: number | null;
  avgModelCalls: number | null;
  avgToolCalls: number | null;
  avgReasoningTokens: number | null;
  byItem: Record<string, number | null>;
};

export function setupResult(setupId: string, trials: TrialResult[]): SetupResult {
  const mine = trials.filter((t) => t.setupId === setupId);
  const items = [...new Set(mine.map((t) => t.itemId))];
  const byItem = Object.fromEntries(items.map((id) => [id, average(mine.filter((t) => t.itemId === id).map(scoreOf))]));
  const answered = mine.filter((t) => t.status === "done");
  // A setup that fails half the time is not cheaper for it: what its failures cost is in the price of its answers.
  const costs = mine.filter((t) => t.status === "done" || t.status === "error").flatMap((t) => t.costUsd ?? []);
  const score = average(Object.values(byItem));
  const avgCostUsd = answered.length && costs.length ? costs.reduce((a, b) => a + b, 0) / answered.length : null;
  return {
    setupId,
    score,
    scored: mine.filter((t) => scoreOf(t) !== null).length,
    failed: mine.filter((t) => t.status === "error").length,
    avgCostUsd,
    avgLatencyMs: average(answered.map((t) => t.latencyMs)),
    avgModelCalls: average(answered.map((t) => t.modelCalls)),
    avgToolCalls: average(answered.map((t) => t.toolCalls)),
    avgReasoningTokens: average(answered.map((t) => t.reasoningTokens)),
    byItem,
  };
}

export type Comparison = {
  /** How much better the first is, in share of checks met. */
  difference: number;
  /** Half the width of a 95% interval around it. Null with too few pairs to tell. */
  margin: number | null;
  pairs: number;
  /** Whether the difference is bigger than chance explains. */
  clear: boolean;
};

/** t for 95%, by degrees of freedom: small samples need a wider interval. */
const T95 = [12.71, 4.3, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23, 2.2, 2.18, 2.16, 2.14, 2.13, 2.12, 2.11, 2.1, 2.09, 2.09];
const t95 = (df: number) => T95[df - 1] ?? (df < 40 ? 2.04 : 1.98);
const MIN_PAIRS = 3;

/**
 * Compares two setups on the same question and repeat, so a hard question
 * counts against both. Below the margin it is a tie, however the averages look.
 */
export function compare(a: string, b: string, trials: TrialResult[]): Comparison | null {
  const key = (t: TrialResult) => `${t.itemId}\u0000${t.repeat}`;
  const of = (setup: string) => new Map(trials.filter((t) => t.setupId === setup && scoreOf(t) !== null).map((t) => [key(t), scoreOf(t)!]));
  const first = of(a);
  const second = of(b);
  const differences = [...first].flatMap(([k, score]) => (second.has(k) ? [score - second.get(k)!] : []));
  if (!differences.length) return null;
  const difference = mean(differences)!;
  if (differences.length < MIN_PAIRS) return { difference, margin: null, pairs: differences.length, clear: false };
  const variance = differences.reduce((sum, d) => sum + (d - difference) ** 2, 0) / (differences.length - 1);
  const margin = t95(differences.length - 1) * Math.sqrt(variance / differences.length);
  return { difference, margin, pairs: differences.length, clear: Math.abs(difference) > margin && difference !== 0 };
}

export function ranking(setupIds: string[], trials: TrialResult[]) {
  const results = setupIds.map((id) => setupResult(id, trials)).sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || (a.avgCostUsd ?? Infinity) - (b.avgCostUsd ?? Infinity));
  const best = results[0];
  return results.map((result, index) => {
    const versusBest = best && index > 0 ? compare(best.setupId, result.setupId, trials) : null;
    return { ...result, versusBest, tiedWithBest: index > 0 && result.score !== null && !versusBest?.clear };
  });
}
