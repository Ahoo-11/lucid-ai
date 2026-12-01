import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

export type Status = "ok" | "error" | "running";
export type StepKind = "llm" | "tool" | "agent" | "handoff" | "guardrail" | "retrieval" | "decision" | "event" | "error";

export type RunListItem = {
  id: string;
  name: string | null;
  input: string | null;
  output: string | null;
  status: Status;
  harness: string;
  model: string | null;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  costUsd: number | null;
  costIncomplete: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  stepCount: number;
  llmCallCount: number;
  toolCallCount: number;
  errorCount: number;
  sessionId: string | null;
  sessionTitle: string | null;
  metadata: { systemTurn?: boolean; framework?: string } | null;
};

export type Step = {
  id: string;
  runId: string;
  externalId: string;
  parentExternalId: string | null;
  kind: StepKind;
  name: string;
  status: Status;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  model: string | null;
  provider: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
  costSource: string | null;
  toolName: string | null;
  inputHash: string | null;
  outputHash: string | null;
  inputPreview: string | null;
  outputPreview: string | null;
  error: string | null;
  attrs: {
    availableTools?: string[];
    reasoning?: string;
    stopReason?: string;
    requestParams?: Record<string, unknown>;
    permissionDecision?: string;
    agentId?: string;
    extra?: Record<string, unknown>;
  } | null;
};

export type Session = { id: string; title: string | null; harness: string; cwd: string | null; gitBranch: string | null };

export type RunDetail = {
  run: RunListItem & { input: string | null; output: string | null; systemPromptHash: string | null; reasoningTokens: number };
  session: Session | null;
  steps: Step[];
  sessionRuns: { id: string; name: string | null; startedAt: string | null; status: Status }[];
  costSplit: CostSplit | null;
  /** The most tokens the model of the run's biggest call can take; null when its catalog entry is unknown. */
  contextWindow: number | null;
};

/** A row of the Runs tab: one conversation, or a request that came without one (id "run:<run id>"). */
export type SessionListItem = {
  id: string;
  sessionId: string | null;
  title: string | null;
  firstRequest: string | null;
  lastRequest: string | null;
  harness: string;
  /** What the agent runs on (Codex, Claude Code…), when its platform says. */
  framework: string | null;
  model: string | null;
  gitBranch: string | null;
  startedAt: string | null;
  lastStartedAt: string | null;
  endedAt: string | null;
  requests: number;
  running: number;
  failed: number;
  errorCount: number;
  costUsd: number | null;
  costIncomplete: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  llmCallCount: number;
  toolCallCount: number;
};

/** A request in a session, with the biggest prompt any of its model calls sent. */
export type SessionRun = RunListItem & { context: number };

export type SessionView = {
  id: string;
  session: (Session & { startedAt: string | null; lastEventAt: string | null }) | null;
  runs: SessionRun[];
  costSplit: CostSplit | null;
  contextWindow: number | null;
};

/** In prompt order: tool definitions, instructions, earlier conversation, the request, the work on it. */
export type ContextPartKey = "tools" | "system" | "history" | "request" | "work";

/** `ref`: where its text is kept, to read it. `note`: what is known when the text isn't. */
export type ContextItem = { label: string; tokens: number; ref?: string; note?: string; truncated?: boolean };

/** What a run's model calls read, by where it came from, fitted to the provider's token counts. */
export type ContextBreakdown = {
  calls: number;
  uncaptured: number;
  /** Of `calls`, how many were rebuilt from the chat because their messages never came. */
  rebuilt: number;
  /** The sender measured the prompt itself, part by part, with the texts. */
  recorded?: boolean;
  measured: boolean;
  total: number;
  newTokens: number;
  wrote: number;
  parts: { key: ContextPartKey; tokens: number; newTokens: number; items: ContextItem[]; cut: boolean }[];
  perCall: { stepId: string; tokens: number; cached: number }[];
};

/** What each kind of token cost at list prices; null when no model involved has a known price. */
export type CostSplit = { input: number; cacheRead: number; cacheWrite: number; output: number };

export type TokenSums = {
  runs: number;
  /** Null when none of these runs used a model with a known price. */
  costUsd: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  llmCalls: number;
};

/** A period's totals beyond tokens: how much work, how much of it failed. */
export type WorkSums = TokenSums & {
  unpricedRuns: number;
  sessions: number;
  toolCalls: number;
  failedSteps: number;
  /** Requests that failed or had a failed step. */
  failedRuns: number;
  agentMs: number;
};

/** The Usage tab: one period's totals (and the period before's), by UTC hour, by agent, by model, its most used tools and its costliest runs. */
export type Usage = {
  days: number;
  since: string;
  totals: WorkSums & {
    split: CostSplit | null;
    /** What the prompt cache saved at list prices; null when no price is known. */
    cacheSavedUsd: number | null;
    largestContext: number;
  };
  previous: WorkSums;
  tools: { tool: string; calls: number; failed: number; avgMs: number | null }[];
  hours: (TokenSums & { at: string })[];
  agents: (TokenSums & { harness: string })[];
  models: {
    model: string | null;
    provider: string | null;
    calls: number;
    costUsd: number | null;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    unpriced: number;
    split: CostSplit | null;
  }[];
  top: (Pick<RunListItem, "id" | "name" | "harness" | "model" | "startedAt" | "costUsd" | "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">)[];
};

export type Overview = {
  last24h: { runs: number; errors: number; costUsd: number | null; avgDurationMs: number | null };
  harnesses: { harness: string; runs: number; lastAt: string | null }[];
  topTools: { tool: string; calls: number; errors: number; avgMs: number | null }[];
};

/** What went wrong: a step that failed, or something Lucid found in a run that no step reported. */
export type ProblemKind = "error" | "loop" | "cost" | "refusal" | "wrong_answer";

/**
 * One way a cause showed up. How it's known to be the same cause: it's the
 * main one, the same error in another tool, a kind of failure whose words
 * don't matter, it came after the failure in its run, or the model said so.
 */
export type Symptom = {
  id: string;
  problem: ProblemKind;
  kind: StepKind;
  toolName: string | null;
  title: string;
  sample: string | null;
  runs: number;
  occurrences: number;
  lastSeen: string | null;
  via: "root" | "words" | "rule" | "run" | "model";
};

/** How much an entry matters: rated by a model side by side with the others (its id in `by`), or estimated from how often it happened this week. */
export type Importance = { level: "high" | "medium" | "low"; reason: string; by: string | null; at: string | null };

/** A run the cause broke, and which of its symptoms showed up in it. */
export type AffectedRun = { runId: string; runName: string | null; at: string | null; problems: string[] };

/** One Inbox entry: a root cause, with what it caused. Its own fields are its main problem's, with every symptom's runs counted. */
export type Issue = {
  id: string;
  problem: ProblemKind;
  kind: StepKind;
  toolName: string | null;
  signature: string;
  sample: string | null;
  occurrences: number;
  runs: number;
  lastSeen: string | null;
  firstSeen: string | null;
  examples: { runId: string; runName: string | null }[];
  /** Lucid's rule-based explanation, shown until (or unless) a model's diagnosis is ready. */
  title: string;
  why: string;
  fix: string;
  /** Written by a model (Muse Spark) from the failing steps: by itself for recurring problems, or on a click; null until then. */
  diagnosis: Diagnosis | null;
  /** The agent it happened in (most recently): the one a lesson goes to. */
  harness: string;
  /** Whether Lucid can apply a lesson in that agent itself; otherwise it's one to copy. */
  lessonsApply: boolean;
  /** The lesson applied for this problem, with its results since it went live. */
  lesson: AppliedLesson | null;
  /** The owner took it out of the Inbox; it isn't diagnosed by itself. */
  ignored: boolean;
  /** The latest test of a fix for it: a fix is applied only after its exact words pass. */
  fixTest: FixTest | null;
  /** Every way this cause showed up, main one first. */
  symptoms: Symptom[];
  /** The runs it broke, newest first (up to 50). */
  affected: AffectedRun[];
  importance: Importance;
};

/** One past decision replayed with the fix: did the agent avoid the problem? */
/** `rebuilt`: the run's request wasn't captured whole, so the replay used its chat as recorded. */
export type FixTestResult = { runId: string; runName: string | null; pass: boolean; reason: string; decision: string; rebuilt?: boolean };

type TestedFix = {
  /** The words tested: Muse Spark's rewrite when the first version failed (that one is in revisedFrom). */
  lesson: string;
  revisedFrom: string | null;
  results: FixTestResult[];
  model: string;
  /** The agent's own model, when Muse Spark replayed in its place. */
  standIn: string | null;
  at: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
};

export type FixTest =
  | { status: "running"; lesson: string; at: string }
  | ({ status: "passed" } & TestedFix)
  | ({ status: "failed" } & TestedFix)
  | { status: "untestable"; lesson: string; reason: string; at: string }
  | { status: "error"; lesson: string; reason: string; at: string };

export type Diagnosis =
  | { status: "pending" }
  | {
      status: "ready";
      title: string;
      /** One everyday sentence on what it means for the owner; null on diagnoses older than it. */
      summary: string | null;
      why: string;
      fix: string;
      /** The instruction proposed for the agent; applied only on approval. */
      lesson: string | null;
      /** A settings change only the owner should make; Lucid never applies it. */
      manual: string | null;
      model: string;
      at: string;
      /** Started by Lucid for a recurring problem, not by a click. */
      auto: boolean;
      inputTokens: number | null;
      outputTokens: number | null;
      latencyMs: number | null;
    }
  | { status: "failed"; error: string; model: string; at: string; auto: boolean };

export type AppliedLesson = {
  id: string;
  text: string;
  harness: string;
  status: "active" | "off";
  createdAt: string;
  /** When the agent picked it up; null while waiting. */
  deliveredAt: string | null;
  failuresSince: number | null;
  runsSince: number | null;
};

export type ConnectStatus = {
  endpoint: string;
  localMode: boolean;
  runs: number;
  sources: { source: string; harness: string | null; events: number; lastAt: string | null }[];
  /** Providers the LLM proxy forwards to, including any the server added. */
  providers: string[];
};

export type ApiKey = { id: string; name: string; prefix: string; createdAt: string; lastUsedAt: string | null };

/**
 * A Lucid plugin in an agent on one machine. current: up to date; outdated: Update
 * available; updating: asked, not picked up yet; restart: downloaded, the agent
 * runs it after a restart; manual: too old to update itself, one update by hand.
 */
export type AgentPlugin = {
  id: string;
  harness: string;
  machine: string;
  version: string;
  latest: string;
  stagedVersion: string | null;
  state: "current" | "outdated" | "manual" | "updating" | "restart";
  lastSeenAt: string;
};

/** An upload of past runs (Hermes backfill, `lucid import`): going, or just finished. */
export type HistorySync = { id: string; harness: string; total: number; done: number; finished: boolean; startedAt: string };

/** A computer asking to connect, from the one-command installer. "taken": another account approved it. */
export type DeviceLink =
  | { code: string; status: "taken" }
  | { code: string; status: "pending" | "approved" | "claimed" | "denied" | "expired"; machine: string; os: string | null; agents: string[]; expiresAt: string };

/** Prices are null for the one model a key is used with (Muse Spark, from Meta or Baseten). */
export type ArenaModel = { id: string; name: string; inputPerMillion: number | null; outputPerMillion: number | null; contextLength: number | null };
export type ToolCall = { id?: string; name: string; input?: unknown };
export type Output = { text?: string; toolCalls?: ToolCall[] };
export type DecisionContext = { request?: string; recent?: { role: string; text: string }[]; tools?: string[] };
export type Standing = { wins: number; losses: number; ties: number; games: number; winRate: number | null; rating: number | null };

export type Candidate = {
  id: string;
  label: string;
  kind?: "original" | "replay";
  model?: string | null;
  promptMode?: string | null;
  systemPrompt?: string | null;
  sameToolAsOriginal?: number | null;
  errors?: string[];
  trials: { done: number; failed: number; pending: number };
  avgCostUsd: number | null;
  avgLatencyMs: number | null;
  human?: Standing;
  judge?: Standing;
};

export type Experiment = {
  experiment: { id: string; name: string; judgeModel: string | null; rubric: string | null; revealed: boolean; createdAt: string };
  items: { id: string; runId: string; stepId: string; context: DecisionContext | null }[];
  progress: {
    replays: { done: number; pending: number; failed: number; total: number };
    humanVotes: number;
    judgeVotes: number;
    pairs: number;
    replaying: boolean;
    judging: boolean;
  };
  agreement: { compared: number; agreed: number };
  candidates: Candidate[];
};

export type ExperimentSummary = { id: string; name: string; createdAt: string; revealed: boolean; decisions: number; candidates: number; humanVotes: number; judgeVotes: number; pending: number };

export type BlindPair = {
  pair: { itemId: string; context: DecisionContext | null; a: { trialId: string; output: Output | null }; b: { trialId: string; output: Output | null } } | null;
  progress: { voted: number; total: number };
};

export type VariantInput = { model: string; systemPrompt?: string; promptMode?: "append" | "replace" };

// With Clerk, every call carries the session token. Clerk refreshes it
// (it lives about a minute), so it is fetched per request, not stored.
let tokenSource: (() => Promise<string | null>) | null = null;
export const setTokenSource = (source: typeof tokenSource) => {
  tokenSource = source;
};
const authHeaders = async (): Promise<Record<string, string>> => {
  const token = tokenSource ? await tokenSource() : null;
  return token ? { authorization: `Bearer ${token}` } : {};
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, { ...init, headers: { "content-type": "application/json", ...(await authHeaders()), ...init?.headers } });
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error ?? `Request failed (${response.status})`);
  return response.json() as Promise<T>;
}

// ── Benchmarks ────────────────────────────────────────────────────────────

export type BenchmarkQuestion = { id: string; title: string; prompt: string; criteria: string[]; custom: boolean };

export type BenchmarkOptions = {
  architectures: { framework: string; label: string; providers: string[]; changes: string[]; unsandboxed: boolean }[];
  instructions: string;
  providerKeys: { id: string; name: string; provider: string }[];
  limits: { setups: number; questions: number; repeats: number; budgetUsd: number };
};

export type BenchmarkSetupInput = { framework: string; providerKeyId: string; model: string; instructions?: string; web?: boolean; reasoningEffort?: string; thinking?: boolean };

export type BenchmarkSummary = {
  id: string;
  name: string;
  status: string;
  stopReason: string | null;
  createdAt: string;
  questions: number;
  setups: number;
  trials: number;
  finished: number;
  spentUsd: number;
  budgetUsd: number;
};

export type Benchmark = {
  benchmark: { id: string; name: string; repeats: number; budgetUsd: number; spentUsd: number; status: string; stopReason: string | null; createdAt: string; finishedAt: string | null };
  items: { id: string; title: string; prompt: string; criteria: string[] }[];
  setups: {
    id: string;
    label: string;
    setup: { architecture: string; provider: string; model: string; web: boolean; reasoningEffort?: string; thinking?: boolean };
    instructions: string | null;
    agentId: string;
    revision: number | null;
    changes: string[];
  }[];
  ranking: {
    setupId: string;
    score: number | null;
    scored: number;
    failed: number;
    avgCostUsd: number | null;
    avgLatencyMs: number | null;
    avgModelCalls: number | null;
    avgToolCalls: number | null;
    avgReasoningTokens: number | null;
    byItem: Record<string, number | null>;
    versusBest: { difference: number; margin: number | null; pairs: number; clear: boolean } | null;
    tiedWithBest: boolean;
  }[];
  trials: {
    id: string;
    itemId: string;
    setupId: string;
    repeat: number;
    attempt: number;
    status: string;
    score: number | null;
    error: string | null;
    judgeError: string | null;
    costUsd: number | null;
    latencyMs: number | null;
    modelCalls: number | null;
    toolCalls: number | null;
  }[];
  progress: { total: number; finished: number; running: number; failed: number; unscored: number; judgeFailed: number };
};

export type AuthConfig = { mode: "local" | "hosted"; provider: "none" | "clerk" | "password"; publishableKey: string | null; signups: boolean };

export type Me =
  | { mode: "local" }
  | { mode: "hosted"; user: { email: string | null; name: string | null } | null; signups?: boolean; projectId?: string; closed?: boolean; error?: string };

const authCall = async (path: string, body?: unknown) => {
  const response = await fetch(`/api/auth${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(await authHeaders()) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok && path !== "/me") throw new Error(String(json.error ?? `Request failed (${response.status})`));
  return json;
};

export const api = {
  auth: {
    config: async () => {
      const response = await fetch("/api/auth/config");
      if (!response.ok) throw new Error(`Lucid did not answer (${response.status})`);
      return (await response.json()) as AuthConfig;
    },
    // /me answers 401/403 with a body when signed out or not let in; that's a state, not an error.
    me: () => authCall("/me") as Promise<Me>,
    login: (email: string, password: string) => authCall("/login", { email, password }),
    signup: (email: string, password: string, name: string) => authCall("/signup", { email, password, name }),
    logout: () => authCall("/logout", {}),
  },
  overview: () => request<Overview>("/overview"),
  runs: (params: URLSearchParams) => request<{ runs: RunListItem[]; nextBefore: string | null }>(`/runs?${params}`),
  sessions: (params: URLSearchParams) => request<{ sessions: SessionListItem[]; nextBefore: string | null }>(`/sessions?${params}`),
  /** A session id, or "run:<run id>" for the session that run is in. */
  session: (key: string) => request<SessionView>(`/sessions/${encodeURIComponent(key)}`),
  run: (id: string) => request<RunDetail>(`/runs/${id}`),
  runContext: (id: string) => request<ContextBreakdown>(`/runs/${id}/context`),
  usage: (days: number) => request<Usage>(`/usage?days=${days}`),
  /** grouping: the model is joining new problems that share a cause; diagnoses wait for it. rating: it's rating how much each matters. */
  issues: () => request<{ issues: Issue[]; diagnosisModel?: string | null; autoDiagnose: boolean; grouping?: boolean; rating?: boolean }>("/issues"),
  /** Takes a problem out of the Inbox (or brings it back). */
  ignoreIssue: (issueId: string, ignore: boolean) =>
    request<{ ignored: boolean }>(`/issues/${encodeURIComponent(issueId)}/${ignore ? "ignore" : "restore"}`, { method: "POST", body: "{}" }),
  /** "Not the same problem": one way a cause showed up gets its own entry, for good. */
  splitIssue: (symptomId: string) => request<{ split: boolean }>(`/issues/${encodeURIComponent(symptomId)}/split`, { method: "POST", body: "{}" }),
  setAutoDiagnose: (on: boolean) => request<{ autoDiagnose: boolean }>(`/settings/auto-diagnose/${on ? "on" : "off"}`, { method: "POST", body: "{}" }),
  /** Asks the model to diagnose one problem; spends credits, so only on a click. */
  diagnose: (issueId: string) => request<{ diagnosis: Diagnosis }>(`/issues/${encodeURIComponent(issueId)}/diagnose`, { method: "POST", body: "{}" }),
  /** Tests a fix on past runs where the problem happened; spends credits, so only on a click. With apply, a pass of these exact words is applied. */
  testFix: (issueId: string, text: string, apply = false) =>
    request<{ fixTest: FixTest }>(`/issues/${encodeURIComponent(issueId)}/test`, { method: "POST", body: JSON.stringify({ text, apply }) }),
  /** Approves a lesson (as written here) for the problem's agent, from its next turn. */
  applyLesson: (issueId: string, text: string) =>
    request<{ lesson: AppliedLesson }>(`/issues/${encodeURIComponent(issueId)}/lesson`, { method: "POST", body: JSON.stringify({ text }) }),
  setLesson: (lessonId: string, on: boolean) => request<{ lesson: AppliedLesson }>(`/lessons/${encodeURIComponent(lessonId)}/${on ? "on" : "off"}`, { method: "POST", body: "{}" }),
  connect: () => request<ConnectStatus>("/connect/status"),
  keys: () => request<{ keys: ApiKey[] }>("/keys"),
  createKey: (name: string) => request<ApiKey & { key: string }>("/keys", { method: "POST", body: JSON.stringify({ name }) }),
  revokeKey: (id: string) => request<{ ok: true }>(`/keys/${id}`, { method: "DELETE" }),
  links: {
    get: (code: string) => request<DeviceLink>(`/links/${encodeURIComponent(code)}`),
    decide: (code: string, decision: "approve" | "deny", historyDays = 0) =>
      request<{ ok: true }>(`/links/${encodeURIComponent(code)}/${decision}`, { method: "POST", body: JSON.stringify({ historyDays }) }),
  },
  syncs: () => request<{ syncs: HistorySync[] }>("/syncs"),
  plugins: () => request<{ plugins: AgentPlugin[] }>("/plugins"),
  /** The plugin downloads the new version on its next check-in; the agent runs it after a restart. */
  updatePlugin: (id: string) => request<{ plugin: AgentPlugin }>(`/plugins/${encodeURIComponent(id)}/update`, { method: "POST", body: "{}" }),
  arena: {
    models: () => request<{ configured: boolean; models: ArenaModel[]; suggestedJudge: string | null; provider?: string }>("/arena/models"),
    check: (stepId: string) => request<{ ok: true; messages: number; tools: number } | { ok: false; reason: string }>(`/arena/check?step=${stepId}`),
    list: () => request<{ experiments: ExperimentSummary[] }>("/arena/experiments"),
    create: (body: { stepIds: string[]; variants: VariantInput[]; judgeModel?: string; name?: string }) =>
      request<{ id: string; items: number; skipped: { stepId: string; reason: string }[] }>("/arena/experiments", { method: "POST", body: JSON.stringify(body) }),
    get: (id: string) => request<Experiment>(`/arena/experiments/${id}`),
    pair: (id: string) => request<BlindPair>(`/arena/experiments/${id}/pair`),
    vote: (id: string, body: { itemId: string; a: string; b: string; winner: "a" | "b" | "tie" }) =>
      request<BlindPair>(`/arena/experiments/${id}/votes`, { method: "POST", body: JSON.stringify(body) }),
    judge: (id: string, model?: string) => request<{ started: boolean; pairs?: number }>(`/arena/experiments/${id}/judge`, { method: "POST", body: JSON.stringify({ model }) }),
    reveal: (id: string) => request<Experiment>(`/arena/experiments/${id}/reveal`, { method: "POST" }),
    retry: (id: string) => request<{ ok: true }>(`/arena/experiments/${id}/retry`, { method: "POST" }),
  },
  benchmarks: {
    access: () => request<{ enabled: true } | { enabled: false; reason: string; projectId?: string }>("/benchmarks/access"),
    options: () => request<BenchmarkOptions>("/benchmarks/options"),
    questions: () => request<{ questions: BenchmarkQuestion[] }>("/benchmarks/questions"),
    addQuestion: (body: { prompt: string; criteria: string[] }) => request<{ question: BenchmarkQuestion }>("/benchmarks/questions", { method: "POST", body: JSON.stringify(body) }),
    removeQuestion: (id: string) => request<{ ok: true }>(`/benchmarks/questions/${encodeURIComponent(id)}`, { method: "DELETE" }),
    list: () => request<{ benchmarks: BenchmarkSummary[] }>("/benchmarks"),
    create: (body: { questionIds: string[]; setups: BenchmarkSetupInput[]; repeats: number; budgetUsd: number; acceptUnsandboxed: boolean }) =>
      request<{ id: string; trials: number }>("/benchmarks", { method: "POST", body: JSON.stringify(body) }),
    get: (id: string) => request<Benchmark>(`/benchmarks/${id}`),
    trial: (id: string, trial: string) =>
      request<{ trial: { output: string | null; checks: { met: boolean; reason: string }[] | null; lucidRunId: string | null } }>(`/benchmarks/${id}/trials/${trial}`),
    stop: (id: string) => request<{ ok: true }>(`/benchmarks/${id}/stop`, { method: "POST", body: "{}" }),
    continue: (id: string, budgetUsd?: number) => request<{ ok: true }>(`/benchmarks/${id}/continue`, { method: "POST", body: JSON.stringify({ budgetUsd }) }),
    retry: (id: string) => request<{ ok: true }>(`/benchmarks/${id}/retry`, { method: "POST", body: "{}" }),
    remove: (id: string) => request<{ ok: true }>(`/benchmarks/${id}`, { method: "DELETE" }),
  },
  blob: async (hash: string) => {
    const response = await fetch(`/api/blobs/${hash}`);
    if (!response.ok) throw new Error("Content not found");
    return response.text();
  },
};

/** Refetches everything on screen when new data arrives (debounced while a session is busy). */
export function useLiveUpdates() {
  const queryClient = useQueryClient();
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const source = new EventSource("/api/live");
    source.addEventListener("ready", () => setConnected(true));
    source.addEventListener("runs", () => {
      clearTimeout(timer);
      timer = setTimeout(() => void queryClient.invalidateQueries(), 400);
    });
    source.onerror = () => setConnected(false);
    return () => {
      clearTimeout(timer);
      source.close();
    };
  }, [queryClient]);
  return connected;
}
