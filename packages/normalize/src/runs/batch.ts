// Runs sent as plain JSON (`POST /v1/runs`), for an app or a platform that
// already keeps its own record of what its agents did and only has to hand it
// over. The sender does the mapping, so Lucid needs no knowledge of it:
//
//   { harness: "my-platform:Research bot",
//     sessions: [{ id, title, … }],
//     runs: [{ id, sessionId, input, output, status, startedAt, endedAt, model,
//              steps: [{ kind: "llm" | "tool" | …, usage, costUsd, input, output, error, … }] }] }
//
// Ids are the sender's own. Sending a run again with the same id updates it,
// and a step is matched by its id (its position in the run when it has none),
// so a sender can resend a run whenever its record changes. Steps left out of a
// resend stay, so a run can be sent piece by piece; a sender that always sends
// the whole record sets the run's `replaceSteps: true`, and they are removed.

import { createHash } from "node:crypto";
import type { NormalizedBatch, RecordedContext, RunUpsert, SessionUpsert, Status, StepAttrs, StepKind, StepUpsert, Usage } from "@lucid/schema";
import { firstLine, isRecord, num, str, toDate } from "../util";

/** A payload the sender has to fix; the message says where and what. */
export class RunBatchError extends Error {}

const KINDS: StepKind[] = ["llm", "tool", "agent", "handoff", "guardrail", "retrieval", "decision", "event", "error"];
const STATUSES: Status[] = ["running", "ok", "error"];
/** What a step is called when the sender names neither it nor its tool or model. */
const KIND_NAMES: Partial<Record<StepKind, string>> = { llm: "LLM call", tool: "Tool", agent: "Sub-agent", error: "Error" };

const MAX_RUNS = 500;
const MAX_STEPS = 20_000;
const MAX_HARNESS = 120;

const definedOnly = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;

const fail = (path: string, problem: string): never => {
  throw new RunBatchError(`${path} ${problem}`);
};

function record(value: unknown, path: string) {
  return isRecord(value) ? value : fail(path, "must be an object");
}

function list(value: unknown, path: string) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : fail(path, "must be an array");
}

function id(value: unknown, path: string) {
  // Numbers are accepted because database ids often are.
  const text = typeof value === "number" && Number.isFinite(value) ? String(value) : str(value);
  return text ?? fail(path, "is required");
}

function text(value: unknown) {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" ? value || undefined : JSON.stringify(value);
}

function when(value: unknown, path: string) {
  if (value === undefined || value === null) return undefined;
  return toDate(value) ?? fail(path, "must be an ISO date or milliseconds since 1970");
}

function harnessOf(value: unknown, path: string, fallback: string) {
  if (value === undefined || value === null) return fallback;
  const name = str(value)?.trim();
  if (!name) return fail(path, "must be a non-empty string");
  return name.length > MAX_HARNESS ? fail(path, `must be at most ${MAX_HARNESS} characters`) : name;
}

function oneOf<T extends string>(value: unknown, allowed: T[], path: string): T | undefined {
  if (value === undefined || value === null) return undefined;
  return allowed.includes(value as T) ? (value as T) : fail(path, `must be one of: ${allowed.join(", ")}`);
}

function count(value: unknown, path: string) {
  if (value === undefined || value === null) return undefined;
  const parsed = num(value);
  return parsed !== undefined && parsed >= 0 ? parsed : fail(path, "must be a number, zero or more");
}

function metadata(value: unknown, path: string) {
  if (value === undefined || value === null) return undefined;
  return record(value, path);
}

function flag(value: unknown, path: string) {
  if (value === undefined || value === null) return undefined;
  return typeof value === "boolean" ? value : fail(path, "must be true or false");
}

/** Parts of a prompt kept per run. An agent with every tool it can have has a few hundred. */
const MAX_CONTEXT_PARTS = 1000;
const CONTEXT_KEY = /^context:[0-9a-f]{64}$/;
const contextKey = (content: string) => `context:${createHash("sha256").update(content).digest("hex")}`;

/**
 * What a run's model calls read, as the sender measured it. Its texts are kept
 * once each, under their own key: an agent's instructions repeat on every run.
 */
function contextOf(value: unknown, path: string, blobs: Map<string, unknown>) {
  if (value === undefined || value === null) return undefined;
  const context = record(value, path);
  const parts = list(context.parts, `${path}.parts`);
  if (parts.length > MAX_CONTEXT_PARTS) fail(`${path}.parts`, `holds ${parts.length} parts; send at most ${MAX_CONTEXT_PARTS}`);
  const kept: RecordedContext = {
    basis: context.basis === "estimated" ? "estimated" : "reported",
    calls: list(context.calls, `${path}.calls`).map((raw, index) => {
      const call = record(raw, `${path}.calls[${index}]`);
      return {
        inputTokens: count(call.inputTokens, `${path}.calls[${index}].inputTokens`) ?? 0,
        cachedInputTokens: count(call.cachedInputTokens, `${path}.calls[${index}].cachedInputTokens`) ?? 0,
      };
    }),
    parts: parts.map((raw, index) => {
      const at = `${path}.parts[${index}]`;
      const part = record(raw, at);
      const words = text(part.text);
      let ref = typeof part.textRef === "string" && CONTEXT_KEY.test(part.textRef) ? part.textRef : undefined;
      if (words) {
        ref = contextKey(words);
        blobs.set(ref, words);
      }
      return definedOnly({
        category: str(part.category) ?? fail(`${at}.category`, "is required"),
        label: str(part.label) ?? fail(`${at}.label`, "is required"),
        tokens: count(part.tokens, `${at}.tokens`) ?? 0,
        ref,
        truncated: flag(part.truncated, `${at}.truncated`),
        note: text(part.note),
      });
    }),
  };
  const content = JSON.stringify(kept);
  const key = contextKey(content);
  blobs.set(key, content);
  return key;
}

/** The payload with its context texts replaced by their keys: the texts are kept apart, so the raw copy needn't repeat them. */
export function withoutContextTexts(payload: unknown): unknown {
  const body = payload as { runs?: unknown } | null;
  if (!body || typeof body !== "object" || !Array.isArray(body.runs)) return payload;
  const slim = (run: unknown) => {
    const context = (run as { context?: { parts?: unknown } } | null)?.context;
    if (!context || !Array.isArray(context.parts)) return run;
    const parts = context.parts.map((part: unknown) => {
      const { text: words, ...rest } = (part ?? {}) as { text?: unknown };
      return typeof words === "string" && words ? { ...rest, textRef: contextKey(words) } : part;
    });
    return { ...(run as object), context: { ...context, parts } };
  };
  return { ...body, runs: body.runs.map(slim) };
}

function usageOf(value: unknown, path: string): Usage | undefined {
  if (value === undefined || value === null) return undefined;
  const usage = record(value, path);
  const tokens = (key: keyof Usage) => {
    const amount = count(usage[key], `${path}.${key}`);
    return amount === undefined ? undefined : Math.round(amount);
  };
  const out = definedOnly({
    inputTokens: tokens("inputTokens"),
    outputTokens: tokens("outputTokens"),
    cacheReadTokens: tokens("cacheReadTokens"),
    cacheWriteTokens: tokens("cacheWriteTokens"),
    reasoningTokens: tokens("reasoningTokens"),
  });
  return Object.keys(out).length ? out : undefined;
}

function stepOf(raw: unknown, index: number, runId: string, path: string): StepUpsert {
  const step = record(raw, path);
  const kind = oneOf(step.kind, KINDS, `${path}.kind`) ?? fail(`${path}.kind`, `is required: one of ${KINDS.join(", ")}`);
  const toolName = str(step.toolName);
  const model = str(step.model);
  const tools = step.availableTools === undefined || step.availableTools === null ? undefined : list(step.availableTools, `${path}.availableTools`).map(String);
  const duration = count(step.durationMs, `${path}.durationMs`);
  const attrs: StepAttrs = definedOnly({
    availableTools: tools,
    reasoning: text(step.reasoning),
    stopReason: str(step.stopReason),
    requestParams: metadata(step.requestParams, `${path}.requestParams`),
    extra: metadata(step.extra, `${path}.extra`),
  });
  return definedOnly({
    externalId: step.id === undefined || step.id === null ? `step-${index + 1}` : id(step.id, `${path}.id`),
    runExternalId: runId,
    parentExternalId: step.parentId === undefined || step.parentId === null ? undefined : id(step.parentId, `${path}.parentId`),
    kind,
    name: str(step.name) ?? (kind === "llm" ? model : toolName) ?? KIND_NAMES[kind] ?? kind,
    status: oneOf(step.status, STATUSES, `${path}.status`) ?? (step.error ? "error" : "ok"),
    startedAt: when(step.startedAt, `${path}.startedAt`),
    endedAt: when(step.endedAt, `${path}.endedAt`),
    durationMs: duration === undefined ? undefined : Math.round(duration),
    model,
    provider: str(step.provider),
    usage: usageOf(step.usage, `${path}.usage`),
    reportedCostUsd: count(step.costUsd, `${path}.costUsd`),
    toolName,
    toolCallId: str(step.toolCallId),
    input: step.input ?? undefined,
    output: step.output ?? undefined,
    error: text(step.error),
    seq: index,
    attrs: Object.keys(attrs).length ? attrs : undefined,
  });
}

export function normalizeRunBatch(payload: unknown): NormalizedBatch {
  const body = record(payload, "The body");
  const defaultHarness = harnessOf(body.harness, "harness", "sdk");
  if (!Array.isArray(body.runs)) fail("runs", "is required and must be an array");
  const rawRuns = body.runs as unknown[];
  if (rawRuns.length > MAX_RUNS) fail("runs", `holds ${rawRuns.length} runs; send at most ${MAX_RUNS} per request`);

  const sessions: SessionUpsert[] = list(body.sessions, "sessions").map((raw, index) => {
    const path = `sessions[${index}]`;
    const session = record(raw, path);
    return definedOnly({
      harness: harnessOf(session.harness, `${path}.harness`, defaultHarness),
      externalId: id(session.id, `${path}.id`),
      title: str(session.title),
      cwd: str(session.cwd),
      gitBranch: str(session.gitBranch),
      userRef: str(session.userRef),
      startedAt: when(session.startedAt, `${path}.startedAt`),
      lastEventAt: when(session.lastEventAt, `${path}.lastEventAt`),
      metadata: metadata(session.metadata, `${path}.metadata`),
    });
  });

  const runs: RunUpsert[] = [];
  const steps: StepUpsert[] = [];
  const blobs = new Map<string, unknown>();
  rawRuns.forEach((raw, index) => {
    const path = `runs[${index}]`;
    const run = record(raw, path);
    const externalId = id(run.id, `${path}.id`);
    const contextRef = contextOf(run.context, `${path}.context`, blobs);
    runs.push(
      definedOnly({
        harness: harnessOf(run.harness, `${path}.harness`, defaultHarness),
        externalId,
        sessionExternalId: run.sessionId === undefined || run.sessionId === null ? undefined : id(run.sessionId, `${path}.sessionId`),
        source: "sdk" as const,
        name: str(run.name) ?? firstLine(text(run.input)),
        input: text(run.input),
        output: text(run.output),
        status: oneOf(run.status, STATUSES, `${path}.status`),
        startedAt: when(run.startedAt, `${path}.startedAt`),
        endedAt: when(run.endedAt, `${path}.endedAt`),
        model: str(run.model),
        systemPromptHash: str(run.systemPromptHash),
        metadata: contextRef ? { ...metadata(run.metadata, `${path}.metadata`), contextRef } : metadata(run.metadata, `${path}.metadata`),
        replaceSteps: flag(run.replaceSteps, `${path}.replaceSteps`),
      }),
    );
    const seen = new Set<string>();
    list(run.steps, `${path}.steps`).forEach((rawStep, stepIndex) => {
      const step = stepOf(rawStep, stepIndex, externalId, `${path}.steps[${stepIndex}]`);
      if (seen.has(step.externalId)) fail(`${path}.steps[${stepIndex}].id`, `"${step.externalId}" is used by an earlier step of this run`);
      seen.add(step.externalId);
      steps.push(step);
    });
    if (steps.length > MAX_STEPS) fail("runs", `hold more than ${MAX_STEPS} steps together; send fewer runs per request`);
  });

  return { sessions, runs, steps, ...(blobs.size ? { blobs: [...blobs].map(([key, content]) => ({ key, content })) } : {}) };
}
