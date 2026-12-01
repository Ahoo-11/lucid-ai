CREATE TABLE "benchmark_agents" (
	"agent_id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "benchmarks" ADD COLUMN "earlier_usd" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
INSERT INTO "benchmark_agents" ("agent_id") SELECT DISTINCT "agent_id" FROM "benchmark_setups" ON CONFLICT DO NOTHING;
