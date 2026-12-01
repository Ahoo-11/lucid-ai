import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { count } from "drizzle-orm";
import { agentHubFromEnv } from "./agenthub";
import { aiFromEnv, providerLabel } from "./ai";
import { createApp } from "./app";
import { benchmarkHubFromEnv } from "./benchmarks/hub";
import { resumeBenchmarks } from "./benchmarks/service";
import { clerkAuth } from "./clerk";
import { openDb, schema } from "./db";
import { createApiKey, ensureDefaultProject } from "./keys";
import { LiveHub } from "./live";
import { startCatalogRefresh } from "./pricing";
import { userEnv } from "./secrets";
import { rollupRuns } from "./writer";

// 4318 is the standard OTLP/HTTP port, so exporters' default endpoint
// (http://localhost:4318) reaches this server with no path configuration.
const port = Number(process.env.PORT ?? 4318);
const host = process.env.HOST ?? "127.0.0.1";
// Defaults to <repo>/.lucid whatever folder npm runs this from, so the CLI
// (run from the repo root) finds the key the server writes there.
const dataDir = resolve(process.env.LUCID_DATA_DIR ?? fileURLToPath(new URL("../../../.lucid", import.meta.url)));
const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
// On a public address Lucid is hosted: people sign in, each account gets its
// own project, and every sender needs a key. LUCID_AUTH=on forces it locally.
const localMode = loopback && process.env.LUCID_AUTH !== "on";
const signups = process.env.LUCID_SIGNUPS !== "closed";

mkdirSync(dataDir, { recursive: true });
const { db } = await openDb({ databaseUrl: process.env.DATABASE_URL, dataDir: process.env.DATABASE_URL ? undefined : join(dataDir, "db") });
const projectId = await ensureDefaultProject(db);

// First local start: create an ingest key and leave it where the local CLI finds it.
const [{ keys } = { keys: 0 }] = await db.select({ keys: count() }).from(schema.apiKeys);
if (localMode && keys === 0) {
  const created = await createApiKey(db, projectId, "Local key");
  writeFileSync(join(dataDir, "api-key"), created.key);
  console.info(`Created an ingest key (saved to ${join(dataDir, "api-key")})`);
}

// Hosted sign-in: Clerk when both keys are set, else built-in email + password.
const clerkSecret = userEnv("CLERK_SECRET_KEY");
const clerkPublishable = userEnv("CLERK_PUBLISHABLE_KEY");
const clerk = !localMode && clerkSecret && clerkPublishable ? clerkAuth({ secretKey: clerkSecret, publishableKey: clerkPublishable }) : undefined;
if (!localMode && !clerk && (clerkSecret || clerkPublishable)) console.warn("Clerk: set both CLERK_SECRET_KEY and CLERK_PUBLISHABLE_KEY; using email + password sign-in.");

const live = new LiveHub();
// Inbox diagnoses, fix tests, Arena replays and the judge use your own key:
// Meta's Muse Spark (META_API_KEY, or BASETEN_API_KEY), or OpenRouter (one key, every model).
const ai = aiFromEnv(userEnv);
console.info(
  ai
    ? `AI: ${providerLabel(ai.info.provider)}${ai.info.model ? `, ${ai.info.model}` : ""}, for Inbox diagnoses and the Arena.`
    : "AI: no META_API_KEY, BASETEN_API_KEY or OPENROUTER_API_KEY set, so Arena replays are off, and Inbox diagnoses too unless AGENTHUB_API_KEY is set. See .env.example.",
);
// Hosted Lucid: Inbox diagnoses run on Lucid's agent on AgentHub (see agenthub.ts).
const agentHub = agentHubFromEnv(userEnv, { log: console });
if (agentHub) console.info("AgentHub: Inbox diagnoses run on the Lucid Failure Analyst agent.");
// Benchmarks use the same AgentHub key. Hosted, name the Lucid project that may run them.
const hub = benchmarkHubFromEnv(userEnv, { log: console });
const benchmarks = hub ? { hub, projects: new Set((userEnv("LUCID_BENCHMARK_PROJECTS") ?? "").split(",").map((id) => id.trim()).filter(Boolean)) } : undefined;
const ctx = { db, live, localMode, signups, defaultProjectId: projectId, log: console, chat: ai?.chat, ai: ai?.info, clerk, agentHub, benchmarks };
console.info(
  localMode
    ? "Mode: local (no sign-in, this machine only)"
    : `Mode: hosted (${clerk ? "Clerk" : "email + password"} sign-in, sign-ups ${signups ? "open" : "closed"})`,
);

if (process.env.LUCID_OFFLINE !== "1") {
  startCatalogRefresh(db, async (runIds) => {
    await rollupRuns(db, runIds);
    live.publish({ projectId, runIds });
  });
}

void resumeBenchmarks(ctx).catch((error) => console.error("[benchmarks]", error));

serve({ fetch: createApp(ctx).fetch, port, hostname: host }, (info) => {
  console.info(`Lucid is listening on http://${host}:${info.port}  (OTLP: http://${host}:${info.port}/v1/traces)`);
});
