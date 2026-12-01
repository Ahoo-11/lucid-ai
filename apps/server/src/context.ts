import type { AgentHubClient } from "./agenthub";
import type { BenchmarkHub } from "./benchmarks/hub";
import type { AiInfo } from "./ai";
import type { ClerkAuth } from "./clerk";
import type { Db } from "./db";
import type { ChatClient } from "./arena/llm";
import type { LiveHub } from "./live";

export type AppContext = {
  db: Db;
  live: LiveHub;
  /**
   * Local mode: one project, no dashboard login, and ingest without a key is
   * accepted (the server only listens on loopback). Otherwise (hosted) people
   * sign in, each account has its own project, and every sender needs a key.
   */
  localMode: boolean;
  defaultProjectId: string;
  /** Hosted mode: whether new accounts can sign up (default true). */
  signups?: boolean;
  /** Hosted mode with Clerk keys: Clerk handles sign-in instead of email + password. */
  clerk?: ClerkAuth;
  log: Pick<Console, "info" | "warn" | "error">;
  /**
   * Model access for Inbox diagnoses, Arena replays and the judge (bring your
   * own key). Unset when no key is configured; the Arena then explains how to add one.
   */
  chat?: ChatClient;
  /** Which provider and model `chat` reaches (see ai.ts). */
  ai?: AiInfo;
  /**
   * Lucid's agents on AgentHub (AGENTHUB_API_KEY). When set, Inbox diagnoses
   * run there instead of on `chat`; unset in local and self-hosted mode.
   */
  agentHub?: AgentHubClient;
  /**
   * Benchmarks run agents on the AgentHub account behind AGENTHUB_API_KEY and
   * spend its money, so when hosted only the accounts named here may use them.
   */
  benchmarks?: { hub: BenchmarkHub; projects: Set<string>; pollMs?: number };
};

/** keyId: the key an ingest request came with ("local" without one), which tells machines apart. */
export type AppEnv = { Variables: { projectId: string; keyId?: string } };
