import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { AgentHubError, type AgentHubClient, agentHubClient, agentHubFromEnv, DIAGNOSIS_AGENT_ID } from "../src/agenthub";
import { MUSE_SPARK } from "../src/ai";
import { createApp } from "../src/app";
import type { AppContext } from "../src/context";
import { openDb, schema } from "../src/db";
import type { ChatClient, ChatRequest } from "../src/arena/llm";
import { AUTO_PER_DAY, parseDiagnosis } from "../src/explain";
import { ensureDefaultProject } from "../src/keys";
import { LiveHub } from "../src/live";

type Diagnosis = { status: string; title?: string; summary?: string | null; fix?: string; model?: string; error?: string; auto?: boolean; inputTokens?: number; outputTokens?: number; latencyMs?: number };
type Issue = { id: string; title: string; runs: number; toolName: string | null; diagnosis: Diagnosis | null; ignored: boolean };

/** The Inbox's own passes: grouping by cause, and rating what matters. */
const isGrouping = (request: ChatRequest) => /^You (sort an AI agent's problems|help the owner of AI agents decide)/.test(String(request.messages[0]?.content));

async function setup(diagnoser: ChatClient | undefined, agentHub?: AgentHubClient) {
  const { db } = await openDb();
  const projectId = await ensureDefaultProject(db);
  // The passes that group by cause and rate importance find nothing here; the model sees only diagnoses.
  const chat: ChatClient | undefined = diagnoser && (async (request) => (isGrouping(request) ? { text: '{"groups": [], "ratings": []}', latencyMs: 1 } : diagnoser(request)));
  const ctx: AppContext = {
    db,
    live: new LiveHub(),
    localMode: true,
    defaultProjectId: projectId,
    log: { info() {}, warn() {}, error: console.error },
    chat,
    ai: chat ? { provider: "baseten", model: MUSE_SPARK, onlyModel: true } : undefined,
    agentHub,
  };
  const app = createApp(ctx);
  const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  /** The same tool failing the same way in each of these runs. */
  const fail = async (tool: string, error: string, prompts: string[]) => {
    for (const prompt of prompts) {
      await post("/v1/hooks/claude-code", { hook_event_name: "UserPromptSubmit", session_id: "s1", prompt_id: prompt, prompt: `Count the lines (${prompt})` });
      await post("/v1/hooks/claude-code", { hook_event_name: "PostToolUseFailure", session_id: "s1", prompt_id: prompt, tool_name: tool, tool_use_id: `t-${tool}-${prompt}`, error });
    }
  };
  // A recurring problem (two runs), and a one-off.
  await fail("Bash", "wc: command not found", ["p1", "p2"]);
  await fail("Read", "EACCES: permission denied", ["p3"]);
  type Inbox = { issues: Issue[]; diagnosisModel: string | null; autoDiagnose: boolean; grouping: boolean };
  /** The Inbox once new problems are grouped by cause: diagnoses wait for that. */
  const issues = async () => {
    for (;;) {
      const inbox = (await (await app.request("/api/issues")).json()) as Inbox;
      if (!inbox.grouping) return inbox;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const diagnose = (id: string) => post(`/api/issues/${id}/diagnose`, {});
  return { app, db, projectId, fail, issues, diagnose };
}

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean) {
  for (let i = 0; i < 100; i++) {
    const value = await read();
    if (ok(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return read();
}

const REPLY = '```json\n{"title": "Unix command used on Windows.", "summary": "Your agent kept retrying a step that can never work here.", "why": "The agent ran wc, which Windows lacks.", "fix": "Add \\"Use PowerShell commands\\" to CLAUDE.md."}\n```';

describe("Inbox diagnoses by Muse Spark", () => {
  it("diagnoses a recurring problem by itself, once, from its evidence, and keeps what it cost", async () => {
    const asked: ChatRequest[] = [];
    const chat: ChatClient = async (request) => {
      asked.push(request);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { text: REPLY, inputTokens: 640, outputTokens: 120, latencyMs: 2300 };
    };
    const { issues, diagnose } = await setup(chat);

    // Opening the Inbox starts it; opening it again while it runs doesn't pay twice.
    const first = await issues();
    await issues();
    expect(first.diagnosisModel).toBe(MUSE_SPARK);
    const recurring = first.issues.find((i) => i.runs === 2)!;
    const oneOff = first.issues.find((i) => i.runs === 1)!;
    expect(recurring.diagnosis).toEqual({ status: "pending" });
    const later = await until(issues, (r) => r.issues.find((i) => i.id === recurring.id)?.diagnosis?.status === "ready");
    expect(later.issues.find((i) => i.id === recurring.id)!.diagnosis).toMatchObject({
      status: "ready",
      title: "Unix command used on Windows",
      summary: "Your agent kept retrying a step that can never work here.",
      why: "The agent ran wc, which Windows lacks.",
      fix: 'Add "Use PowerShell commands" to CLAUDE.md.',
      model: MUSE_SPARK,
      auto: true,
      inputTokens: 640,
      outputTokens: 120,
      latencyMs: 2300,
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ model: MUSE_SPARK, json: true, reasoningEffort: "low" });
    const evidence = String(asked[0]!.messages[1]!.content);
    expect(evidence).toContain("wc: command not found");
    expect(evidence).toContain('tool "Bash"');
    expect(evidence).toContain("Failed 2 times across 2 runs");

    // A one-off waits for the button.
    expect(later.issues.find((i) => i.id === oneOff.id)!.diagnosis).toBeNull();

    // Once diagnosed, opening the Inbox never runs it again; Run again does, as a click.
    await issues();
    expect(asked).toHaveLength(1);
    expect(await (await diagnose(recurring.id)).json()).toEqual({ diagnosis: { status: "pending" } });
    await diagnose(recurring.id);
    const again = await until(issues, (r) => asked.length === 2 && r.issues.find((i) => i.id === recurring.id)?.diagnosis?.status === "ready");
    expect(again.issues.find((i) => i.id === recurring.id)!.diagnosis).toMatchObject({ auto: false });
    expect(asked).toHaveLength(2);
  });

  it("says when the model failed, doesn't retry by itself, and lets it be asked again", async () => {
    let fail = true;
    let calls = 0;
    const { issues, diagnose } = await setup(async () => {
      calls++;
      if (fail) throw new Error("429: rate limited");
      return { text: '{"title": "A", "why": "B", "fix": "C"}', latencyMs: 5 };
    });
    const issue = (await issues()).issues.find((i) => i.runs === 2)!;
    const failed = await until(issues, (r) => r.issues.find((i) => i.id === issue.id)?.diagnosis?.status === "failed");
    const shown = failed.issues.find((i) => i.id === issue.id)!;
    expect(shown.diagnosis).toMatchObject({ status: "failed", error: "429: rate limited", auto: true });
    expect(shown.title).toBeTruthy(); // the rule-based text still shows
    await issues();
    expect(calls).toBe(1);

    fail = false;
    await diagnose(issue.id);
    const fixed = await until(issues, (r) => r.issues.find((i) => i.id === issue.id)?.diagnosis?.status === "ready");
    expect(fixed.issues.find((i) => i.id === issue.id)!.diagnosis).toMatchObject({ status: "ready", title: "A", summary: null });
  });

  it("stops at the daily cap, counting only the last 24 hours", async () => {
    const asked: ChatRequest[] = [];
    const { db, projectId, fail, issues, diagnose } = await setup(async (request) => {
      asked.push(request);
      return { text: '{"title": "A", "why": "B", "fix": "C"}', latencyMs: 5 };
    });
    await fail("Grep", "regex parse error", ["p4", "p5"]);
    // One automatic diagnosis left today; older ones no longer count, and clicks never do.
    const old = new Date(Date.now() - 25 * 3600_000);
    await db.insert(schema.issueExplanations).values([
      ...Array.from({ length: AUTO_PER_DAY - 1 }, (_, i) => ({ projectId, issueId: `today-${i}`, model: MUSE_SPARK, status: "ready", auto: true })),
      ...Array.from({ length: AUTO_PER_DAY }, (_, i) => ({ projectId, issueId: `old-${i}`, model: MUSE_SPARK, status: "ready", auto: true, createdAt: old })),
      { projectId, issueId: "clicked", model: MUSE_SPARK, status: "ready", auto: false },
    ]);

    const first = await issues();
    const recurring = first.issues.filter((i) => i.runs === 2);
    expect(recurring).toHaveLength(2);
    expect(recurring.map((i) => i.diagnosis?.status ?? "none").sort()).toEqual(["none", "pending"]);
    const done = await until(issues, (r) => r.issues.some((i) => i.diagnosis?.status === "ready"));
    expect(asked).toHaveLength(1);
    // The cap is spent: the other one waits for a click, which still works.
    const waiting = done.issues.find((i) => i.runs === 2 && !i.diagnosis)!;
    await issues();
    expect(asked).toHaveLength(1);
    await diagnose(waiting.id);
    await until(async () => asked.length, (n) => n === 2);
    expect(asked).toHaveLength(2);
  });

  it("diagnoses nothing by itself with the switch off, or for an ignored problem", async () => {
    let calls = 0;
    const { app, fail, issues, diagnose } = await setup(async () => {
      calls++;
      return { text: '{"title": "A", "why": "B", "fix": "C"}', latencyMs: 5 };
    });
    const post = (path: string) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

    // Off: nothing starts, the Diagnose button still works, and the setting sticks.
    expect(await (await post("/api/settings/auto-diagnose/off")).json()).toEqual({ autoDiagnose: false });
    const off = await issues();
    expect(off).toMatchObject({ autoDiagnose: false });
    const recurring = off.issues.find((i) => i.runs === 2)!;
    expect(recurring.diagnosis).toBeNull();
    await diagnose(recurring.id);
    await until(async () => calls, (n) => n === 1);

    // Ignored: out of the badge's count and never diagnosed by itself, even with the switch back on.
    await fail("Grep", "regex parse error", ["p4", "p5"]);
    const grep = (await issues()).issues.find((i) => i.toolName === "Grep")!;
    expect((await post(`/api/issues/${grep.id}/ignore`)).status).toBe(200);
    await post("/api/settings/auto-diagnose/on");
    const on = await issues();
    expect(on.autoDiagnose).toBe(true);
    expect(on.issues.find((i) => i.id === grep.id)).toMatchObject({ ignored: true, diagnosis: null });
    expect(calls).toBe(1);

    // Restored, it's back and gets diagnosed.
    await post(`/api/issues/${grep.id}/restore`);
    expect((await issues()).issues.find((i) => i.id === grep.id)).toMatchObject({ ignored: false, diagnosis: { status: "pending" } });
    await until(async () => calls, (n) => n === 2);
    expect((await post("/api/issues/no-such-problem/ignore")).status).toBe(404);
  });

  it("refuses without a model key, for unknown problems, and for form posts", async () => {
    const off = await setup(undefined);
    const issue = (await off.issues()).issues.find((i) => i.runs === 2)!;
    expect((await off.issues()).diagnosisModel).toBeNull();
    expect((await off.diagnose(issue.id)).status).toBe(409);

    const on = await setup(async () => ({ text: "{}", latencyMs: 1 }));
    expect((await on.diagnose("no-such-problem")).status).toBe(404);
    const form = await on.app.request(`/api/issues/${issue.id}/diagnose`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "a=1" });
    expect(form.status).toBe(415);
  });

  it("reads the model's JSON even with fences or chatter around it", () => {
    expect(parseDiagnosis('Sure! {"title": "A", "why": "B", "fix": "C"} Hope that helps')).toEqual({ title: "A", summary: null, why: "B", fix: "C", lesson: null, manual: null });
    // The lesson the agent would get, and the settings change only the owner should make.
    expect(parseDiagnosis('{"title": "A", "why": "B", "fix": "C", "lesson": "In cron runs, never use execute_code.", "manual": ""}')).toMatchObject({
      lesson: "In cron runs, never use execute_code.",
      manual: null,
    });
    expect(parseDiagnosis('{"title": "A", "why": "", "fix": "C"}')).toBeNull();
    expect(parseDiagnosis("no json here")).toBeNull();
  });
});

/** A /v1/runs reply as AgentHub sends it (output.text is the agent's JSON). */
const agentHubRun = (text: string, extra: Record<string, unknown> = {}) => ({
  id: "run_123",
  object: "agenthub.run",
  agentId: DIAGNOSIS_AGENT_ID,
  status: "completed",
  model: "meta/muse-spark-1.3",
  output: { text },
  usage: { input_tokens: 2039, output_tokens: 979 },
  attempts: [{ costUsd: 0.0067 }],
  latencyMs: 4964,
  ...extra,
});

type Sent = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

/** An AgentHub client whose fetch answers with `reply` and records what was sent. */
function mockAgentHub(reply: (sent: Sent) => { status?: number; body: unknown }, log?: Pick<Console, "warn">) {
  const sent: Sent[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const call = { url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
    sent.push(call);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const { status = 200, body } = reply(call);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { sent, client: agentHubClient({ apiKey: "ah_live_test", fetchImpl, log }) };
}

describe("Inbox diagnoses on AgentHub", () => {
  const ANSWER = '{"title": "Missing program needed to run tests", "summary": "Your agent never ran the tests.", "why": "wc is not installed.", "fix": "Install it.", "lesson": "", "manual": "Install wc on the agent machine."}';

  it("sends the evidence to the diagnosis agent by id and keeps the run id, model and cost", async () => {
    const { sent, client } = mockAgentHub(() => ({ body: agentHubRun(ANSWER) }));
    // No model key at all: AgentHub alone turns diagnoses on.
    const { db, projectId, issues, diagnose } = await setup(undefined, client);

    const first = await issues();
    expect(first.diagnosisModel).toBe("AgentHub");
    const recurring = first.issues.find((i) => i.runs === 2)!;
    const ready = await until(issues, (r) => r.issues.find((i) => i.id === recurring.id)?.diagnosis?.status === "ready");
    expect(ready.issues.find((i) => i.id === recurring.id)!.diagnosis).toMatchObject({
      status: "ready",
      title: "Missing program needed to run tests",
      manual: "Install wc on the agent machine.",
      model: "meta/muse-spark-1.3",
      auto: true,
      inputTokens: 2039,
      outputTokens: 979,
      latencyMs: 4964,
    });

    expect(sent).toHaveLength(1);
    const call = sent[0]!;
    expect(call.url).toBe("https://agenthub.ahusam.com/v1/runs");
    expect(call.headers.authorization).toBe("Bearer ah_live_test");
    expect(call.headers["idempotency-key"]).toMatch(/^lucid-diagnosis-[0-9a-f-]{36}$/);
    expect(call.body).toMatchObject({
      agentId: DIAGNOSIS_AGENT_ID,
      sessionId: `lucid:${projectId}:${recurring.id}`,
      context: { source: "lucid", kind: "inbox_diagnosis", projectId, issueId: recurring.id },
      metadata: { source: "lucid", feature: "inbox_diagnosis" },
    });
    // Only the evidence: the instructions live on the agent.
    expect(call.body.input).toContain("wc: command not found");
    expect(call.body.input).toContain('tool "Bash"');
    expect(call.body).not.toHaveProperty("messages");
    expect(String(call.body.input)).not.toContain("You are Lucid's failure analyst");

    const [row] = await db.select().from(schema.issueExplanations).where(eq(schema.issueExplanations.issueId, recurring.id));
    expect(row).toMatchObject({ runId: "run_123", status: "ready" });

    // Asking again: the same conversation, a new attempt.
    await diagnose(recurring.id);
    await until(async () => sent.length, (n) => n === 2);
    expect(sent[1]!.body.sessionId).toBe(sent[0]!.body.sessionId);
    expect(sent[1]!.headers["idempotency-key"]).not.toBe(call.headers["idempotency-key"]);
  });

  it("prefers AgentHub over Lucid's own model key when both are set", async () => {
    const asked: ChatRequest[] = [];
    const { sent, client } = mockAgentHub(() => ({ body: agentHubRun(ANSWER) }));
    const { issues } = await setup(async (request) => {
      asked.push(request);
      return { text: REPLY, latencyMs: 1 };
    }, client);
    const recurring = (await issues()).issues.find((i) => i.runs === 2)!;
    await until(issues, (r) => r.issues.find((i) => i.id === recurring.id)?.diagnosis?.status === "ready");
    expect(sent).toHaveLength(1);
    expect(asked).toHaveLength(0);
  });

  it("saves AgentHub's error, with its run id, and logs run warnings", async () => {
    const warned: string[] = [];
    const log = { warn: (line: string) => warned.push(line) };
    const refused = mockAgentHub(() => ({ status: 422, body: { error: { code: "request_contradicts_agent", message: "The input contradicts the agent's settings." } } }), log);
    const { issues } = await setup(undefined, refused.client);
    const recurring = (await issues()).issues.find((i) => i.runs === 2)!;
    const failed = await until(issues, (r) => r.issues.find((i) => i.id === recurring.id)?.diagnosis?.status === "failed");
    expect(failed.issues.find((i) => i.id === recurring.id)!.diagnosis).toMatchObject({ status: "failed", model: "AgentHub" });
    expect(failed.issues.find((i) => i.id === recurring.id)!.diagnosis!.error).toContain("request_contradicts_agent");

    const { client } = mockAgentHub(() => ({ body: agentHubRun(ANSWER, { warnings: ["no_session_id: the run had no continuity"] }) }), log);
    const run = await client.run({ agentId: DIAGNOSIS_AGENT_ID, sessionId: "s", input: "x", idempotencyKey: "k" });
    expect(run.warnings).toEqual(["no_session_id: the run had no continuity"]);
    expect(warned.join("\n")).toContain("no_session_id");
  });

  it("treats a run that didn't complete as an error, with the run id", async () => {
    const { client } = mockAgentHub(() => ({ body: agentHubRun("", { status: "failed", error: { code: "provider_timeout", message: "The provider timed out." } }) }));
    const error = await client.run({ agentId: DIAGNOSIS_AGENT_ID, sessionId: "s", input: "x", idempotencyKey: "k" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentHubError);
    expect(error).toMatchObject({ runId: "run_123" });
    expect(String((error as Error).message)).toContain("The provider timed out.");
  });

  it("is on only with AGENTHUB_API_KEY, and honors AGENTHUB_BASE_URL", async () => {
    expect(agentHubFromEnv(() => undefined)).toBeUndefined();
    expect(agentHubFromEnv((name) => (name === "AGENTHUB_API_KEY" ? "  " : undefined))).toBeUndefined();
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(agentHubRun(ANSWER)), { status: 200 });
    }) as typeof fetch;
    const env: Record<string, string> = { AGENTHUB_API_KEY: "ah_live_x", AGENTHUB_BASE_URL: "https://hub.example/" };
    const hub = agentHubFromEnv((name) => env[name], { fetchImpl })!;
    await hub.run({ agentId: DIAGNOSIS_AGENT_ID, sessionId: "s", input: "x", idempotencyKey: "k" });
    expect(urls).toEqual(["https://hub.example/v1/runs"]);
  });
});
