// Runs Lucid's agents on AgentHub (https://agenthub.ahusam.com). The agents
// live there, with their instructions, model and provider key; Lucid holds only
// their ids and calls them with POST /v1/runs. Set AGENTHUB_API_KEY (a project
// API key, ah_live_..., server-side only) to use them. Without it, Lucid's own
// model key (ai.ts) does the work, as in local and self-hosted mode.
//
// See .claude/skills/agenthub-integration/SKILL.md before changing this.

import { sql } from "drizzle-orm";
import { schema } from "./db";

/** "Lucid Failure Analyst" in the Lucid project: writes Inbox diagnoses. */
export const DIAGNOSIS_AGENT_ID = "j578ha427vy3ga65w8mfhsmx2d8k42x6";

/** "Lucid Benchmark Judge" in the Lucid project: says which checks a benchmark answer meets. */
export const BENCHMARK_JUDGE_AGENT_ID = "j574hpha23hjt25ccgz4svayn98k8ssr";

/**
 * Leaves out benchmark runs, which are Lucid's own work and not problems of the
 * agents it watches, and the judge's. Also leaves out the analyst's own runs, which AgentHub sends here like any other
 * agent's. They stay in Runs and Usage, but are never made into problems: a
 * diagnosis that failed would become one, and diagnosing that could fail too.
 * AgentHub sets the agent's id itself, so an agent's name can't hide its runs.
 */
export const notLucidsOwnRun = sql`(
  coalesce(${schema.runs.metadata}->>'agentId', '') not in (${DIAGNOSIS_AGENT_ID}, ${BENCHMARK_JUDGE_AGENT_ID})
  and not exists (select 1 from ${schema.benchmarkAgents} where ${schema.benchmarkAgents.agentId} = ${schema.runs.metadata}->>'agentId')
)`;

export const AGENTHUB_BASE_URL = "https://agenthub.ahusam.com";

export type AgentRunRequest = {
  agentId: string;
  /** One stable id per conversation; AgentHub keeps its history. */
  sessionId: string;
  input: string;
  /** Who and where: ids, never instructions. */
  context?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  /** The same key for the same attempt, so a retry reattaches instead of running twice. */
  idempotencyKey: string;
};

export type AgentRunResult = {
  runId: string;
  text: string | undefined;
  /** The model AgentHub ran it on. */
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  latencyMs: number;
  warnings: string[];
};

export class AgentHubError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly runId: string | null = null,
  ) {
    super(message);
  }
}

export type AgentHubClient = { run: (request: AgentRunRequest, signal?: AbortSignal) => Promise<AgentRunResult> };

type RunBody = {
  id?: string;
  status?: string;
  model?: string;
  output?: { text?: unknown } | null;
  usage?: { input_tokens?: number; output_tokens?: number } | null;
  attempts?: { costUsd?: number }[];
  latencyMs?: number;
  warnings?: unknown[];
  error?: { code?: string; message?: string } | string | null;
};

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);

export function agentHubClient(options: { apiKey: string; baseUrl?: string; fetchImpl?: typeof fetch; log?: Pick<Console, "warn"> }): AgentHubClient {
  const baseUrl = (options.baseUrl || AGENTHUB_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    async run(request, signal) {
      const started = Date.now();
      const response = await fetchImpl(`${baseUrl}/v1/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": request.idempotencyKey,
        },
        body: JSON.stringify({
          agentId: request.agentId,
          sessionId: request.sessionId,
          input: request.input,
          ...(request.context ? { context: request.context } : {}),
          metadata: { source: "lucid", ...request.metadata },
        }),
        signal: signal ?? AbortSignal.timeout(180_000),
      });
      const body = (await response.json().catch(() => ({}))) as RunBody;
      const error = typeof body.error === "string" ? { message: body.error } : body.error;
      if (!response.ok) {
        throw new AgentHubError(response.status, error?.code ?? null, `AgentHub ${response.status}${error?.code ? ` ${error.code}` : ""}: ${error?.message ?? response.statusText}`.slice(0, 1000), body.id ?? null);
      }
      const warnings = (body.warnings ?? []).map(String);
      // Warnings flag integration mistakes on a run that still succeeded.
      if (warnings.length) options.log?.warn(`[agenthub] run ${body.id} warnings: ${warnings.join("; ")}`);
      if (body.status !== "completed") {
        throw new AgentHubError(response.status, error?.code ?? null, `AgentHub run ${body.id ?? "?"} ${body.status ?? "ended"}: ${error?.message ?? "no answer"}`.slice(0, 1000), body.id ?? null);
      }
      const text = typeof body.output?.text === "string" && body.output.text.trim() ? body.output.text : undefined;
      const costs = (body.attempts ?? []).map((a) => num(a.costUsd)).filter((c): c is number => c !== null);
      return {
        runId: String(body.id),
        text,
        model: typeof body.model === "string" ? body.model : null,
        inputTokens: num(body.usage?.input_tokens),
        outputTokens: num(body.usage?.output_tokens),
        costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
        latencyMs: num(body.latencyMs) ?? Date.now() - started,
        warnings,
      };
    },
  };
}

/** AgentHub when AGENTHUB_API_KEY is set; AGENTHUB_BASE_URL points at another deployment. */
export function agentHubFromEnv(read: (name: string) => string | undefined, options: { fetchImpl?: typeof fetch; log?: Pick<Console, "warn"> } = {}): AgentHubClient | undefined {
  const apiKey = read("AGENTHUB_API_KEY")?.trim();
  if (!apiKey) return undefined;
  return agentHubClient({ apiKey, baseUrl: read("AGENTHUB_BASE_URL")?.trim() || undefined, ...options });
}
