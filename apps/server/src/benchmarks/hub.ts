// What a benchmark needs from AgentHub: what may be varied, an agent for one
// setup, and runs on it. AgentHub decides what every agent is; Lucid only names
// what should differ between them.
//
// See .claude/skills/agenthub-integration/SKILL.md before changing this.

import { AGENTHUB_BASE_URL, AgentHubError } from "../agenthub";

export type SetupInput = {
  framework: string;
  providerKeyId: string;
  model: string;
  instructions?: string;
  web?: boolean;
  reasoningEffort?: string;
  thinking?: boolean;
};

/** What AgentHub says the agent is. */
export type SetupDescription = {
  architecture: string;
  provider: string;
  model: string;
  instructions: "shared" | "custom";
  web: boolean;
  reasoningEffort?: string;
  thinking?: boolean;
  unsandboxed: boolean;
};

export type BenchmarkOptions = {
  architectures: { framework: string; label: string; providers: string[]; changes: string[]; unsandboxed: boolean }[];
  instructions: string;
  providerKeys: { id: string; name: string; provider: string }[];
};

export type CreatedSetup = { agentId: string; revision: number | null; fingerprint: string; setup: SetupDescription };

export type HubRun = {
  status: "running" | "completed" | "failed";
  text: string | null;
  error: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
  latencyMs: number | null;
  modelCalls: number | null;
  toolCalls: number | null;
};

export type BenchmarkHub = {
  options: () => Promise<BenchmarkOptions>;
  createSetup: (input: SetupInput, confirmAuthority: boolean) => Promise<CreatedSetup>;
  start: (request: { agentId: string; input: string; sessionId: string; idempotencyKey: string; metadata: Record<string, unknown> }) => Promise<string>;
  read: (runId: string) => Promise<HubRun>;
  cancel: (runId: string) => Promise<void>;
};

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const record = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const ENDED = new Set(["completed", "failed", "cancelled", "requires_action"]);

/** Reads GET /v1/runs/:id/record, whatever runtime made it. */
export function hubRun(body: unknown): HubRun {
  const data = record(record(body).data);
  const status = String(data.status ?? "");
  const usage = record(data.usage);
  const response = record(record(record(data.details).rawData).response);
  const rounds = Array.isArray(response.rounds) ? response.rounds.map(record) : [];
  const steps = Array.isArray(response.steps) ? response.steps.map(record) : [];
  const text = typeof data.output === "string" && data.output.trim() ? data.output : null;
  const thinking = rounds.reduce((sum, round) => sum + (num(round.reasoningTokens) ?? 0), 0);
  return {
    // An agent that stopped to ask for something did not answer.
    status: !ENDED.has(status) ? "running" : status === "completed" && text ? "completed" : "failed",
    text,
    error:
      status === "completed" && text
        ? null
        : typeof data.errorMessage === "string" && data.errorMessage
          ? data.errorMessage
          : status === "requires_action"
            ? "The agent stopped to ask for something instead of answering."
            : status === "completed"
              ? "The agent finished without an answer."
              : null,
    model: typeof data.model === "string" ? data.model : null,
    inputTokens: num(usage.input_tokens) ?? num(usage.inputTokens) ?? num(usage.prompt_tokens),
    outputTokens: num(usage.output_tokens) ?? num(usage.outputTokens) ?? num(usage.completion_tokens),
    reasoningTokens: thinking || num(usage.reasoning_output_tokens) || null,
    costUsd: num(data.costUsd),
    latencyMs: num(data.latencyMs),
    modelCalls: rounds.length || null,
    toolCalls: steps.length ? steps.filter((step) => step.type === "tool_call").length : null,
  };
}

export function benchmarkHub(options: { apiKey: string; baseUrl?: string; fetchImpl?: typeof fetch; log?: Pick<Console, "warn"> }): BenchmarkHub {
  const baseUrl = (options.baseUrl || AGENTHUB_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${options.apiKey}`, ...(body ? { "content-type": "application/json" } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(60_000),
    });
    const json = record(await response.json().catch(() => ({})));
    if (!response.ok) {
      const error = record(json.error);
      const message = typeof json.error === "string" ? json.error : typeof error.message === "string" ? error.message : response.statusText;
      throw new AgentHubError(response.status, typeof error.code === "string" ? error.code : null, message.slice(0, 1000), typeof json.id === "string" ? json.id : null);
    }
    return json;
  };
  return {
    async options() {
      const json = await call("GET", "/v1/benchmark-setups");
      return {
        architectures: (json.architectures as BenchmarkOptions["architectures"]) ?? [],
        instructions: String(json.instructions ?? ""),
        providerKeys: ((json.providerKeys as Record<string, unknown>[]) ?? []).map((key) => ({ id: String(key.id), name: String(key.name), provider: String(key.provider) })),
      };
    },
    async createSetup(input, confirmAuthority) {
      const json = await call("POST", "/v1/benchmark-setups", { ...input, confirmAuthority });
      return { agentId: String(json.agentId), revision: num(json.revision), fingerprint: String(json.fingerprint), setup: json.setup as SetupDescription };
    },
    async start({ idempotencyKey, metadata, ...request }) {
      const json = await call("POST", "/v1/runs", { ...request, async: true, metadata: { source: "lucid-benchmark", ...metadata } }, { "idempotency-key": idempotencyKey });
      const id = json.id ?? json.runId;
      if (!id) throw new AgentHubError(502, null, "AgentHub accepted the run without giving its id");
      // Warnings flag integration mistakes on a run that was still accepted.
      const warnings = Array.isArray(json.warnings) ? json.warnings.map(String) : [];
      if (warnings.length) options.log?.warn(`[benchmarks] run ${String(id)} warnings: ${warnings.join("; ")}`);
      return String(id);
    },
    async read(runId) {
      return hubRun(await call("GET", `/v1/runs/${encodeURIComponent(runId)}/record`));
    },
    async cancel(runId) {
      await call("POST", `/v1/runs/${encodeURIComponent(runId)}/cancel`, {});
    },
  };
}

/** The same key as Lucid's other agents on AgentHub: setups are published in its project. */
export function benchmarkHubFromEnv(read: (name: string) => string | undefined, options: { log?: Pick<Console, "warn"> } = {}): BenchmarkHub | undefined {
  const apiKey = read("AGENTHUB_API_KEY")?.trim();
  return apiKey ? benchmarkHub({ apiKey, baseUrl: read("AGENTHUB_BASE_URL")?.trim() || undefined, ...options }) : undefined;
}
