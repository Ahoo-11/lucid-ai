import { Hono } from "hono";
import { AgentHubError } from "../agenthub";
import type { AppContext, AppEnv } from "../context";
import {
  BENCHMARK_LIMITS,
  BenchmarkError,
  type NewBenchmark,
  addQuestion,
  benchmarkAccess,
  benchmarkDetail,
  continueBenchmark,
  createBenchmark,
  deleteBenchmark,
  listBenchmarks,
  listQuestions,
  removeQuestion,
  retryFailed,
  stopBenchmark,
  trialDetail,
} from "./service";

export function benchmarkRoutes(ctx: AppContext) {
  const app = new Hono<AppEnv>();

  app.onError((error, c) => {
    if (error instanceof BenchmarkError) return c.json({ error: error.message }, error.status);
    if (error instanceof AgentHubError) return c.json({ error: `AgentHub: ${error.message}` }, 502);
    ctx.log.error("[benchmarks]", error);
    return c.json({ error: "Internal error" }, 500);
  });

  app.get("/access", (c) => c.json(benchmarkAccess(ctx, c.get("projectId"))));

  // Everything else needs an account that may spend AgentHub's money.
  app.use("*", async (c, next) => {
    const access = benchmarkAccess(ctx, c.get("projectId"));
    return access.enabled ? next() : c.json({ error: access.reason }, 403);
  });

  app.get("/options", async (c) => c.json({ ...(await ctx.benchmarks!.hub.options()), limits: BENCHMARK_LIMITS }));

  app.get("/questions", async (c) => c.json({ questions: await listQuestions(ctx, c.get("projectId")) }));
  app.post("/questions", async (c) => c.json({ question: await addQuestion(ctx, c.get("projectId"), await c.req.json().catch(() => ({}))) }, 201));
  app.delete("/questions/:id", async (c) => {
    await removeQuestion(ctx, c.get("projectId"), c.req.param("id"));
    return c.json({ ok: true });
  });

  app.get("/", async (c) => c.json({ benchmarks: await listBenchmarks(ctx, c.get("projectId")) }));
  app.post("/", async (c) => c.json(await createBenchmark(ctx, c.get("projectId"), (await c.req.json().catch(() => ({}))) as NewBenchmark), 201));

  app.get("/:id", async (c) => c.json(await benchmarkDetail(ctx, c.get("projectId"), c.req.param("id"))));
  app.get("/:id/trials/:trial", async (c) => c.json({ trial: await trialDetail(ctx, c.get("projectId"), c.req.param("id"), c.req.param("trial")) }));
  app.post("/:id/stop", async (c) => {
    await stopBenchmark(ctx, c.get("projectId"), c.req.param("id"));
    return c.json({ ok: true });
  });
  app.post("/:id/continue", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { budgetUsd?: unknown };
    await continueBenchmark(ctx, c.get("projectId"), c.req.param("id"), body.budgetUsd);
    return c.json({ ok: true });
  });
  app.post("/:id/retry", async (c) => {
    await retryFailed(ctx, c.get("projectId"), c.req.param("id"));
    return c.json({ ok: true });
  });
  app.delete("/:id", async (c) => {
    await deleteBenchmark(ctx, c.get("projectId"), c.req.param("id"));
    return c.json({ ok: true });
  });

  return app;
}
