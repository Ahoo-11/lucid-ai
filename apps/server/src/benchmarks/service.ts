// Benchmarks: the same questions given to several agents on AgentHub, each
// answer judged on the same checks. Trials live in the database and runs on
// AgentHub, so a restart of this server loses neither.

import { randomUUID } from "node:crypto";
import { estimateCostUsd, resolveModelPricing } from "@lucid/pricing";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { AgentHubError, BENCHMARK_JUDGE_AGENT_ID } from "../agenthub";
import type { AppContext } from "../context";
import { schema } from "../db";
import { pricingCatalog } from "../pricing";
import type { BenchmarkHub, HubRun, SetupInput } from "./hub";
import { judgeInput, parseChecks, scoreOfChecks } from "./judge";
import { DEFAULT_QUESTIONS, type Question, cleanQuestion } from "./questions";
import { type TrialResult, ranking } from "./results";

const { benchmarkAgents, benchmarkItems, benchmarkQuestions, benchmarkSetups, benchmarkTrials, benchmarks, runs } = schema;

export class BenchmarkError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 502,
    message: string,
  ) {
    super(message);
  }
}

export const BENCHMARK_LIMITS = { setups: 6, questions: 12, repeats: 5, budgetUsd: 50, instructions: 12_000 };
/** Runs at once, across every benchmark: AgentHub's workers are shared with the owner's real agents. */
const CONCURRENCY = 3;
/** The longest a setup may take (AgentHub stops it at 15 minutes), plus time in the queue. */
const TRIAL_TIMEOUT_MS = 45 * 60_000;
const POLL_MS = 5_000;
const POLL_FAILURES = 12;
const START_ATTEMPTS = 3;
/** Charged to the budget when neither AgentHub nor the price list knows what a run cost. */
const UNKNOWN_COST_USD = 0.05;

type Trial = typeof benchmarkTrials.$inferSelect;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function requireHub(ctx: AppContext, projectId: string): BenchmarkHub {
  const access = benchmarkAccess(ctx, projectId);
  if (!access.enabled) throw new BenchmarkError(403, access.reason);
  return ctx.benchmarks!.hub;
}

/** Whether this account may run benchmarks, and what to do when it may not. */
export function benchmarkAccess(ctx: AppContext, projectId: string): { enabled: true } | { enabled: false; reason: string; projectId?: string } {
  if (!ctx.benchmarks) return { enabled: false, reason: "Benchmarks run agents on AgentHub. Set AGENTHUB_API_KEY for the Lucid server and restart it." };
  if (ctx.localMode || ctx.benchmarks.projects.has(projectId)) return { enabled: true };
  return {
    enabled: false,
    reason: "Benchmarks spend the AgentHub owner's money, so they are off until this account is named in LUCID_BENCHMARK_PROJECTS on the Lucid server.",
    projectId,
  };
}

// ── Questions ─────────────────────────────────────────────────────────────

export async function listQuestions(ctx: AppContext, projectId: string): Promise<(Question & { custom: boolean })[]> {
  const own = await ctx.db.select().from(benchmarkQuestions).where(eq(benchmarkQuestions.projectId, projectId)).orderBy(desc(benchmarkQuestions.createdAt));
  return [
    ...own.map(({ id, title, prompt, criteria }) => ({ id, title, prompt, criteria, custom: true })),
    ...DEFAULT_QUESTIONS.map((question) => ({ ...question, custom: false })),
  ];
}

export async function addQuestion(ctx: AppContext, projectId: string, input: unknown) {
  const cleaned = cleanQuestion(input);
  if (!cleaned.ok) throw new BenchmarkError(400, cleaned.reason);
  const question = { id: randomUUID(), ...cleaned.question };
  await ctx.db.insert(benchmarkQuestions).values({ projectId, ...question });
  return { ...question, custom: true };
}

/** Benchmarks that used it keep their own copy. */
export async function removeQuestion(ctx: AppContext, projectId: string, id: string) {
  await ctx.db.delete(benchmarkQuestions).where(and(eq(benchmarkQuestions.projectId, projectId), eq(benchmarkQuestions.id, id)));
}

// ── Creating ──────────────────────────────────────────────────────────────

export type NewBenchmark = {
  name?: string;
  questionIds?: unknown;
  setups?: unknown;
  repeats?: unknown;
  budgetUsd?: unknown;
  /** The owner accepts that Claude Code and Prime Agent run unsandboxed on AgentHub's worker. */
  acceptUnsandboxed?: unknown;
};

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function cleanSetup(value: unknown): SetupInput & { label: string } {
  const raw = (value ?? {}) as Record<string, unknown>;
  const instructions = text(raw.instructions);
  if (instructions.length > BENCHMARK_LIMITS.instructions) throw new BenchmarkError(400, "Keep a setup's instructions under 12,000 characters.");
  const setup = {
    label: text(raw.label).slice(0, 80),
    framework: text(raw.framework),
    providerKeyId: text(raw.providerKeyId),
    model: text(raw.model),
    ...(instructions ? { instructions } : {}),
    ...(typeof raw.web === "boolean" ? { web: raw.web } : {}),
    ...(text(raw.reasoningEffort) ? { reasoningEffort: text(raw.reasoningEffort) } : {}),
    ...(typeof raw.thinking === "boolean" ? { thinking: raw.thinking } : {}),
  };
  if (!setup.framework || !setup.providerKeyId || !setup.model) throw new BenchmarkError(400, "Every setup needs an architecture, a provider key and a model.");
  return setup;
}

const whole = (value: unknown, fallback: number, max: number) => {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(1, n));
};

export async function createBenchmark(ctx: AppContext, projectId: string, input: NewBenchmark) {
  const hub = requireHub(ctx, projectId);
  const wanted = [...new Set(Array.isArray(input.questionIds) ? input.questionIds.map(String) : [])];
  const available = new Map((await listQuestions(ctx, projectId)).map((question) => [question.id, question]));
  const questions = wanted.flatMap((id) => available.get(id) ?? []);
  if (!questions.length) throw new BenchmarkError(400, "Pick at least one question.");
  if (questions.length > BENCHMARK_LIMITS.questions) throw new BenchmarkError(400, `Pick ${BENCHMARK_LIMITS.questions} questions or fewer.`);
  const setups = (Array.isArray(input.setups) ? input.setups : []).map(cleanSetup);
  if (setups.length < 2) throw new BenchmarkError(400, "Add at least two setups to compare.");
  if (setups.length > BENCHMARK_LIMITS.setups) throw new BenchmarkError(400, `Compare ${BENCHMARK_LIMITS.setups} setups or fewer.`);
  const budgetUsd = typeof input.budgetUsd === "number" && Number.isFinite(input.budgetUsd) ? input.budgetUsd : 0;
  if (budgetUsd <= 0 || budgetUsd > BENCHMARK_LIMITS.budgetUsd) throw new BenchmarkError(400, `Set a spending limit between $0 and $${BENCHMARK_LIMITS.budgetUsd}.`);
  const repeats = whole(input.repeats, 3, BENCHMARK_LIMITS.repeats);

  const created = [];
  for (const [index, { label, ...setup }] of setups.entries()) {
    try {
      created.push({ label, input: setup, ...(await hub.createSetup(setup, input.acceptUnsandboxed === true)) });
    } catch (error) {
      if (!(error instanceof AgentHubError)) throw error;
      const message =
        error.code === "agent_authority_confirmation_required"
          ? "Claude Code and Prime Agent run unsandboxed on AgentHub's worker. Accept that to use them."
          : `AgentHub can't make setup ${index + 1}: ${error.message}`;
      throw new BenchmarkError(error.status >= 500 ? 502 : 400, message);
    }
  }
  const seen = new Map<string, number>();
  for (const [index, { fingerprint }] of created.entries()) {
    if (seen.has(fingerprint)) throw new BenchmarkError(400, `Setups ${seen.get(fingerprint)! + 1} and ${index + 1} are the same.`);
    seen.set(fingerprint, index);
  }

  const id = randomUUID();
  const items = questions.map(({ title, prompt, criteria }, seq) => ({ id: randomUUID(), benchmarkId: id, seq, title, prompt, criteria }));
  const rows = created.map((setup, seq) => ({
    id: randomUUID(),
    benchmarkId: id,
    seq,
    label: setup.label || `${setup.setup.architecture} · ${setup.setup.model.split("/").pop()}`,
    input: setup.input,
    setup: setup.setup as unknown as Record<string, unknown>,
    agentId: setup.agentId,
    revision: setup.revision,
    fingerprint: setup.fingerprint,
  }));
  const trials: (typeof benchmarkTrials.$inferInsert)[] = [];
  // Every question once on every setup before any of it repeats, so a
  // benchmark stopped early has still compared them fairly.
  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const item of items) for (const setup of rows) trials.push({ id: randomUUID(), benchmarkId: id, itemId: item.id, setupId: setup.id, repeat });
  }
  await ctx.db.transaction(async (tx) => {
    await tx.insert(benchmarks).values({ id, projectId, name: text(input.name).slice(0, 120) || `${rows.map((row) => row.label).join(" vs ")}`.slice(0, 120), repeats, budgetUsd });
    await tx.insert(benchmarkItems).values(items);
    await tx.insert(benchmarkSetups).values(rows);
    await tx.insert(benchmarkAgents).values(rows.map(({ agentId }) => ({ agentId }))).onConflictDoNothing();
    await tx.insert(benchmarkTrials).values(trials);
  });
  drive(ctx, id);
  return { id, trials: trials.length };
}

// ── Running ───────────────────────────────────────────────────────────────

const driving = new Set<string>();
let inFlight = 0;
const waiting: (() => void)[] = [];

async function withSlot<T>(work: () => Promise<T>): Promise<T> {
  if (inFlight >= CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve));
  else inFlight++;
  try {
    return await work();
  } finally {
    // The slot passes straight to the next in line, so it is never counted twice.
    const next = waiting.shift();
    if (next) next();
    else inFlight--;
  }
}

/** Picks up what a restart interrupted. */
export async function resumeBenchmarks(ctx: AppContext) {
  if (!ctx.benchmarks) return;
  const rows = await ctx.db.select({ id: benchmarks.id, projectId: benchmarks.projectId }).from(benchmarks).where(eq(benchmarks.status, "running"));
  for (const row of rows) if (benchmarkAccess(ctx, row.projectId).enabled) drive(ctx, row.id);
}

function drive(ctx: AppContext, id: string) {
  if (driving.has(id)) return;
  driving.add(id);
  void run(ctx, id)
    .catch(async (error) => {
      ctx.log.error("[benchmarks]", error);
      await stopWith(ctx, id, "Lucid hit an error. Continue to try again.").catch(() => undefined);
    })
    .finally(() => driving.delete(id));
}

const stopWith = (ctx: AppContext, id: string, reason: string) =>
  ctx.db.update(benchmarks).set({ status: "stopped", stopReason: reason, finishedAt: new Date() }).where(and(eq(benchmarks.id, id), eq(benchmarks.status, "running")));

const isRunning = async (ctx: AppContext, id: string) => {
  const [row] = await ctx.db.select({ status: benchmarks.status }).from(benchmarks).where(eq(benchmarks.id, id));
  return row?.status === "running";
};

/** Only the owner stopping it cuts work short; at the spending limit, answers under way are finished. */
const isCutShort = async (ctx: AppContext, id: string) => {
  const [row] = await ctx.db.select({ status: benchmarks.status, reason: benchmarks.stopReason }).from(benchmarks).where(eq(benchmarks.id, id));
  return !row || (row.status === "stopped" && row.reason === "owner");
};

async function run(ctx: AppContext, id: string) {
  const [benchmark] = await ctx.db.select().from(benchmarks).where(eq(benchmarks.id, id));
  if (!benchmark) return;
  const [items, setups, trials] = await Promise.all([
    ctx.db.select().from(benchmarkItems).where(eq(benchmarkItems.benchmarkId, id)),
    ctx.db.select().from(benchmarkSetups).where(eq(benchmarkSetups.benchmarkId, id)),
    ctx.db.select().from(benchmarkTrials).where(eq(benchmarkTrials.benchmarkId, id)),
  ]);
  const itemOf = new Map(items.map((item) => [item.id, item]));
  const setupOf = new Map(setups.map((setup) => [setup.id, setup]));
  // Already started first, then the first repeat of everything before the second.
  const rank = (t: Trial) => (t.status === "running" || t.status === "done" ? 0 : t.repeat);
  const todo = trials
    .filter((t) => t.status === "pending" || t.status === "running" || (t.status === "done" && t.score === null && !t.judgeError))
    .sort((a, b) => rank(a) - rank(b) || itemOf.get(a.itemId)!.seq - itemOf.get(b.itemId)!.seq || setupOf.get(a.setupId)!.seq - setupOf.get(b.setupId)!.seq);
  const budget = { open: 0 };
  await Promise.all(
    todo.map((trial) =>
      withSlot(async () => {
        if (!(await isRunning(ctx, id))) return;
        // Work already under way is finished whatever it costs: it is paid for.
        if (trial.status === "pending" && !(await withinBudget(ctx, benchmark, budget.open))) return void (await stopWith(ctx, id, "budget"));
        budget.open++;
        try {
          await runTrial(ctx, id, trial, setupOf.get(trial.setupId)!.agentId, itemOf.get(trial.itemId)!);
        } finally {
          budget.open--;
        }
      }),
    ),
  );
  const [left] = await ctx.db
    .select({ count: sql<number>`count(*)::int` })
    .from(benchmarkTrials)
    .where(and(eq(benchmarkTrials.benchmarkId, id), inArray(benchmarkTrials.status, ["pending", "running"])));
  if (!left?.count) await ctx.db.update(benchmarks).set({ status: "done", stopReason: null, finishedAt: new Date() }).where(and(eq(benchmarks.id, id), eq(benchmarks.status, "running")));
}

/** What has been spent, and whether what is under way leaves room for one more. */
async function withinBudget(ctx: AppContext, benchmark: typeof benchmarks.$inferSelect, open: number) {
  const { spent, latest, finished } = await spending(ctx, benchmark.id);
  const each = finished ? latest / finished : 0;
  return spent + each * (open + 1) <= benchmark.budgetUsd;
}

/** `latest` is what the trials' latest attempts cost; `spent` adds every attempt before them. */

async function spending(ctx: AppContext, id: string) {
  const [row] = await ctx.db
    .select({
      spent: sql<number>`coalesce(sum(coalesce(${benchmarkTrials.costUsd}, 0) + coalesce(${benchmarkTrials.judgeCostUsd}, 0)), 0)::float8`,
      finished: sql<number>`(count(*) filter (where ${benchmarkTrials.status} in ('done', 'error')))::int`,
    })
    .from(benchmarkTrials)
    .where(eq(benchmarkTrials.benchmarkId, id));
  const [benchmark] = await ctx.db.select({ earlier: benchmarks.earlierUsd }).from(benchmarks).where(eq(benchmarks.id, id));
  const latest = row?.spent ?? 0;
  return { spent: latest + (benchmark?.earlier ?? 0), latest, finished: row?.finished ?? 0 };
}

/** Keeps what an attempt cost once the trial no longer holds it. */
const addEarlier = (db: Pick<AppContext["db"], "update">, id: string, usd: number) =>
  db.update(benchmarks).set({ earlierUsd: sql`${benchmarks.earlierUsd} + ${usd}` }).where(eq(benchmarks.id, id));

/** What a run cost that Lucid stopped following: as AgentHub says, or the charge for a run nobody knows the cost of. */
async function costAfter(ctx: AppContext, runId: string) {
  try {
    const run = await ctx.benchmarks!.hub.read(runId);
    return run.status === "running" ? UNKNOWN_COST_USD : costOf(run);
  } catch {
    return UNKNOWN_COST_USD;
  }
}

function costOf(run: HubRun) {
  if (run.costUsd !== null) return run.costUsd;
  const estimated = estimateCostUsd(resolveModelPricing({ model: run.model, catalog: pricingCatalog() }), { inputTokens: run.inputTokens ?? 0, outputTokens: run.outputTokens ?? 0 });
  if (estimated) return estimated;
  // A run that failed before reaching a model cost nothing.
  return run.status === "failed" && !run.outputTokens ? 0 : UNKNOWN_COST_USD;
}

const worthRetrying = (error: unknown) => !(error instanceof AgentHubError) || error.status === 429 || error.status >= 500;

async function startRun(ctx: AppContext, request: Parameters<BenchmarkHub["start"]>[0]) {
  const pollMs = ctx.benchmarks!.pollMs ?? POLL_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      return await ctx.benchmarks!.hub.start(request);
    } catch (error) {
      // The idempotency key makes this safe even if the first request got through.
      if (attempt >= START_ATTEMPTS || !worthRetrying(error)) throw error;
      await sleep(pollMs * attempt);
    }
  }
}

/** Waits for a run to end. Null when the owner stopped the benchmark meanwhile. */
async function finishRun(ctx: AppContext, benchmarkId: string, runId: string): Promise<HubRun | null> {
  const { hub, pollMs = POLL_MS } = ctx.benchmarks!;
  const deadline = Date.now() + TRIAL_TIMEOUT_MS;
  let failures = 0;
  for (;;) {
    if (await isCutShort(ctx, benchmarkId)) return null;
    try {
      const result = await hub.read(runId);
      if (result.status !== "running") return result;
      failures = 0;
    } catch (error) {
      if (!worthRetrying(error) || ++failures >= POLL_FAILURES) throw error;
    }
    if (Date.now() > deadline) {
      await hub.cancel(runId).catch(() => undefined);
      throw new Error("The run was still going after 45 minutes, so Lucid cancelled it.");
    }
    await sleep(pollMs);
  }
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 1000);

/** Saves to the trial as this attempt knew it. Once it is tried again, what the old attempt says is ignored. */
const saver = (ctx: AppContext, trial: Trial) => async (values: Partial<Trial>) => {
  const rows = await ctx.db
    .update(benchmarkTrials)
    .set(values)
    .where(and(eq(benchmarkTrials.id, trial.id), eq(benchmarkTrials.attempt, trial.attempt)))
    .returning({ id: benchmarkTrials.id });
  return rows.length > 0;
};

async function runTrial(ctx: AppContext, benchmarkId: string, trial: Trial, agentId: string, item: typeof benchmarkItems.$inferSelect) {
  const { db } = ctx;
  const save = saver(ctx, trial);
  let output = trial.output;
  if (trial.status !== "done") {
    let runId = trial.runId;
    try {
      if (!runId) {
        await save({ status: "running", startedAt: new Date() });
        runId = await startRun(ctx, {
          agentId,
          input: item.prompt,
          // Its own conversation: nothing from another trial reaches this one.
          sessionId: `benchmark-${trial.id}-${trial.attempt}`,
          idempotencyKey: `benchmark:${trial.id}:${trial.attempt}`,
          metadata: { benchmarkId, trialId: trial.id, repeat: trial.repeat },
        });
        const held = await save({ runId });
        // Stopped while it was starting: nobody will read this run. If the trial
        // didn't hold it yet, stopping couldn't count what it cost.
        if (await isCutShort(ctx, benchmarkId)) {
          await ctx.benchmarks!.hub.cancel(runId).catch(() => undefined);
          if (!held) await addEarlier(db, benchmarkId, await costAfter(ctx, runId));
          return;
        }
      }
      const result = await finishRun(ctx, benchmarkId, runId);
      if (!result) return;
      output = result.text;
      await save({
        status: result.status === "completed" ? "done" : "error",
        output: result.text,
        error: result.status === "completed" ? null : (result.error ?? "The run failed without a reason.").slice(0, 1000),
        model: result.model,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        reasoningTokens: result.reasoningTokens,
        modelCalls: result.modelCalls,
        toolCalls: result.toolCalls,
        costUsd: costOf(result),
        latencyMs: result.latencyMs,
        finishedAt: new Date(),
      });
      if (result.status !== "completed") return;
    } catch (error) {
      ctx.log.warn(`[benchmarks] trial ${trial.id} failed: ${reasonOf(error)}`);
      // A run that started may have been paid for, even when Lucid couldn't read how it ended.
      await save({ status: "error", error: reasonOf(error), finishedAt: new Date(), ...(runId ? { costUsd: await costAfter(ctx, runId) } : {}) });
      return;
    }
  }
  if (output) await judge(ctx, benchmarkId, { ...trial, output }, item);
}

async function judge(ctx: AppContext, benchmarkId: string, trial: Trial, item: typeof benchmarkItems.$inferSelect) {
  const save = saver(ctx, trial);
  let spent = 0;
  // One more try for a reply that can't be read: models are usually right the second time.
  for (let attempt = 1; attempt <= 2; attempt++) {
    let runId: string | null = null;
    try {
      const key = `${trial.id}:${trial.attempt}:${attempt}`;
      runId = await startRun(ctx, {
        agentId: BENCHMARK_JUDGE_AGENT_ID,
        input: judgeInput(item.prompt, item.criteria, trial.output!),
        sessionId: `benchmark-judge-${key}`,
        idempotencyKey: `benchmark-judge:${key}`,
        metadata: { benchmarkId, trialId: trial.id, judging: true },
      });
      await save({ judgeRunId: runId });
      const result = await finishRun(ctx, benchmarkId, runId);
      if (!result) return;
      spent += costOf(result);
      const checks = result.status === "completed" ? parseChecks(result.text, item.criteria.length) : null;
      if (checks) {
        await save({ checks, score: scoreOfChecks(checks), judgeError: null, judgeCostUsd: spent });
        return;
      }
      await save({ judgeCostUsd: spent, judgeError: attempt === 2 ? (result.error ?? "The judge's reply couldn't be read.").slice(0, 1000) : null });
    } catch (error) {
      ctx.log.warn(`[benchmarks] judging trial ${trial.id} failed: ${reasonOf(error)}`);
      if (runId) spent += await costAfter(ctx, runId);
      await save({ judgeError: reasonOf(error), judgeCostUsd: spent || null });
      return;
    }
  }
}

// ── Stopping, continuing, retrying ────────────────────────────────────────

async function find(ctx: AppContext, projectId: string, id: string) {
  const [row] = await ctx.db.select().from(benchmarks).where(and(eq(benchmarks.projectId, projectId), eq(benchmarks.id, id)));
  if (!row) throw new BenchmarkError(404, "Benchmark not found");
  return row;
}

export async function stopBenchmark(ctx: AppContext, projectId: string, id: string) {
  const hub = requireHub(ctx, projectId);
  await find(ctx, projectId, id);
  await stopWith(ctx, id, "owner");
  const running = await ctx.db
    .select({ id: benchmarkTrials.id, runId: benchmarkTrials.runId })
    .from(benchmarkTrials)
    .where(and(eq(benchmarkTrials.benchmarkId, id), eq(benchmarkTrials.status, "running")));
  await Promise.all(running.map(({ runId }) => (runId ? hub.cancel(runId).catch(() => undefined) : undefined)));
  // A cancelled run answers nothing, so continuing later starts these again. What
  // it read until then was still paid for.
  for (const trial of running) {
    const runId = await ctx.db.transaction(async (tx) => {
      const [row] = await tx
        .select({ runId: benchmarkTrials.runId })
        .from(benchmarkTrials)
        .where(and(eq(benchmarkTrials.id, trial.id), eq(benchmarkTrials.status, "running")))
        .for("update");
      if (!row) return null;
      await tx
        .update(benchmarkTrials)
        .set({ status: "pending", runId: null, attempt: sql`${benchmarkTrials.attempt} + 1` })
        .where(eq(benchmarkTrials.id, trial.id));
      return row.runId;
    });
    if (runId) await addEarlier(ctx.db, id, await costAfter(ctx, runId));
  }
}

/** The last pass must be over before another starts, or both would run the same trials. */
async function waitUntilIdle(id: string) {
  for (let i = 0; driving.has(id) && i < 100; i++) await sleep(100);
  if (driving.has(id)) throw new BenchmarkError(409, "It is still finishing answers that were under way. Try again in a few minutes.");
}

async function restart(ctx: AppContext, id: string, budgetUsd?: number) {
  await ctx.db.update(benchmarks).set({ status: "running", stopReason: null, finishedAt: null, ...(budgetUsd ? { budgetUsd } : {}) }).where(eq(benchmarks.id, id));
  drive(ctx, id);
}

export async function continueBenchmark(ctx: AppContext, projectId: string, id: string, budget: unknown) {
  requireHub(ctx, projectId);
  const row = await find(ctx, projectId, id);
  if (row.status === "running") throw new BenchmarkError(409, "This benchmark is already running.");
  const budgetUsd = typeof budget === "number" && Number.isFinite(budget) ? budget : row.budgetUsd;
  if (budgetUsd <= 0 || budgetUsd > BENCHMARK_LIMITS.budgetUsd) throw new BenchmarkError(400, `Set a spending limit between $0 and $${BENCHMARK_LIMITS.budgetUsd}.`);
  if (row.stopReason === "budget" && budgetUsd <= row.budgetUsd) throw new BenchmarkError(400, "It stopped at its spending limit. Raise the limit to continue.");
  await waitUntilIdle(id);
  await restart(ctx, id, budgetUsd);
}

export async function retryFailed(ctx: AppContext, projectId: string, id: string) {
  requireHub(ctx, projectId);
  const row = await find(ctx, projectId, id);
  if (row.status === "running") throw new BenchmarkError(409, "Wait for this benchmark to finish first.");
  await waitUntilIdle(id);
  const failed = and(eq(benchmarkTrials.benchmarkId, id), eq(benchmarkTrials.status, "error"));
  const unjudged = and(eq(benchmarkTrials.benchmarkId, id), eq(benchmarkTrials.status, "done"), sql`${benchmarkTrials.judgeError} is not null`);
  await ctx.db.transaction(async (tx) => {
    // What the next attempt replaces was paid for: it moves to the benchmark, so the limit still counts it.
    const [answers] = await tx
      .select({ usd: sql<number>`coalesce(sum(coalesce(${benchmarkTrials.costUsd}, 0) + coalesce(${benchmarkTrials.judgeCostUsd}, 0)), 0)::float8` })
      .from(benchmarkTrials)
      .where(failed);
    const [judging] = await tx.select({ usd: sql<number>`coalesce(sum(${benchmarkTrials.judgeCostUsd}), 0)::float8` }).from(benchmarkTrials).where(unjudged);
    await addEarlier(tx, id, (answers?.usd ?? 0) + (judging?.usd ?? 0));
    await tx
      .update(benchmarkTrials)
      .set({ status: "pending", runId: null, error: null, output: null, finishedAt: null, costUsd: null, judgeCostUsd: null, attempt: sql`${benchmarkTrials.attempt} + 1` })
      .where(failed);
    await tx
      .update(benchmarkTrials)
      .set({ judgeError: null, judgeCostUsd: null, attempt: sql`${benchmarkTrials.attempt} + 1` })
      .where(unjudged);
  });
  await restart(ctx, id);
}

export async function deleteBenchmark(ctx: AppContext, projectId: string, id: string) {
  const row = await find(ctx, projectId, id);
  if (row.status === "running") throw new BenchmarkError(409, "Stop this benchmark first.");
  await waitUntilIdle(id);
  await ctx.db.delete(benchmarks).where(eq(benchmarks.id, id));
}

// ── Reading ───────────────────────────────────────────────────────────────

export async function listBenchmarks(ctx: AppContext, projectId: string) {
  const rows = await ctx.db.select().from(benchmarks).where(eq(benchmarks.projectId, projectId)).orderBy(desc(benchmarks.createdAt)).limit(100);
  if (!rows.length) return [];
  const counts = await ctx.db
    .select({
      id: benchmarkTrials.benchmarkId,
      total: sql<number>`count(*)::int`,
      finished: sql<number>`(count(*) filter (where ${benchmarkTrials.status} in ('done', 'error')))::int`,
      items: sql<number>`count(distinct ${benchmarkTrials.itemId})::int`,
      setups: sql<number>`count(distinct ${benchmarkTrials.setupId})::int`,
      spent: sql<number>`coalesce(sum(coalesce(${benchmarkTrials.costUsd}, 0) + coalesce(${benchmarkTrials.judgeCostUsd}, 0)), 0)::float8`,
    })
    .from(benchmarkTrials)
    .where(inArray(benchmarkTrials.benchmarkId, rows.map((row) => row.id)))
    .groupBy(benchmarkTrials.benchmarkId);
  const countOf = new Map(counts.map((row) => [row.id, row]));
  return rows.map((row) => {
    const n = countOf.get(row.id);
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      stopReason: row.stopReason,
      createdAt: row.createdAt,
      questions: n?.items ?? 0,
      setups: n?.setups ?? 0,
      trials: n?.total ?? 0,
      finished: n?.finished ?? 0,
      spentUsd: (n?.spent ?? 0) + row.earlierUsd,
      budgetUsd: row.budgetUsd,
    };
  });
}

/** The settings two setups differ in, so a comparison says what it compared. */
export function differences(a: Record<string, unknown>, b: Record<string, unknown>, sameInstructions: boolean) {
  const keys = ["architecture", "provider", "model", "web", "reasoningEffort", "thinking"];
  // A setting only one architecture has is part of the architecture, not another change.
  const changed = keys.filter((key) => a[key] !== b[key] && (a.architecture === b.architecture || (a[key] !== undefined && b[key] !== undefined)));
  return sameInstructions ? changed : [...changed, "instructions"];
}

export async function benchmarkDetail(ctx: AppContext, projectId: string, id: string) {
  const row = await find(ctx, projectId, id);
  const [items, setups, trials] = await Promise.all([
    ctx.db.select().from(benchmarkItems).where(eq(benchmarkItems.benchmarkId, id)).orderBy(asc(benchmarkItems.seq)),
    ctx.db.select().from(benchmarkSetups).where(eq(benchmarkSetups.benchmarkId, id)).orderBy(asc(benchmarkSetups.seq)),
    ctx.db.select().from(benchmarkTrials).where(eq(benchmarkTrials.benchmarkId, id)).orderBy(asc(benchmarkTrials.repeat)),
  ]);
  const results: TrialResult[] = trials;
  const first = setups[0];
  const instructionsOf = (setup: (typeof setups)[number]) => text(setup.input.instructions);
  const { spent } = await spending(ctx, id);
  return {
    benchmark: { id: row.id, name: row.name, repeats: row.repeats, budgetUsd: row.budgetUsd, spentUsd: spent, status: row.status, stopReason: row.stopReason, createdAt: row.createdAt, finishedAt: row.finishedAt },
    items: items.map(({ id: itemId, title, prompt, criteria }) => ({ id: itemId, title, prompt, criteria })),
    setups: setups.map((setup) => ({
      id: setup.id,
      label: setup.label,
      setup: setup.setup,
      instructions: instructionsOf(setup) || null,
      agentId: setup.agentId,
      revision: setup.revision,
      changes: first && setup.id !== first.id ? differences(first.setup, setup.setup, instructionsOf(first) === instructionsOf(setup)) : [],
    })),
    ranking: ranking(setups.map((setup) => setup.id), results),
    trials: trials.map(({ output: _output, checks: _checks, benchmarkId: _b, judgeRunId: _j, ...trial }) => trial),
    progress: {
      total: trials.length,
      finished: trials.filter((t) => t.status === "done" || t.status === "error").length,
      running: trials.filter((t) => t.status === "running").length,
      failed: trials.filter((t) => t.status === "error").length,
      unscored: trials.filter((t) => t.status === "done" && t.score === null).length,
      judgeFailed: trials.filter((t) => t.judgeError).length,
    },
  };
}

export async function trialDetail(ctx: AppContext, projectId: string, id: string, trialId: string) {
  await find(ctx, projectId, id);
  const [trial] = await ctx.db.select().from(benchmarkTrials).where(and(eq(benchmarkTrials.benchmarkId, id), eq(benchmarkTrials.id, trialId)));
  if (!trial) throw new BenchmarkError(404, "Answer not found");
  // AgentHub sends the run here too, where every step can be read.
  const [session] = trial.runId
    ? await ctx.db.select({ id: runs.id }).from(runs).where(and(eq(runs.projectId, projectId), eq(runs.externalId, `agenthub:${trial.runId}`)))
    : [];
  return { ...trial, lucidRunId: session?.id ?? null };
}
