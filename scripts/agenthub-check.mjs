#!/usr/bin/env node
// AgentHub integration check. Downloaded from https://agenthub.ahusam.com/check.mjs; download it
// again for the newest version. No dependencies: Node 18 or newer.
//
//   node scripts/agenthub-check.mjs                 check once (exit 1 on errors)
//   node scripts/agenthub-check.mjs --watch         keep printing new problems while you test
//   node scripts/agenthub-check.mjs --request run.json   dry-run one POST /v1/runs body
//
// What it checks, in order: that the API key works and which agents it can
// run; that the agent this app is configured with exists and fits how the
// code calls it; and every request AgentHub refused, every run that failed,
// and every run warning for this key, each with the fix. A refused request
// never reaches the app's UI as anything better than an error string, so this
// is where a coding agent finds out what it got wrong.
//
// Options: --since 24h (or 30m, 7d, an ISO time) · --agent <id> · --api-key <key>
//          --base-url <url> · --dir <path> · --no-scan · --json
// The key comes from --api-key, AGENTHUB_API_KEY, or .env.local / .env in the
// working directory. An app that keeps it elsewhere (a Convex deployment, for
// one) passes it in: AGENTHUB_API_KEY=$(npx convex env get AGENTHUB_API_KEY) node scripts/agenthub-check.mjs

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const SERVED_BASE_URL = "https://agenthub.ahusam.com";
const TOOLS_FRAMEWORK = "AgentHub Tools";
const WATCH_INTERVAL_MS = 5_000;

function parseArgs(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;
    const [name, inline] = arg.slice(2).split("=", 2);
    if (inline !== undefined) flags[name] = inline;
    else if (argv[index + 1] && !argv[index + 1].startsWith("--")) flags[name] = argv[++index];
    else flags[name] = true;
  }
  return flags;
}

/** KEY=VALUE lines of the env files a local run would load, without overriding the real environment. */
function readEnvFiles(dir) {
  const values = {};
  for (const name of [".env", ".env.development", ".env.local", ".env.development.local"]) {
    const file = path.join(dir, name);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (!match) continue;
      values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  }
  return values;
}

const flags = parseArgs(process.argv.slice(2));
const dir = path.resolve(typeof flags.dir === "string" ? flags.dir : process.cwd());
const fileEnv = readEnvFiles(dir);
const setting = (name) => (typeof process.env[name] === "string" && process.env[name].trim()) || fileEnv[name] || undefined;

const apiKey = (typeof flags["api-key"] === "string" && flags["api-key"]) || setting("AGENTHUB_API_KEY");
const servedBaseUrl = SERVED_BASE_URL.includes("{") ? undefined : SERVED_BASE_URL;
const baseUrl = String((typeof flags["base-url"] === "string" && flags["base-url"]) || setting("AGENTHUB_BASE_URL") || servedBaseUrl || "").replace(/\/+$/, "");
const configuredAgentId = (typeof flags.agent === "string" && flags.agent) || setting("AGENTHUB_AGENT_ID");
const json = flags.json === true;

const report = { ok: true, baseUrl, key: null, agent: null, codeScan: null, request: null, problems: [] };
const say = (line = "") => { if (!json) console.log(line); };
const errorProblem = (problem) => { report.ok = false; report.problems.push({ severity: "error", ...problem }); };

async function call(pathname, init = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json", "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(body?.error?.message || `HTTP ${response.status}`);
    error.code = body?.error?.code;
    error.status = response.status;
    throw error;
  }
  return body;
}

function printProblem(problem) {
  if (json) return;
  const where = [problem.endpoint, problem.agentId ? `agent ${problem.agentName ? `${problem.agentName} (${problem.agentId})` : problem.agentId}` : null, problem.keyName ? `key "${problem.keyName}"` : null].filter(Boolean).join(" · ");
  console.log("");
  console.log(`${problem.severity === "error" ? "ERROR" : "WARNING"} ${problem.code}${problem.count ? ` x${problem.count}` : ""}${problem.lastSeenAt ? `, last ${problem.lastSeenAt}` : ""}${problem.fixIn ? ` (fix in ${problem.fixIn === "app" ? "this app" : "AgentHub"})` : ""}`);
  if (where) console.log(`  ${where}`);
  console.log(`  ${problem.message}`);
  if (problem.request) {
    const sent = [`fields ${(problem.request.fields || []).join(", ") || "(none)"}`, problem.request.toolExecution ? `toolExecution "${problem.request.toolExecution}"` : null, problem.request.tools?.length ? `tools ${problem.request.tools.join(", ")}` : null].filter(Boolean).join("; ");
    console.log(`  The request sent: ${sent}`);
  }
  if (problem.location) console.log(`  In: ${problem.location}`);
  if (problem.fix) console.log(`  Fix: ${problem.fix}`);
}

/** Source files that send toolExecution "client": the app executes the tools, so the agent must be an AgentHub Tools agent. */
function findClientToolCalls(root) {
  const found = [];
  const skip = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo", "coverage", "_generated", ".vercel", ".output", "out"]);
  const pattern = /["']?toolExecution["']?\s*[:=]\s*["']client["']/;
  let files = 0;
  const walk = (folder) => {
    if (files > 5_000 || found.length >= 10) return;
    let entries;
    try { entries = readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".") && entry.isDirectory() && entry.name !== ".") continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) { if (!skip.has(entry.name)) walk(full); continue; }
      if (!/\.(m?[jt]sx?|cjs|py)$/.test(entry.name) || entry.name === "agenthub-check.mjs") continue;
      files += 1;
      try { if (statSync(full).size > 1_000_000) continue; } catch { continue; }
      const source = readFileSync(full, "utf8");
      if (!pattern.test(source)) continue;
      const line = source.split(/\r?\n/).findIndex((text) => pattern.test(text)) + 1;
      found.push(`${path.relative(root, full).split(path.sep).join("/")}:${line}`);
    }
  };
  walk(root);
  return found;
}

function problemKey(problem) {
  return [problem.kind, problem.code, problem.endpoint, problem.agentId, problem.keyName].join("|");
}

async function main() {
  if (!baseUrl) {
    console.error("No AgentHub URL. Set AGENTHUB_BASE_URL or pass --base-url, or download this script from your AgentHub's /check.mjs.");
    process.exit(2);
  }
  if (!apiKey) {
    console.error("No AGENTHUB_API_KEY in the environment, .env.local, or .env, so there is nothing to check with.");
    console.error("If this app keeps it elsewhere, pass it in, for a Convex app: AGENTHUB_API_KEY=$(npx convex env get AGENTHUB_API_KEY) node scripts/agenthub-check.mjs");
    process.exit(2);
  }
  if (apiKey.startsWith("ah_mcp_")) {
    console.error("AGENTHUB_API_KEY holds an MCP key (ah_mcp_). That key is for a coding agent's MCP connection; the app needs a project API key (ah_live_) from AgentHub settings.");
    process.exit(1);
  }

  // 1. The key, and what it can run.
  let me;
  try {
    me = await call("/v1/me");
  } catch (error) {
    errorProblem({ code: error.code || "key_check_failed", message: `GET /v1/me failed: ${error.message}`, fix: error.status === 401 ? "The key is wrong or revoked. Create a project API key in AgentHub settings." : null, fixIn: "app" });
    return finish();
  }
  const agents = Array.isArray(me.agents) ? me.agents : [];
  report.key = { app: me.connectedApp?.name ?? null, prefix: me.connectedApp?.keyPrefix ?? null, project: me.project?.name ?? null, agents: agents.length };
  say(`AgentHub ${baseUrl}`);
  say(`OK key ${me.connectedApp?.keyPrefix ?? ""}... ("${me.connectedApp?.name ?? "app"}") for project ${me.project?.name ?? "(several)"}; it can run ${agents.length} agent${agents.length === 1 ? "" : "s"}.`);

  // 2. The agent this app is configured with.
  const agent = configuredAgentId ? agents.find((entry) => entry.id === configuredAgentId) : null;
  if (configuredAgentId && !agent) {
    errorProblem({
      kind: "configuration", code: "agent_not_visible", fixIn: "app",
      message: `AGENTHUB_AGENT_ID ${configuredAgentId} is not one of the agents this key can run.`,
      fix: `Use one of: ${agents.map((entry) => `${entry.id} (${entry.name}, ${entry.framework})`).join("; ") || "none; publish an agent first"}.`,
    });
  } else if (agent) {
    report.agent = { id: agent.id, name: agent.name, framework: agent.framework };
    say(`OK agent ${agent.name} (${agent.id}) runs on ${agent.framework}.`);
  } else {
    say("No AGENTHUB_AGENT_ID here, so the agent check is skipped. Pass --agent <id> to include it.");
  }

  // 3. How the code calls it.
  if (flags["no-scan"] !== true) {
    const clientToolCalls = findClientToolCalls(dir);
    report.codeScan = { clientToolCalls };
    if (clientToolCalls.length) {
      const toolsAgents = agents.filter((entry) => entry.framework === TOOLS_FRAMEWORK);
      if (agent && agent.framework !== TOOLS_FRAMEWORK) {
        errorProblem({
          kind: "configuration", code: "client_tools_need_tools_agent", fixIn: "app",
          message: `This code sends toolExecution "client" (it runs the tools itself), but its agent ${agent.name} is published as ${agent.framework}, which runs its own tools inside AgentHub. Every such request is refused with configuration_override_not_allowed.`,
          location: clientToolCalls.join(", "),
          fix: toolsAgents.length
            ? `Set AGENTHUB_AGENT_ID to an "${TOOLS_FRAMEWORK}" agent: ${toolsAgents.map((entry) => `${entry.id} (${entry.name})`).join("; ")}. Or stop sending tools and toolExecution, and let ${agent.name} use its own.`
            : `Publish an "${TOOLS_FRAMEWORK}" agent whose clientTools.allowed lists these tools and set AGENTHUB_AGENT_ID to it. Or stop sending tools and toolExecution, and let ${agent.name} use its own.`,
        });
      } else if (!agent && !toolsAgents.length) {
        errorProblem({
          kind: "configuration", code: "client_tools_need_tools_agent", fixIn: "app",
          message: `This code sends toolExecution "client", which needs an "${TOOLS_FRAMEWORK}" agent, and this key cannot run one.`,
          location: clientToolCalls.join(", "),
          fix: `Publish an "${TOOLS_FRAMEWORK}" agent whose clientTools.allowed lists the tools, in a project this key covers.`,
        });
      } else {
        say(`OK code sends client tools (${clientToolCalls.length} place${clientToolCalls.length === 1 ? "" : "s"}) and ${agent ? "its agent is" : "this key can run"} an "${TOOLS_FRAMEWORK}" agent.`);
      }
    }
  }

  // 4. A request, dry-run.
  if (typeof flags.request === "string") {
    let body;
    try { body = JSON.parse(readFileSync(path.resolve(flags.request), "utf8")); }
    catch (error) { console.error(`${flags.request}: ${error.message}`); process.exit(2); }
    if (!body.agentId && configuredAgentId) body.agentId = configuredAgentId;
    const validation = await call("/v1/runs/validate", { method: "POST", body: JSON.stringify(body) });
    report.request = validation;
    if (validation.valid) say(`OK ${flags.request} would be accepted by ${validation.agent?.name ?? "the agent"} (${validation.execution === "client_tools" ? "the app executes the tools" : "AgentHub runs it"}).`);
    else errorProblem({ kind: "request", code: validation.error.code, httpStatus: validation.error.httpStatus, fixIn: "app", message: `${flags.request} would be refused: ${validation.error.message}`, fix: validation.error.fix });
    for (const warning of validation.warnings ?? []) report.problems.push({ severity: "warning", code: String(warning).split(":")[0], message: String(warning), fixIn: "app" });
  }

  // 5. What actually happened.
  const since = typeof flags.since === "string" ? flags.since : "24h";
  const check = await call(`/v1/integration/errors?since=${encodeURIComponent(since)}`);
  report.since = check.since;
  for (const problem of check.problems) {
    if (problem.severity === "error") report.ok = false;
    report.problems.push(problem);
  }
  return finish(check);
}

function finish(check) {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const problem of report.problems) printProblem(problem);
    console.log("");
    const errors = report.problems.filter((problem) => problem.severity === "error").length;
    const warnings = report.problems.length - errors;
    console.log(errors
      ? `${errors} error${errors === 1 ? "" : "s"}${warnings ? ` and ${warnings} warning${warnings === 1 ? "" : "s"}` : ""}${report.since ? ` since ${report.since}` : ""}. Fix what is marked "fix in this app"; the rest is AgentHub's side.`
      : `No errors${warnings ? `, ${warnings} warning${warnings === 1 ? "" : "s"}` : ""}${report.since ? ` since ${report.since}` : ""}.`);
  }
  if (flags.watch === true && check) return watch(check);
  process.exit(report.ok ? 0 : 1);
}

/** Prints each problem that is new or happened again, as it happens. */
async function watch(first) {
  const seen = new Map(first.problems.map((problem) => [problemKey(problem), problem.lastSeenAt]));
  if (!json) console.log(`\nWatching for new problems every ${WATCH_INTERVAL_MS / 1000}s. Use the app; press Ctrl+C to stop.`);
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, WATCH_INTERVAL_MS));
    let check;
    try { check = await call("/v1/integration/errors?since=10m"); }
    catch (error) { if (!json) console.log(`(could not reach AgentHub: ${error.message}; retrying)`); continue; }
    for (const problem of check.problems) {
      const key = problemKey(problem);
      if (seen.get(key) === problem.lastSeenAt) continue;
      seen.set(key, problem.lastSeenAt);
      if (json) console.log(JSON.stringify(problem));
      else printProblem(problem);
    }
  }
}

main().catch((error) => {
  console.error(`agenthub-check: ${error.message}`);
  process.exit(1);
});
