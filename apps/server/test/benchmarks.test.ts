import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { AgentHubError, BENCHMARK_JUDGE_AGENT_ID } from "../src/agenthub";
import { createApp } from "../src/app";
import { type BenchmarkHub, type HubRun, type SetupInput, benchmarkHub, hubRun } from "../src/benchmarks/hub";
import { judgeInput, parseChecks, scoreOfChecks } from "../src/benchmarks/judge";
import { DEFAULT_QUESTIONS, GENERAL_CRITERIA, cleanQuestion } from "../src/benchmarks/questions";
import { type TrialResult, compare, ranking, setupResult } from "../src/benchmarks/results";
import { differences, resumeBenchmarks } from "../src/benchmarks/service";
import type { AppContext } from "../src/context";
import { openDb, schema } from "../src/db";
import { ensureDefaultProject } from "../src/keys";
import { LiveHub } from "../src/live";

type Start = { agentId: string; input: string; sessionId: string; idempotencyKey: string; metadata: Record<string, unknown> };
const ok = (text: string, extra: Partial<HubRun> = {}): HubRun => ({
  status: "completed", text, error: null, model: "m", inputTokens: 100, outputTokens: 50, reasoningTokens: 10, costUsd: 0.01, latencyMs: 2000, modelCalls: 2, toolCalls: 1, ...extra,
});
const running: HubRun = { ...ok(""), status: "running", text: null };
const failed = (error: string): HubRun => ({ ...ok(""), status: "failed", text: null, error, costUsd: null, outputTokens: null });

/** Judges an answer by what it says: "GOOD" meets every check, "HALF" the first half. */
const verdict = (input: string) => {
  const { checks, answer } = JSON.parse(input) as { checks: { number: number }[]; answer: string };
  return JSON.stringify({ checks: checks.map(({ number }, i) => ({ number, met: answer.includes("GOOD") || (answer.includes("HALF") && i < checks.length / 2), reason: `r${number}` })) });
};

function fakeHub(behave: { answer?: (start: Start, n: number) => HubRun; judge?: (start: Start, n: number) => HubRun; onStart?: (start: Start) => void; setupError?: AgentHubError } = {}) {
  const starts: Start[] = [];
  const setups: { input: SetupInput; confirm: boolean }[] = [];
  const cancelled: string[] = [];
  const byKey = new Map<string, string>();
  const hub: BenchmarkHub = {
    async options() {
      return { architectures: [{ framework: "Codex", label: "Codex", providers: ["OpenRouter"], changes: ["model"], unsandboxed: false }], instructions: "Shared.", providerKeys: [{ id: "key", name: "new key", provider: "OpenRouter" }] };
    },
    async createSetup(input, confirm) {
      if (behave.setupError) throw behave.setupError;
      setups.push({ input, confirm });
      const id = `agent-${input.framework}-${input.model}-${input.instructions ?? ""}`;
      return { agentId: id, revision: 1, fingerprint: id, setup: { architecture: input.framework, provider: "OpenRouter", model: input.model, instructions: input.instructions ? "custom" : "shared", web: true, unsandboxed: false } };
    },
    async start(start) {
      behave.onStart?.(start);
      const known = byKey.get(start.idempotencyKey);
      if (known) return known;
      starts.push(start);
      const id = `run-${starts.length}`;
      byKey.set(start.idempotencyKey, id);
      return id;
    },
    async read(runId) {
      const n = Number(runId.slice(4));
      const start = starts[n - 1]!;
      if (start.agentId === BENCHMARK_JUDGE_AGENT_ID) return behave.judge?.(start, n) ?? ok(verdict(start.input), { costUsd: 0.002 });
      return behave.answer?.(start, n) ?? ok("GOOD");
    },
    async cancel(runId) {
      cancelled.push(runId);
    },
  };
  return { hub, starts, setups, cancelled, answers: () => starts.filter((s) => s.agentId !== BENCHMARK_JUDGE_AGENT_ID) };
}

async function setup(fake = fakeHub(), options: { localMode?: boolean; projects?: string[] } = {}) {
  const { db } = await openDb();
  const projectId = await ensureDefaultProject(db);
  const ctx: AppContext = {
    db, live: new LiveHub(), localMode: options.localMode ?? true, defaultProjectId: projectId,
    log: { info() {}, warn() {}, error: console.error },
    benchmarks: { hub: fake.hub, projects: new Set(options.projects ?? []), pollMs: 5 },
  };
  const app = createApp(ctx);
  const call = async <T = any>(method: string, path: string, body?: unknown) => {
    const response = await app.request(`/api/benchmarks${path}`, { method, body: body ? JSON.stringify(body) : undefined, headers: { "content-type": "application/json" } });
    return { status: response.status, body: (await response.json()) as T };
  };
  const setupOf = (framework: string, extra = {}) => ({ framework, providerKeyId: "key", model: "openai/gpt-6-luna", ...extra });
  const create = (extra = {}) => call("POST", "", { questionIds: ["default:pens"], setups: [setupOf("Codex"), setupOf("Claude Code")], repeats: 1, budgetUsd: 5, ...extra });
  const until = async (id: string, done: (detail: any) => boolean) => {
    for (let i = 0; i < 400; i++) {
      const { body } = await call("GET", `/${id}`);
      if (done(body)) return body;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("timed out");
  };
  const finished = (id: string) => until(id, (d) => d.benchmark.status === "done");
  return { ctx, db, projectId, call, create, setupOf, until, finished, fake };
}

describe("questions", () => {
  it("come with checks that can be judged", () => {
    for (const { id, title, prompt, criteria } of DEFAULT_QUESTIONS) {
      expect(cleanQuestion({ title, prompt, criteria }), id).toEqual({ ok: true, question: { title, prompt, criteria } });
      expect(criteria.length).toBeGreaterThanOrEqual(3);
    }
    expect(DEFAULT_QUESTIONS[0]!.prompt).toBe("Find three ways to earn $1,000 online within 30 days with a $100 budget. Verify their feasibility.");
    expect(new Set(DEFAULT_QUESTIONS.map((q) => q.id)).size).toBe(DEFAULT_QUESTIONS.length);
  });

  it("has the right answer to its own puzzle", () => {
    const can = (n: number): boolean => n === 0 || [5, 8, 17].some((pack) => n >= pack && can(n - pack));
    expect([can(19), can(20), can(21), can(22), can(23), can(24)]).toEqual([false, true, true, true, true, true]);
  });

  it("can be written by the owner, listed and deleted, without touching the defaults", async () => {
    const { call } = await setup();
    const { body, status } = await call("POST", "/questions", { prompt: " What is 2 + 2?\nShow it. ", criteria: ["Says 4.", "  ", ""] });
    expect(status).toBe(201);
    expect(body.question).toMatchObject({ title: "What is 2 + 2?", criteria: ["Says 4."], custom: true });
    expect((await call("GET", "/questions")).body.questions[0].id).toBe(body.question.id);
    expect((await call("POST", "/questions", { prompt: "   " })).status).toBe(400);
    expect((await call("POST", "/questions", { prompt: "Any" })).body.question.criteria).toEqual(GENERAL_CRITERIA);
    await call("DELETE", `/questions/${body.question.id}`);
    await call("DELETE", "/questions/default:pens");
    const ids = (await call("GET", "/questions")).body.questions.map((q: any) => q.id);
    expect(ids).not.toContain(body.question.id);
    expect(ids).toContain("default:pens");
  });
});

describe("access", () => {
  it("is refused when hosted unless the account is named, for every route", async () => {
    const { ctx, projectId } = await setup(fakeHub(), { localMode: false });
    const { benchmarkRoutes } = await import("../src/benchmarks/routes");
    const { Hono } = await import("hono");
    const app = new Hono<{ Variables: { projectId: string } }>();
    app.use("*", async (c, next) => (c.set("projectId", projectId), next()));
    app.route("/", benchmarkRoutes(ctx));
    expect(await (await app.request("/access")).json()).toMatchObject({ enabled: false, projectId });
    for (const [method, path] of [["GET", "/"], ["GET", "/options"], ["GET", "/questions"], ["POST", "/questions"], ["POST", "/"], ["GET", "/x"], ["POST", "/x/stop"], ["POST", "/x/continue"], ["POST", "/x/retry"], ["DELETE", "/x"], ["GET", "/x/trials/y"]] as const) {
      expect((await app.request(path, { method })).status, `${method} ${path}`).toBe(403);
    }
    ctx.benchmarks!.projects.add(projectId);
    expect((await app.request("/options")).status).toBe(200);
  });

  it("says what is missing without an AgentHub key", async () => {
    const { ctx, call } = await setup();
    ctx.benchmarks = undefined;
    expect((await call("GET", "/access")).body).toMatchObject({ enabled: false, reason: expect.stringContaining("AGENTHUB_API_KEY") });
  });

  it("keeps one account's benchmarks from another", async () => {
    const { call, create, finished, db } = await setup();
    const { body } = await create();
    await finished(body.id);
    await db.insert(schema.projects).values({ id: "other", name: "Other" });
    await db.update(schema.benchmarks).set({ projectId: "other" }).where(eq(schema.benchmarks.id, body.id));
    for (const path of [`/${body.id}`, `/${body.id}/trials/x`]) expect((await call("GET", path)).status).toBe(404);
    for (const action of ["stop", "continue", "retry"]) expect((await call("POST", `/${body.id}/${action}`, {})).status).toBe(404);
    expect((await call("DELETE", `/${body.id}`)).status).toBe(404);
  });
});

describe("creating", () => {
  it("refuses what could not be a comparison", async () => {
    const { create, setupOf } = await setup();
    for (const [extra, reason] of [
      [{ questionIds: [] }, /at least one question/],
      [{ questionIds: ["nope"] }, /at least one question/],
      [{ setups: [setupOf("Codex")] }, /at least two setups/],
      [{ setups: [setupOf("Codex"), setupOf("Codex")] }, /Setups 1 and 2 are the same/],
      [{ setups: [setupOf("Codex"), setupOf("Codex", { model: " " })] }, /needs an architecture/],
      [{ budgetUsd: 0 }, /spending limit/],
      [{ budgetUsd: 51 }, /spending limit/],
      [{ budgetUsd: undefined }, /spending limit/],
    ] as const) {
      const { status, body } = await create(extra);
      expect(status, JSON.stringify(extra)).toBe(400);
      expect(body.error).toMatch(reason);
    }
  });

  it("passes on only what a setup may vary, and the owner's acceptance", async () => {
    const { create, setupOf, fake } = await setup();
    await create({ setups: [setupOf("Codex", { reasoningEffort: "high", mcpServerIds: ["x"], permission: "full access" }), setupOf("Claude Code")], acceptUnsandboxed: true });
    expect(fake.setups[0]).toEqual({ confirm: true, input: { framework: "Codex", providerKeyId: "key", model: "openai/gpt-6-luna", reasoningEffort: "high" } });
    expect(fake.setups[1]!.confirm).toBe(true);
    const second = await setup();
    await second.create();
    expect(second.fake.setups[0]!.confirm).toBe(false);
  });

  it("explains an architecture that needs accepting, and starts nothing", async () => {
    const fake = fakeHub({ setupError: new AgentHubError(409, "agent_authority_confirmation_required", "Confirm authority") });
    const { create, call } = await setup(fake);
    const { status, body } = await create();
    expect([status, body.error]).toEqual([400, expect.stringMatching(/unsandboxed/)]);
    expect(fake.starts).toEqual([]);
    expect((await call("GET", "")).body.benchmarks).toEqual([]);
  });
});

describe("running", () => {
  it("asks every setup every question the set number of times, and scores each answer", async () => {
    const fake = fakeHub({ answer: (s) => ok(s.agentId.includes("Codex") ? "GOOD" : "HALF") });
    const { create, finished, call } = await setup(fake);
    const { body } = await create({ questionIds: ["default:pens", "default:fact-check"], repeats: 2 });
    expect(body.trials).toBe(8);
    const detail = await finished(body.id);
    expect(fake.answers().length).toBe(8);
    expect(detail.progress).toMatchObject({ total: 8, finished: 8, failed: 0, unscored: 0 });
    const [best, other] = detail.ranking;
    expect(detail.setups.find((s: any) => s.id === best.setupId).label).toContain("Codex");
    expect(best.score).toBe(1);
    // Half of three checks is two of three, half of five is three of five, and each question counts once.
    expect(other.score).toBeCloseTo((2 / 3 + 3 / 5) / 2);
    expect(best).toMatchObject({ avgCostUsd: 0.01, avgLatencyMs: 2000, avgModelCalls: 2, avgToolCalls: 1, avgReasoningTokens: 10 });
    expect(detail.benchmark.spentUsd).toBeCloseTo(8 * 0.012);
    const trial = detail.trials.find((t: any) => t.setupId === other.setupId);
    const full = (await call("GET", `/${body.id}/trials/${trial.id}`)).body.trial;
    expect(full).toMatchObject({ output: "HALF", checks: expect.arrayContaining([{ met: true, reason: "r1" }]) });
    expect((await call("GET", "")).body.benchmarks[0]).toMatchObject({ status: "done", questions: 2, setups: 2, trials: 8, finished: 8 });
  });

  it("gives every trial its own conversation, and the judge nothing but the answer", async () => {
    const { create, finished, fake } = await setup();
    await finished((await create({ repeats: 3 })).body.id);
    expect(new Set(fake.starts.map((s) => s.sessionId)).size).toBe(fake.starts.length);
    expect(new Set(fake.starts.map((s) => s.idempotencyKey)).size).toBe(fake.starts.length);
    for (const judged of fake.starts.filter((s) => s.agentId === BENCHMARK_JUDGE_AGENT_ID)) {
      expect(Object.keys(JSON.parse(judged.input)).sort()).toEqual(["answer", "checks", "question"]);
      expect(judged.input).not.toMatch(/Codex|Claude|gpt-6/);
    }
  });

  it("finishes one round of everything before asking anything twice", async () => {
    const { create, finished, fake } = await setup();
    await finished((await create({ questionIds: ["default:pens", "default:trip"], repeats: 2 })).body.id);
    expect(fake.answers().map((s) => s.metadata.repeat)).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
  });

  it("never runs more than three at once", async () => {
    let open = 0;
    let most = 0;
    const left = new Map<string, number>();
    const fake = fakeHub({
      onStart: (s) => s.agentId !== BENCHMARK_JUDGE_AGENT_ID && (open++, (most = Math.max(most, open)), left.set(s.idempotencyKey, 3)),
      answer: (s) => {
        const n = left.get(s.idempotencyKey)! - 1;
        left.set(s.idempotencyKey, n);
        if (n > 0) return running;
        open--;
        return ok("GOOD");
      },
    });
    const { create, finished } = await setup(fake);
    await Promise.all([create({ repeats: 4 }), create({ repeats: 4, setups: [{ framework: "A", providerKeyId: "k", model: "a/b" }, { framework: "B", providerKeyId: "k", model: "a/b" }] })]).then((all) => Promise.all(all.map(({ body }) => finished(body.id))));
    expect(most).toBe(3);
  });

  it("counts a failed run as meeting none of the checks, and keeps its reason", async () => {
    const fake = fakeHub({ answer: (s) => (s.agentId.includes("Codex") ? failed("unexpected status 401 Unauthorized") : ok("GOOD")) });
    const { create, finished } = await setup(fake);
    const detail = await finished((await create()).body.id);
    const codex = detail.ranking.find((r: any) => detail.setups.find((s: any) => s.id === r.setupId).label.includes("Codex"));
    expect(codex).toMatchObject({ score: 0, failed: 1 });
    expect(detail.trials.find((t: any) => t.status === "error").error).toBe("unexpected status 401 Unauthorized");
  });

  it("tries a start again when AgentHub is unavailable, but not when it refuses", async () => {
    let busy = 2;
    const { create, finished } = await setup(fakeHub({ onStart: () => { if (busy-- > 0) throw new AgentHubError(503, null, "busy"); } }));
    expect((await finished((await create()).body.id)).progress.failed).toBe(0);
    let calls = 0;
    const refused = await setup(fakeHub({ onStart: (s) => { if (s.agentId.includes("Codex")) { calls++; throw new AgentHubError(422, "refused", "The text contradicts the agent"); } } }));
    const detail = await refused.finished((await refused.create()).body.id);
    expect([detail.progress.failed, calls]).toEqual([1, 1]);
  });

  it("asks the judge once more when its reply can't be read, then leaves the answer out of the score", async () => {
    let first = true;
    const recovered = await setup(fakeHub({ judge: (s) => (first ? ((first = false), ok("I think it's good", { costUsd: 0.002 })) : ok(verdict(s.input), { costUsd: 0.002 })) }));
    expect((await recovered.finished((await recovered.create()).body.id)).progress.unscored).toBe(0);
    const never = await setup(fakeHub({ judge: () => ok("no", { costUsd: 0.002 }) }));
    const detail = await never.finished((await never.create()).body.id);
    expect(detail.progress).toMatchObject({ finished: 2, failed: 0, unscored: 2, judgeFailed: 2 });
    expect(detail.ranking.map((r: any) => r.score)).toEqual([null, null]);
    expect(detail.benchmark.spentUsd).toBeCloseTo(2 * (0.01 + 0.004));
  });
});

describe("spending", () => {
  it("starts nothing more at the limit, finishes what is under way, and continues when raised", async () => {
    const { create, until, call, finished, fake } = await setup(fakeHub({ answer: () => ok("GOOD", { costUsd: 0.3 }) }));
    const { body } = await create({ repeats: 5, budgetUsd: 1 });
    const stopped = await until(body.id, (d) => d.benchmark.status === "stopped" && d.progress.running === 0 && d.progress.unscored === 0);
    expect(stopped.benchmark.stopReason).toBe("budget");
    expect(stopped.progress.finished).toBeGreaterThanOrEqual(2);
    expect(stopped.progress.finished).toBeLessThanOrEqual(5);
    expect(stopped.benchmark.spentUsd).toBeLessThan(1 + 3 * 0.31);
    const ran = fake.answers().length;
    expect((await call("POST", `/${body.id}/continue`, {})).status).toBe(400);
    expect((await call("POST", `/${body.id}/continue`, { budgetUsd: 10 })).status).toBe(200);
    const done = await finished(body.id);
    expect(done.progress).toMatchObject({ total: 10, finished: 10, unscored: 0 });
    expect(fake.answers().length).toBe(10);
    expect(ran).toBeLessThan(10);
  });

  it("keeps the answers that were under way when the limit was reached", async () => {
    let stopped = false;
    // The first answer spends the whole limit; the second only arrives once everything has stopped.
    const fake = fakeHub({ answer: (_s, n) => (n === 1 ? ok("GOOD", { costUsd: 2 }) : stopped ? ok("GOOD") : running) });
    const { create, until } = await setup(fake);
    const { body } = await create({ repeats: 2, budgetUsd: 1 });
    await until(body.id, (d) => d.benchmark.status === "stopped");
    stopped = true;
    const detail = await until(body.id, (d) => d.progress.running === 0 && d.progress.unscored === 0);
    expect(detail.progress.finished).toBe(fake.answers().length);
    expect(detail.progress.finished).toBeGreaterThan(1);
  });

  it("charges something for a run whose cost nobody knows, so a limit still holds", async () => {
    const { create, until } = await setup(fakeHub({ answer: () => ok("GOOD", { costUsd: null, model: "unknown/model" }) }));
    const { body } = await create({ repeats: 5, budgetUsd: 0.2 });
    const detail = await until(body.id, (d) => d.benchmark.status === "stopped" && d.progress.running === 0);
    expect(detail.benchmark.stopReason).toBe("budget");
  });
});

describe("stopping and retrying", () => {
  it("cancels what is running, and continuing asks those again as new runs", async () => {
    let hold = true;
    const { create, until, call, finished, fake } = await setup(fakeHub({ answer: () => (hold ? running : ok("GOOD")) }));
    const { body } = await create({ repeats: 2 });
    await until(body.id, (d) => d.progress.running === 3);
    await call("POST", `/${body.id}/stop`, {});
    expect(fake.cancelled.length).toBe(3);
    const stopped = (await call("GET", `/${body.id}`)).body;
    expect([stopped.benchmark.status, stopped.benchmark.stopReason, stopped.progress.running]).toEqual(["stopped", "owner", 0]);
    const keys = new Set(fake.answers().map((s) => s.idempotencyKey));
    hold = false;
    expect((await call("POST", `/${body.id}/continue`, {})).status).toBe(200);
    const done = await finished(body.id);
    expect(done.progress).toMatchObject({ finished: 4, failed: 0, unscored: 0 });
    expect(fake.answers().slice(3).every((s) => !keys.has(s.idempotencyKey))).toBe(true);
  });

  it("ignores what a cancelled run says afterwards", async () => {
    let cancelled = false;
    const { create, until, call, fake } = await setup(fakeHub({ answer: () => (cancelled ? failed("Run cancelled") : running) }));
    const { body } = await create();
    await until(body.id, (d) => d.progress.running === 2);
    const cancel = fake.hub.cancel;
    fake.hub.cancel = async (id) => { cancelled = true; await new Promise((r) => setTimeout(r, 40)); return cancel(id); };
    await call("POST", `/${body.id}/stop`, {});
    await new Promise((r) => setTimeout(r, 40));
    expect((await call("GET", `/${body.id}`)).body.trials.map((t: any) => [t.status, t.error])).toEqual([["pending", null], ["pending", null]]);
  });

  it("ignores a result that was already on its way when it was stopped", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const fake = fakeHub();
    let reading = 0;
    fake.hub.read = async () => {
      reading++;
      await held;
      return failed("Run cancelled");
    };
    const { create, call, ctx } = await setup(fake);
    const { body } = await create();
    while (reading < 2) await new Promise((r) => setTimeout(r, 5));
    await call("POST", `/${body.id}/stop`, {});
    release();
    await new Promise((r) => setTimeout(r, 60));
    expect((await call("GET", `/${body.id}`)).body.trials.map((t: any) => [t.status, t.error])).toEqual([["pending", null], ["pending", null]]);
    expect(ctx.benchmarks).toBeDefined();
  });

  it("cancels a run that started while the benchmark was being stopped", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const fake = fakeHub();
    const start = fake.hub.start;
    let starting = 0;
    fake.hub.start = async (request) => {
      starting++;
      await held;
      return start(request);
    };
    const { create, call } = await setup(fake);
    const { body } = await create();
    while (starting < 2) await new Promise((r) => setTimeout(r, 5));
    await call("POST", `/${body.id}/stop`, {});
    expect(fake.cancelled).toEqual([]);
    release();
    for (let i = 0; fake.cancelled.length < 2 && i < 100; i++) await new Promise((r) => setTimeout(r, 10));
    expect([...fake.cancelled].sort()).toEqual(["run-1", "run-2"]);
  });

  it("retries only what failed, and judges again what could not be judged", async () => {
    let broken = true;
    const { create, finished, call, fake } = await setup(
      fakeHub({ answer: (s) => (broken && s.agentId.includes("Codex") ? failed("boom") : ok("GOOD")), judge: (s) => (broken ? ok("unreadable") : ok(verdict(s.input))) }),
    );
    const { body } = await create();
    const before = await finished(body.id);
    expect(before.progress).toMatchObject({ failed: 1, judgeFailed: 1 });
    broken = false;
    const ran = fake.answers().length;
    expect((await call("POST", `/${body.id}/retry`, {})).status).toBe(200);
    const after = await finished(body.id);
    expect(after.progress).toMatchObject({ finished: 2, failed: 0, unscored: 0, judgeFailed: 0 });
    expect(fake.answers().length - ran).toBe(1);
  });

  it("refuses to change a benchmark that is running", async () => {
    let hold = true;
    const { create, call, until, finished } = await setup(fakeHub({ answer: () => (hold ? running : ok("GOOD")) }));
    const { body } = await create();
    await until(body.id, (d) => d.progress.running > 0);
    for (const action of ["continue", "retry"]) expect((await call("POST", `/${body.id}/${action}`, {})).status).toBe(409);
    expect((await call("DELETE", `/${body.id}`)).status).toBe(409);
    hold = false;
    await finished(body.id);
    expect((await call("DELETE", `/${body.id}`)).status).toBe(200);
    expect((await call("GET", "")).body.benchmarks).toEqual([]);
  });
});

describe("after a restart", () => {
  it("follows runs already started instead of starting them again, and judges what was left", async () => {
    const first = await setup(fakeHub({ answer: () => ok("GOOD") }));
    const { body } = await first.create();
    await first.finished(body.id);
    const trials = await first.db.select().from(schema.benchmarkTrials);
    const answered = trials[0]!;
    const unjudged = trials[1]!;
    await first.db.update(schema.benchmarks).set({ status: "running", finishedAt: null });
    await first.db.update(schema.benchmarkTrials).set({ status: "running", output: null, score: null, checks: null, finishedAt: null }).where(eq(schema.benchmarkTrials.id, answered.id));
    await first.db.update(schema.benchmarkTrials).set({ score: null, checks: null }).where(eq(schema.benchmarkTrials.id, unjudged.id));
    const ran = first.fake.answers().length;
    let asked = 0;
    const start = first.fake.hub.start;
    first.fake.hub.start = async (request) => {
      if (request.agentId !== BENCHMARK_JUDGE_AGENT_ID) asked++;
      return start(request);
    };
    await resumeBenchmarks(first.ctx);
    const detail = await first.finished(body.id);
    expect(detail.progress).toMatchObject({ finished: 2, unscored: 0 });
    expect([first.fake.answers().length, asked]).toEqual([ran, 0]);
  });

  it("does not resume an account that may no longer run benchmarks", async () => {
    const { ctx, create, finished, db, fake } = await setup();
    const { body } = await create();
    await finished(body.id);
    await db.update(schema.benchmarks).set({ status: "running" });
    await db.update(schema.benchmarkTrials).set({ status: "pending", runId: null, attempt: 2 });
    const ran = fake.starts.length;
    ctx.localMode = false;
    await resumeBenchmarks(ctx);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.starts.length).toBe(ran);
  });
});

describe("the Inbox", () => {
  it("does not treat benchmark runs or the judge's as problems of the agents it watches", async () => {
    const { ctx, create, finished, call, projectId } = await setup();
    const { body } = await create();
    const detail = await finished(body.id);
    const app = createApp(ctx);
    const at = new Date(Date.now() - 60_000);
    const send = async (id: string, agentId: string) => {
      await ctx.db.insert(schema.runs).values({ id, projectId, harness: "agenthub:X", externalId: `agenthub:${id}`, source: "api", status: "error", errorCount: 1, startedAt: at, endedAt: at, metadata: { agentId } });
      await ctx.db.insert(schema.steps).values({ id: `${id}-s`, projectId, runId: id, externalId: `${id}-s`, name: "call", kind: "tool", toolName: "search", status: "error", error: `boom ${agentId}`, startedAt: at });
    };
    for (const [id, agentId] of [["r1", detail.setups[0].agentId], ["r2", BENCHMARK_JUDGE_AGENT_ID], ["r3", "a-real-agent"]]) await send(id!, agentId!);
    const issues = (await (await app.request("/api/issues")).json()) as { issues: { error?: string; signature?: string }[] };
    expect(issues.issues.length).toBe(1);
    expect(JSON.stringify(issues.issues)).toContain("a-real-agent");
    // The runs themselves stay readable, one click from the answer.
    const trial = detail.trials[0];
    await ctx.db.update(schema.benchmarkTrials).set({ runId: "r1" }).where(eq(schema.benchmarkTrials.id, trial.id));
    expect((await call("GET", `/${body.id}/trials/${trial.id}`)).body.trial.lucidRunId).toBe("r1");
  });
});

describe("results", () => {
  const t = (setupId: string, itemId: string, repeat: number, score: number | null, extra: Partial<TrialResult> = {}): TrialResult => ({
    setupId, itemId, repeat, status: "done", score, costUsd: 0.01, latencyMs: 1000, inputTokens: 1, outputTokens: 1, reasoningTokens: null, modelCalls: null, toolCalls: null, ...extra,
  });

  it("counts each question once, however many answers it has", () => {
    const result = setupResult("a", [t("a", "q1", 1, 1), t("a", "q1", 2, 1), t("a", "q1", 3, 1), t("a", "q2", 1, 0)]);
    expect(result.score).toBe(0.5);
  });

  it("does not call a setup cheap because it fails for free", () => {
    const trials = [t("a", "q", 1, 1, { costUsd: 0.04 }), t("a", "q", 2, null, { status: "error", costUsd: 0, latencyMs: 1 }), t("a", "q", 3, null, { status: "error", costUsd: 0.02 })];
    expect(setupResult("a", trials)).toMatchObject({ avgCostUsd: 0.06, avgLatencyMs: 1000 });
    expect(setupResult("a", trials.slice(1)).avgCostUsd).toBeNull();
  });

  it("leaves unscored answers out and failed ones in", () => {
    expect(setupResult("a", [t("a", "q", 1, 1), t("a", "q", 2, null)]).score).toBe(1);
    expect(setupResult("a", [t("a", "q", 1, 1), t("a", "q", 2, null, { status: "error" })])).toMatchObject({ score: 0.5, failed: 1 });
    expect(setupResult("a", [t("a", "q", 1, null, { status: "pending" })]).score).toBeNull();
  });

  it("calls a difference clear only when it is bigger than the answers vary", () => {
    const steady = [1, 2, 3, 4].flatMap((r) => [t("a", "q", r, 0.9), t("b", "q", r, 0.5)]);
    expect(compare("a", "b", steady)).toMatchObject({ clear: true, pairs: 4 });
    const noisy = [1, 2, 3, 4].flatMap((r) => [t("a", "q", r, r % 2 ? 1 : 0.2), t("b", "q", r, r % 2 ? 0.3 : 0.8)]);
    expect(compare("a", "b", noisy)!.clear).toBe(false);
    expect(compare("a", "b", [1, 2, 3].flatMap((r) => [t("a", "q", r, 0.7), t("b", "q", r, 0.7)]))!.clear).toBe(false);
  });

  it("never calls a winner from one or two answers", () => {
    expect(compare("a", "b", [t("a", "q", 1, 1), t("b", "q", 1, 0)])).toEqual({ difference: 1, margin: null, pairs: 1, clear: false });
    expect(ranking(["a", "b"], [t("a", "q", 1, 1), t("b", "q", 1, 0)]).map((r) => r.tiedWithBest)).toEqual([false, true]);
  });

  it("compares answers to the same question, so a hard one counts against both", () => {
    const trials = [["q1", 0.9], ["q2", 0.5], ["q3", 0.2]].flatMap(([q, s]) => [t("a", q as string, 1, (s as number) + 0.1), t("b", q as string, 1, s as number)]);
    expect(compare("a", "b", trials)).toMatchObject({ pairs: 3, clear: true });
  });

  it("puts the cheaper first when two scored the same", () => {
    const rows = ranking(["dear", "cheap"], [t("dear", "q", 1, 1, { costUsd: 1 }), t("cheap", "q", 1, 1, { costUsd: 0.1 })]);
    expect(rows.map((r) => r.setupId)).toEqual(["cheap", "dear"]);
  });

  it("says what differs between two setups, counting an architecture's own settings as part of it", () => {
    const codex = { architecture: "Codex", provider: "OpenRouter", model: "m", web: true, reasoningEffort: "medium" };
    expect(differences(codex, { architecture: "Native Agent", provider: "OpenRouter", model: "m", web: true, thinking: false }, true)).toEqual(["architecture"]);
    expect(differences(codex, { ...codex, reasoningEffort: "high", model: "n" }, false)).toEqual(["model", "reasoningEffort", "instructions"]);
    expect(differences(codex, codex, true)).toEqual([]);
  });
});

describe("the judge", () => {
  it("is read only when it gives one verdict per check", () => {
    const good = '```json\n{"checks":[{"number":2,"met":false,"reason":"b"},{"number":1,"met":true,"reason":"a"}]}\n```';
    expect(parseChecks(good, 2)).toEqual([{ met: true, reason: "a" }, { met: false, reason: "b" }]);
    expect(scoreOfChecks(parseChecks(good, 2)!)).toBe(0.5);
    for (const bad of ["", "no json", "{", '{"checks":[]}', '{"checks":[{"number":1,"met":true}]}', '{"checks":[{"number":1,"met":true},{"number":1,"met":true}]}', '{"checks":[{"number":1,"met":"yes"},{"number":2,"met":true}]}', '{"checks":[null,null]}']) {
      expect(parseChecks(bad, 2), bad).toBeNull();
    }
  });

  it("gets a very long answer cut, and says so", () => {
    const { answer } = JSON.parse(judgeInput("q", ["c"], "x".repeat(100_000))) as { answer: string };
    expect(answer.length).toBeLessThan(61_000);
    expect(answer).toContain("[cut here]");
  });
});

describe("AgentHub", () => {
  it("is asked the way its API expects", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const logged: string[] = [];
    const queue = [reply({ architectures: [], instructions: "i", providerKeys: [{ id: "k", name: "n", provider: "OpenRouter", value: "never" }] }), reply({ agentId: "a", revision: 2, fingerprint: "f", setup: {} }, 201), reply({ id: "r1", warnings: ["no_session_id: x"] }, 202), reply({ error: { code: "c", message: "No." } }, 422)];
    const hub = benchmarkHub({ apiKey: "ah_live_test", baseUrl: "https://hub.test/", log: { warn: (line: string) => void logged.push(line) }, fetchImpl: (async (url: string, init: RequestInit) => (seen.push({ url, init }), queue.shift()!)) as unknown as typeof fetch });
    expect((await hub.options()).providerKeys).toEqual([{ id: "k", name: "n", provider: "OpenRouter" }]);
    await hub.createSetup({ framework: "Codex", providerKeyId: "k", model: "m" }, false);
    expect(await hub.start({ agentId: "a", input: "q", sessionId: "s", idempotencyKey: "key", metadata: { trialId: "t" } })).toBe("r1");
    expect(logged).toEqual(["[benchmarks] run r1 warnings: no_session_id: x"]);
    await expect(hub.cancel("r/1")).rejects.toMatchObject({ status: 422, code: "c", message: "No." });
    expect(seen.map(({ url, init }) => `${init.method} ${url}`)).toEqual(["GET https://hub.test/v1/benchmark-setups", "POST https://hub.test/v1/benchmark-setups", "POST https://hub.test/v1/runs", "POST https://hub.test/v1/runs/r%2F1/cancel"]);
    expect(JSON.parse(String(seen[1]!.init.body))).toEqual({ framework: "Codex", providerKeyId: "k", model: "m", confirmAuthority: false });
    expect(JSON.parse(String(seen[2]!.init.body))).toEqual({ agentId: "a", input: "q", sessionId: "s", async: true, metadata: { source: "lucid-benchmark", trialId: "t" } });
    expect((seen[2]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("key");
  });

  it("reports a run the same way whatever ran it", () => {
    const data = {
      status: "completed", output: "Answer", model: "m", latencyMs: 5, costUsd: 0.2, usage: { input_tokens: 10, output_tokens: 4 },
      details: { rawData: { response: { rounds: [{ reasoningTokens: 3 }, { reasoningTokens: 4 }], steps: [{ type: "reasoning" }, { type: "tool_call" }, { type: "tool_result" }, { type: "tool_call" }] } } },
    };
    expect(hubRun({ data })).toEqual({ status: "completed", text: "Answer", error: null, model: "m", inputTokens: 10, outputTokens: 4, reasoningTokens: 7, costUsd: 0.2, latencyMs: 5, modelCalls: 2, toolCalls: 2 });
    for (const status of ["queued", "running", "waiting", ""]) expect(hubRun({ data: { status } }).status).toBe("running");
    expect(hubRun({ data: { status: "completed", output: "  " } })).toMatchObject({ status: "failed", error: expect.stringContaining("without an answer") });
    expect(hubRun({ data: { status: "requires_action", output: "?" } })).toMatchObject({ status: "failed", error: expect.stringContaining("stopped to ask") });
    expect(hubRun({ data: { status: "failed", errorMessage: "401", output: "partial" } })).toMatchObject({ status: "failed", error: "401" });
    expect(hubRun({ data: { status: "completed", output: "x" } })).toMatchObject({ costUsd: null, modelCalls: null, toolCalls: null });
  });
});
