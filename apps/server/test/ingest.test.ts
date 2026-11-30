import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { AppContext } from "../src/context";
import { openDb, schema } from "../src/db";
import { createApiKey, ensureDefaultProject } from "../src/keys";
import { LiveHub } from "../src/live";
import { encodeTraces } from "../src/otlpProto";

const fixtures = join(import.meta.dirname, "../../../packages/normalize/test/fixtures");
const lines = (name: string) =>
  readFileSync(join(fixtures, name), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);

type RunRow = { id: string; name: string; status: string; costUsd: number | null; llmCallCount: number; toolCallCount: number; errorCount: number };
type StepRow = { externalId: string; kind: string; status: string; costUsd: number | null; costSource: string | null; durationMs: number | null; parentExternalId: string | null; error: string | null };

async function setup(localMode = true) {
  const { db } = await openDb();
  const projectId = await ensureDefaultProject(db);
  const live = new LiveHub();
  const ctx: AppContext = { db, live, localMode, defaultProjectId: projectId, log: { info() {}, warn() {}, error: console.error } };
  const app = createApp(ctx);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
  const get = async <T>(path: string) => (await (await app.request(path)).json()) as T;
  return { app, db, projectId, live, post, get };
}

describe("ingest → runs", () => {
  let env: Awaited<ReturnType<typeof setup>>;
  const main = lines("claude-session.jsonl");

  beforeAll(async () => {
    env = await setup();
  });

  it("accepts a transcript in two chunks and resends without duplicates", async () => {
    const first = await env.post("/v1/transcripts", { harness: "claude-code", fileKey: "sess-1", file: { kind: "main" }, startLine: 0, lines: main.slice(0, 6) });
    expect(await first.json()).toMatchObject({ lineCount: 6 });
    // Overlapping resend: lines 4..end. The server skips what it already has.
    const second = await env.post("/v1/transcripts", { harness: "claude-code", fileKey: "sess-1", file: { kind: "main" }, startLine: 4, lines: main.slice(4) });
    expect(await second.json()).toMatchObject({ lineCount: main.length });
    const gap = await env.post("/v1/transcripts", { harness: "claude-code", fileKey: "sess-1", file: { kind: "main" }, startLine: 99, lines: [{}] });
    expect(gap.status).toBe(409);
    expect(await gap.json()).toMatchObject({ expectedStartLine: main.length });

    const { runs } = await env.get<{ runs: RunRow[] }>("/api/runs");
    expect(runs.map((run) => run.name).sort()).toEqual(["Count the lines in README.md", "Explore the repo for tests"]);
    const count = runs.find((run) => run.name.startsWith("Count"))!;
    expect(count).toMatchObject({ status: "ok", llmCallCount: 3, toolCallCount: 2, errorCount: 1 });
  });

  it("attaches the sub-agent transcript under its Agent step", async () => {
    const sub = lines("claude-subagent.jsonl");
    await env.post("/v1/transcripts", {
      harness: "claude-code",
      fileKey: "sess-1/agent-a",
      file: { kind: "subagent", agentId: "agent-a", parentToolUseId: "toolu_3", description: "Find the test files" },
      startLine: 0,
      lines: sub,
    });
    const { runs } = await env.get<{ runs: RunRow[] }>("/api/runs");
    expect(runs).toHaveLength(2);
    const explore = runs.find((run) => run.name.startsWith("Explore"))!;
    const detail = await env.get<{ steps: StepRow[] }>(`/api/runs/${explore.id}`);
    expect(detail.steps.find((s) => s.externalId === "toolu_3")).toMatchObject({ kind: "agent", status: "ok" });
    expect(detail.steps.find((s) => s.externalId === "req_s1")).toMatchObject({ kind: "llm", parentExternalId: "toolu_3" });
  });

  it("merges hooks and OTel events into the same run instead of duplicating steps", async () => {
    await env.post("/v1/hooks/claude-code", {
      hook_event_name: "PostToolUseFailure",
      session_id: "sess-1",
      prompt_id: "prompt-1",
      tool_name: "Bash",
      tool_use_id: "toolu_2",
      error: "wc: command not found",
      duration_ms: 31,
    });
    const nanos = `${BigInt(Date.parse("2026-10-27T10:00:02.500Z")) * 1_000_000n}`;
    const attr = (key: string, value: string | number) => ({ key, value: typeof value === "string" ? { stringValue: value } : { doubleValue: value } });
    await env.post("/v1/logs", {
      resourceLogs: [
        {
          resource: { attributes: [attr("service.name", "claude-code")] },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: nanos,
                  body: { stringValue: "claude_code.api_request" },
                  attributes: [attr("event.name", "api_request"), attr("session.id", "sess-1"), attr("prompt.id", "prompt-1"), attr("request_id", "req_1"), attr("model", "claude-sonnet-4-5"), attr("cost_usd", 0.0123), attr("duration_ms", 2300)],
                },
              ],
            },
          ],
        },
      ],
    });
    const { runs } = await env.get<{ runs: RunRow[] }>("/api/runs");
    expect(runs).toHaveLength(2);
    const count = runs.find((run) => run.name.startsWith("Count"))!;
    expect(count.llmCallCount).toBe(3);
    expect(count.costUsd).toBeCloseTo(0.0123);
    const detail = await env.get<{ steps: StepRow[] }>(`/api/runs/${count.id}`);
    expect(detail.steps.find((s) => s.externalId === "req_1")).toMatchObject({ costSource: "reported", durationMs: 2300 });
    expect(detail.steps.find((s) => s.externalId === "toolu_2")).toMatchObject({ status: "error", durationMs: 31 });
  });

  it("decodes OTLP protobuf traces", async () => {
    const hex = (n: number, len: number) => n.toString(16).padStart(len, "0");
    const body = encodeTraces({
      resourceSpans: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "support-bot" } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: hex(7, 32),
                  spanId: hex(1, 16),
                  name: "chat gpt-5-mini",
                  startTimeUnixNano: "1793095200000000000",
                  endTimeUnixNano: "1793095201000000000",
                  attributes: [
                    { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
                    { key: "gen_ai.request.model", value: { stringValue: "gpt-5-mini" } },
                    { key: "gen_ai.input.messages", value: { stringValue: JSON.stringify([{ role: "user", content: "Hello from protobuf" }]) } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const response = await env.app.request("/otlp/v1/traces", {
      method: "POST",
      body: Buffer.from(body),
      headers: { "content-type": "application/x-protobuf" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("protobuf");
    const { runs } = await env.get<{ runs: (RunRow & { harness: string })[] }>("/api/runs?harness=support-bot");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ name: "Hello from protobuf", status: "ok" });
  });

  it("filters runs by status and search text", async () => {
    const errors = await env.get<{ runs: RunRow[] }>("/api/runs?status=error");
    expect(errors.runs.map((run) => run.name)).toEqual(["Count the lines in README.md"]);
    const search = await env.get<{ runs: RunRow[] }>("/api/runs?q=protobuf");
    expect(search.runs).toHaveLength(1);
  });

  it("stores transcripts that contain NUL characters (binary tool output)", async () => {
    const nul = String.fromCharCode(0);
    const response = await env.post("/v1/transcripts", {
      harness: "claude-code",
      fileKey: "sess-nul",
      file: { kind: "main" },
      startLine: 0,
      lines: [
        { type: "user", promptId: "p-nul", sessionId: "sess-nul", timestamp: "2026-10-27T12:00:00Z", message: { role: "user", content: `read the binary${nul}file` } },
        { type: "assistant", requestId: "req_nul", sessionId: "sess-nul", timestamp: "2026-10-27T12:00:01Z", message: { id: "m", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_nul", name: "Read", input: { file_path: "a.bin" } }] } },
        { type: "user", promptId: "p-nul", sessionId: "sess-nul", timestamp: "2026-10-27T12:00:02Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_nul", content: `PK${nul}${nul}\u0003\u0004` }] } },
      ],
    });
    expect(response.status).toBe(200);
    const { runs } = await env.get<{ runs: RunRow[] }>("/api/runs?q=binary");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.name).toBe("read the binary�file");
  });

  it("publishes live updates", async () => {
    const seen: string[][] = [];
    const stop = env.live.subscribe(env.projectId, (runIds) => seen.push(runIds));
    await env.post("/v1/hooks/claude-code", { hook_event_name: "Stop", session_id: "sess-1", prompt_id: "prompt-2", last_assistant_message: "Done" });
    stop();
    expect(seen).toHaveLength(1);
  });
});

describe("Hermes", () => {
  const T0 = 1_793_100_000;
  const TURN = "sess-h:task:1";
  it("turns plugin batches into a run, and skips imported sessions it already has live", async () => {
    const env = await setup();
    const response = await env.post("/v1/hooks/hermes", {
      events: [
        { hook: "pre_llm_call", ts: T0, session_id: "sess-h", turn_id: TURN, user_message: "Summarize the repo" },
        { hook: "pre_api_request", ts: T0, session_id: "sess-h", turn_id: TURN, api_request_id: `${TURN}:api:1`, model: "gpt-4o-mini", provider: "openrouter", started_at: T0, tool_names: ["read_file"] },
        { hook: "post_api_request", ts: T0 + 2, session_id: "sess-h", turn_id: TURN, api_request_id: `${TURN}:api:1`, model: "gpt-4o-mini", started_at: T0, ended_at: T0 + 2, api_duration: 2, usage: { input_tokens: 1_000_000, output_tokens: 0 }, response: { assistant_message: { content: "It is a monorepo." } } },
        { hook: "post_llm_call", ts: T0 + 3, session_id: "sess-h", turn_id: TURN, assistant_response: "It is a monorepo." },
      ],
    });
    expect(response.status).toBe(200);
    const { runs } = await env.get<{ runs: (RunRow & { harness: string })[] }>("/api/runs");
    expect(runs).toHaveLength(1);
    // Priced from the seed table: 1M input tokens of gpt-4o-mini.
    expect(runs[0]).toMatchObject({ harness: "hermes", name: "Summarize the repo", status: "ok", llmCallCount: 1 });
    expect(runs[0]!.costUsd).toBeCloseTo(0.15);

    const imported = await env.post("/v1/imports/hermes", {
      sessions: [
        { id: "sess-h", started_at: T0 },
        { id: "sess-old", started_at: T0 - 1000, title: "Older chat" },
      ],
      messages: [
        { id: 1, session_id: "sess-h", role: "user", content: "Summarize the repo", timestamp: T0 },
        { id: 2, session_id: "sess-old", role: "user", content: "Hello Hermes", timestamp: T0 - 999 },
        { id: 3, session_id: "sess-old", role: "assistant", content: "Hi!", timestamp: T0 - 998 },
      ],
    });
    expect(await imported.json()).toMatchObject({ imported: 1, skipped: 1, runs: 1 });
    const after = await env.get<{ runs: RunRow[] }>("/api/runs");
    expect(after.runs.map((run) => run.name).sort()).toEqual(["Hello Hermes", "Summarize the repo"]);

    // Replaying stored events through the normalizers changes nothing when nothing changed.
    const replay = await env.post("/api/reprocess", { harness: "hermes" });
    expect(await replay.json()).toMatchObject({ replayed: 2, runs: 2 });
    const again = await env.get<{ runs: RunRow[] }>("/api/runs");
    expect(again.runs).toHaveLength(2);
    expect(again.runs.find((run) => run.name === "Summarize the repo")).toMatchObject({ status: "ok", llmCallCount: 1 });

    // A rebuild starts the harness over from its raw events and ends up identical.
    const rebuilt = await env.post("/api/reprocess", { harness: "hermes", rebuild: true });
    expect(await rebuilt.json()).toMatchObject({ replayed: 2, runs: 2 });
    const fresh = await env.get<{ runs: RunRow[] }>("/api/runs");
    expect(fresh.runs.map((run) => run.name).sort()).toEqual(["Hello Hermes", "Summarize the repo"]);
    expect((await env.post("/api/reprocess", { harness: "claude-code", rebuild: true })).status).toBe(400);
  });

  it("splits what a call read from the chat when its messages never came: imported history, or a request Hermes cut short", async () => {
    type Context = { calls: number; rebuilt: number; measured: boolean; parts: { key: string; tokens: number; items: { label: string }[] }[] };
    const env = await setup();
    await env.post("/v1/imports/hermes", {
      sessions: [{ id: "sess-c", started_at: T0 }],
      messages: [
        { id: 1, session_id: "sess-c", role: "user", content: "List the files", timestamp: T0 },
        { id: 2, session_id: "sess-c", role: "assistant", content: "", tool_calls: JSON.stringify([{ id: "c1", function: { name: "terminal", arguments: '{"command":"ls"}' } }]), timestamp: T0 + 1 },
        { id: 3, session_id: "sess-c", role: "tool", tool_call_id: "c1", content: "a.txt\nb.txt", timestamp: T0 + 2 },
        { id: 4, session_id: "sess-c", role: "assistant", content: "Two files.", timestamp: T0 + 3 },
        { id: 5, session_id: "sess-c", role: "user", content: "Open a.txt", timestamp: T0 + 10 },
        { id: 6, session_id: "sess-c", role: "assistant", content: "It says hello.", timestamp: T0 + 11 },
      ],
    });
    // A live call whose request Hermes cut to a preview, from a plugin older than 0.5.1.
    const TURN2 = "sess-l:task:1";
    await env.post("/v1/hooks/hermes", {
      events: [
        { hook: "pre_llm_call", ts: T0, session_id: "sess-l", turn_id: TURN2, user_message: "Summarize the repo" },
        { hook: "pre_api_request", ts: T0, session_id: "sess-l", turn_id: TURN2, api_request_id: `${TURN2}:api:1`, model: "gpt-4o-mini", started_at: T0, request: { _truncated: true, preview: "{" } },
        { hook: "post_api_request", ts: T0 + 2, session_id: "sess-l", turn_id: TURN2, api_request_id: `${TURN2}:api:1`, model: "gpt-4o-mini", started_at: T0, ended_at: T0 + 2, usage: { input_tokens: 9000, output_tokens: 10 }, response: { assistant_message: { content: "A monorepo." } } },
      ],
    });
    const { runs } = await env.get<{ runs: (RunRow & { id: string })[] }>("/api/runs");
    const context = (name: string) => env.get<Context>(`/api/runs/${runs.find((run) => run.name === name)!.id}/context`);
    const part = (result: Context, key: string) => result.parts.find((p) => p.key === key)!;

    const second = await context("Open a.txt");
    expect(second).toMatchObject({ calls: 1, rebuilt: 1, measured: false });
    expect(part(second, "history").items.map((item) => item.label).sort()).toEqual(["Earlier requests", "Results from terminal", "The agent's replies and tool calls"]);
    expect(part(second, "request").items.map((item) => item.label)).toEqual(["What you wrote"]);

    // Counted by the provider: what the chat doesn't explain is the agent's setup.
    const cut = await context("Summarize the repo");
    expect(cut).toMatchObject({ calls: 1, rebuilt: 1, measured: true });
    expect(part(cut, "system").items.map((item) => item.label)).toEqual(["Instructions and setup (not recorded, sized from the token count)"]);
    expect(part(cut, "system").tokens).toBeGreaterThan(8900);
  });

  it("accepts gzipped batches and refuses bodies that inflate past the cap", async () => {
    const env = await setup();
    const events = [{ hook: "pre_llm_call", ts: T0, session_id: "sess-gz", turn_id: "sess-gz:task:1", user_message: "Compressed hello" }];
    const zipped = await env.app.request("/v1/hooks/hermes", {
      method: "POST",
      body: gzipSync(JSON.stringify({ events })),
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
    });
    expect(zipped.status).toBe(200);
    const { runs } = await env.get<{ runs: RunRow[] }>("/api/runs");
    expect(runs.map((run) => run.name)).toEqual(["Compressed hello"]);

    // ~130 MB of zeros compresses to ~130 KB.
    const bomb = await env.app.request("/v1/hooks/hermes", {
      method: "POST",
      body: gzipSync(Buffer.alloc(130 * 1024 * 1024)),
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
    });
    expect(bomb.status).toBe(413);
    const garbage = await env.app.request("/v1/hooks/hermes", {
      method: "POST",
      body: "not gzip at all",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
    });
    expect(garbage.status).toBe(400);
  });
});

describe("redaction", () => {
  const KEY = "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
  // An agent that cats a .env: the secrets must not reach the raw copy, the run, or its steps.
  const leaky = (session: string) => [
    { type: "user", promptId: `p-${session}`, sessionId: session, timestamp: "2026-10-27T12:00:00Z", message: { role: "user", content: "Why does the deploy fail?" } },
    { type: "assistant", requestId: `req-${session}`, sessionId: session, timestamp: "2026-10-27T12:00:01Z", message: { id: "m", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: `toolu-${session}`, name: "Bash", input: { command: "cat .env" } }] } },
    { type: "user", promptId: `p-${session}`, sessionId: session, timestamp: "2026-10-27T12:00:02Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu-${session}`, content: `ANTHROPIC_API_KEY=${KEY}\nDB_PASSWORD=hunter2hunter2\nADMIN_EMAIL=ops@example.com` }] } },
  ];
  const everything = async (env: Awaited<ReturnType<typeof setup>>) => {
    const raw = await env.db.select({ payload: schema.rawEvents.payload }).from(schema.rawEvents);
    const steps = await env.db.select({ input: schema.steps.inputPreview, output: schema.steps.outputPreview }).from(schema.steps);
    const blobs = await env.db.select({ content: schema.blobs.content }).from(schema.blobs);
    return JSON.stringify([raw, steps, blobs]);
  };

  it("scrubs secrets by default and keeps the rest readable", async () => {
    const env = await setup();
    expect((await env.post("/v1/transcripts", { harness: "claude-code", fileKey: "leak", file: { kind: "main" }, startLine: 0, lines: leaky("leak") })).status).toBe(200);
    const stored = await everything(env);
    expect(stored).not.toContain(KEY);
    expect(stored).not.toContain("hunter2hunter2");
    expect(stored).toContain("<SECRET_1>");
    // Not secrets: the email and the run itself are kept.
    expect(stored).toContain("ops@example.com");
    expect((await env.get<{ runs: RunRow[] }>("/api/runs")).runs.map((run) => run.name)).toEqual(["Why does the deploy fail?"]);
  });

  it("stores as received for a project that turned redaction off", async () => {
    const env = await setup();
    await env.db.update(schema.projects).set({ redaction: { categories: [] } }).where(eq(schema.projects.id, env.projectId));
    await env.post("/v1/transcripts", { harness: "claude-code", fileKey: "kept", file: { kind: "main" }, startLine: 0, lines: leaky("kept") });
    expect(await everything(env)).toContain(KEY);
  });
});

describe("usage", () => {
  type Sums = { runs: number; costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; llmCalls: number };
  type Split = { input: number; cacheRead: number; cacheWrite: number; output: number } | null;
  type Work = Sums & { sessions: number; toolCalls: number; failedSteps: number; failedRuns: number; agentMs: number };
  type Usage = {
    totals: Work & { unpricedRuns: number; split: Split; cacheSavedUsd: number | null; largestContext: number };
    previous: Work;
    hours: (Sums & { at: string })[];
    agents: (Sums & { harness: string })[];
    models: { model: string; calls: number; unpriced: number; split: Split }[];
    tools: { tool: string; calls: number; failed: number }[];
    top: { id: string }[];
  };

  it("adds up spend and tokens by hour, agent and model, and splits the cost by kind of token", async () => {
    const env = await setup();
    const now = new Date();
    const run = (id: string, harness: string, startedAt: Date, extra: Partial<typeof schema.runs.$inferInsert>) => ({ id, projectId: env.projectId, harness, externalId: id, source: "hook", status: "ok", startedAt, ...extra });
    await env.db.insert(schema.runs).values([
      run("r1", "hermes", now, { costUsd: 0.5, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, llmCallCount: 2, toolCallCount: 2, errorCount: 1, durationMs: 2000 }),
      run("r2", "claude-code", now, { costUsd: 0.25, inputTokens: 100, outputTokens: 50, llmCallCount: 1, costIncomplete: 1, durationMs: 1000 }),
      run("old", "hermes", new Date(Date.now() - 10 * 86_400_000), { costUsd: 9 }),
    ]);
    const step = (id: string, runId: string, extra: Partial<typeof schema.steps.$inferInsert>) => ({ id, projectId: env.projectId, runId, externalId: id, kind: "llm", name: "call", startedAt: now, ...extra });
    await env.db.insert(schema.steps).values([
      step("s1", "r1", { model: "gpt-4o", provider: "openai", inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, costUsd: 0.5 }),
      step("s2", "r2", { model: "mystery-model", inputTokens: 100, outputTokens: 50 }),
      step("t1", "r1", { kind: "tool", toolName: "terminal", status: "error" }),
      step("t2", "r1", { kind: "tool", toolName: "terminal" }),
    ]);

    const week = await env.get<Usage>("/api/usage?days=7");
    expect(week.totals).toMatchObject({ runs: 2, costUsd: 0.75, inputTokens: 1100, outputTokens: 250, cacheReadTokens: 5000, llmCalls: 3, unpricedRuns: 1 });
    expect(week.hours).toHaveLength(1);
    expect(week.hours[0]!.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:00:00Z$/);
    expect(week.agents.map((a) => a.harness)).toEqual(["hermes", "claude-code"]);
    expect(week.top.map((r) => r.id)).toEqual(["r1", "r2"]);
    // gpt-4o at its list price ($2.50 in, $10 out per million; cache reads at the input price without a cache rate).
    const split = week.models.find((m) => m.model === "gpt-4o")!.split!;
    expect(split.input).toBeCloseTo(0.0025);
    expect(split.cacheRead).toBeCloseTo(0.0125);
    expect(split.output).toBeCloseTo(0.002);
    expect(week.models.find((m) => m.model === "mystery-model")).toMatchObject({ calls: 1, unpriced: 1, split: null });
    expect(week.totals.split!.input).toBeCloseTo(0.0025);
    // The work behind it, and the week before to compare with.
    expect(week.totals).toMatchObject({ sessions: 2, toolCalls: 2, failedSteps: 1, failedRuns: 1, agentMs: 3000, largestContext: 6000 });
    expect(week.totals.cacheSavedUsd).toBeCloseTo(0);
    expect(week.tools).toEqual([{ tool: "terminal", calls: 2, failed: 1, avgMs: null }]);
    expect(week.previous).toMatchObject({ runs: 1, costUsd: 9, sessions: 1 });

    expect((await env.get<Usage>("/api/usage?days=30")).totals.costUsd).toBeCloseTo(9.75);
    // Anything else is a week.
    expect((await env.get<Usage>("/api/usage?days=9999")).totals.runs).toBe(2);
  });
});

describe("runs as JSON", () => {
  type Detail = { run: RunRow & { harness: string; input: string; output: string; model: string; inputTokens: number; cacheReadTokens: number; metadata: Record<string, unknown> }; session: { title: string } | null; steps: (StepRow & { name: string; seq: number })[] };
  const run = (extra: Record<string, unknown> = {}) => ({
    id: "run_1",
    sessionId: "conv_1",
    input: "Summarise the week's signups\nand flag anything odd",
    output: "42 signups, nothing odd.",
    status: "ok",
    startedAt: "2026-11-10T08:00:00.000Z",
    endedAt: "2026-11-10T08:00:09.000Z",
    model: "gpt-4o",
    metadata: { agentId: "a1" },
    steps: [
      { id: "round-1", kind: "llm", model: "gpt-4o", usage: { inputTokens: 900, outputTokens: 40, cacheReadTokens: 300 }, costUsd: 0.004, startedAt: "2026-11-10T08:00:00.000Z", durationMs: 2000, reasoning: "Need the numbers first." },
      { kind: "tool", toolName: "sql_query", input: { query: "select count(*) from signups" }, output: "42", startedAt: "2026-11-10T08:00:02.000Z", durationMs: 500 },
      { id: "round-2", kind: "llm", model: "gpt-4o", usage: { inputTokens: 1000, outputTokens: 20 }, costUsd: 0.003, startedAt: "2026-11-10T08:00:03.000Z", durationMs: 6000 },
    ],
    ...extra,
  });

  it("stores a run with its steps, and a resend updates it instead of doubling it", async () => {
    const env = await setup();
    const sent = await env.post("/v1/runs", { harness: "agenthub:Signup analyst", sessions: [{ id: "conv_1", title: "Signup analyst" }], runs: [run()] });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toEqual({ runs: 1 });
    // The same run again, now with the cost its provider settled on.
    const again = run();
    (again.steps[2] as { costUsd: number }).costUsd = 0.0035;
    await env.post("/v1/runs", { harness: "agenthub:Signup analyst", runs: [again] });

    const { runs } = await env.get<{ runs: RunRow[] }>("/api/runs");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ name: "Summarise the week's signups", status: "ok", llmCallCount: 2, toolCallCount: 1, errorCount: 0 });
    expect(runs[0]!.costUsd).toBeCloseTo(0.0075);
    const detail = await env.get<Detail>(`/api/runs/${runs[0]!.id}`);
    expect(detail.run).toMatchObject({ harness: "agenthub:Signup analyst", model: "gpt-4o", inputTokens: 1900, cacheReadTokens: 300, metadata: { agentId: "a1" } });
    expect(detail.session).toMatchObject({ title: "Signup analyst" });
    expect(detail.steps.map((s) => [s.externalId, s.kind, s.name, s.costSource])).toEqual([
      ["round-1", "llm", "gpt-4o", "reported"],
      ["step-2", "tool", "sql_query", null],
      ["round-2", "llm", "gpt-4o", "reported"],
    ]);
  });

  it("drops an earlier send's steps from a run sent whole, and only then", async () => {
    const env = await setup();
    const llm = (id: string, costUsd?: number) => ({ id, kind: "llm", model: "gpt-4o", usage: { inputTokens: 100, outputTokens: 5 }, costUsd });
    const send = (extra: Record<string, unknown>) =>
      env.post("/v1/runs", { harness: "agenthub:Bot", runs: [{ id: "r1", input: "hi", status: "error", ...extra }, { id: "r2", input: "other", steps: [llm("model", 0.001)] }] });
    const read = async (name: string) => {
      const row = (await env.get<{ runs: RunRow[] }>("/api/runs")).runs.find((r) => r.name === name)!;
      return { row, steps: (await env.get<Detail>(`/api/runs/${row.id}`)).steps };
    };

    // The same run, first as one total, then call by call.
    await send({ steps: [llm("model", 0.004)] });
    const before = await read("hi");
    const [step] = await env.db.select().from(schema.steps).where(eq(schema.steps.runId, before.row.id));
    await env.db.insert(schema.runFindings).values({ projectId: env.projectId, runId: before.row.id, kind: "cost", status: "confirmed", subject: "hi", evidence: "e", stepId: step!.id });
    await send({ replaceSteps: true, steps: [llm("round-1", 0.004)] });
    const after = await read("hi");
    expect(after.steps.map((s) => s.externalId)).toEqual(["round-1"]);
    expect(after.row).toMatchObject({ llmCallCount: 1 });
    expect(after.row.costUsd).toBeCloseTo(0.004);
    expect((await env.db.select().from(schema.runFindings))[0]!.stepId).toBeNull();
    expect((await read("other")).steps.map((s) => s.externalId)).toEqual(["model"]);

    // Without the flag a run can be sent piece by piece; with it but no steps, nothing is lost.
    await send({ steps: [llm("round-2", 0.001)] });
    await send({ replaceSteps: true, steps: [] });
    expect((await read("hi")).steps.map((s) => s.externalId).sort()).toEqual(["round-1", "round-2"]);
  });

  it("puts a failed run's error in the Inbox", async () => {
    const env = await setup();
    await env.post("/v1/runs", {
      harness: "agenthub:Signup analyst",
      runs: [run({ status: "error", output: "", steps: [{ kind: "error", name: "Run failed", error: "Provider returned 401: invalid API key", startedAt: "2026-11-10T08:00:01.000Z" }] })],
    });
    const { runs } = await env.get<{ runs: RunRow[] }>("/api/runs");
    expect(runs[0]).toMatchObject({ status: "error", errorCount: 1 });
    const { issues } = await env.get<{ issues: { harness: string; sample: string | null }[] }>("/api/issues?view=all");
    expect(issues.some((issue) => issue.harness === "agenthub:Signup analyst")).toBe(true);
  });

  it("refuses a payload it can't read and says what to fix", async () => {
    const env = await setup();
    const cases: [unknown, string][] = [
      [{}, "runs is required and must be an array"],
      [{ runs: [{ input: "hi" }] }, "runs[0].id is required"],
      [{ runs: [{ id: "r", replaceSteps: "yes" }] }, "runs[0].replaceSteps must be true or false"],
      [{ runs: [run({ status: "done" })] }, "runs[0].status must be one of: running, ok, error"],
      [{ runs: [run({ steps: [{ kind: "thought" }] })] }, "runs[0].steps[0].kind must be one of"],
      [{ runs: [run({ startedAt: "yesterday-ish" })] }, "runs[0].startedAt must be an ISO date"],
      [{ runs: [run({ steps: [{ id: "a", kind: "llm" }, { id: "a", kind: "tool" }] })] }, 'runs[0].steps[1].id "a" is used by an earlier step'],
    ];
    for (const [body, message] of cases) {
      const response = await env.post("/v1/runs", body);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toContain(message);
    }
    const garbled = await env.app.request("/v1/runs", { method: "POST", body: "{not json", headers: { "content-type": "application/json" } });
    expect(garbled.status).toBe(400);
    expect((await env.get<{ runs: RunRow[] }>("/api/runs")).runs).toHaveLength(0);
  });
});

describe("ingest auth", () => {
  it("requires a key outside local mode and accepts a valid one", async () => {
    const env = await setup(false);
    const denied = await env.post("/v1/hooks/claude-code", { hook_event_name: "Stop", session_id: "s" });
    expect(denied.status).toBe(401);
    const { key } = await createApiKey(env.db, env.projectId, "test");
    const ok = await env.post("/v1/hooks/claude-code", { hook_event_name: "Stop", session_id: "s" }, { authorization: `Bearer ${key}` });
    expect(ok.status).toBe(200);
    const wrong = await env.post("/v1/hooks/claude-code", {}, { "x-api-key": "lucid_live_nope" });
    expect(wrong.status).toBe(401);
  });
});
