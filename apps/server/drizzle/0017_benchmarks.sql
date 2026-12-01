CREATE TABLE "benchmark_items" (
	"id" text PRIMARY KEY NOT NULL,
	"benchmark_id" text NOT NULL,
	"seq" integer NOT NULL,
	"title" text NOT NULL,
	"prompt" text NOT NULL,
	"criteria" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "benchmark_questions" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"title" text NOT NULL,
	"prompt" text NOT NULL,
	"criteria" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "benchmark_setups" (
	"id" text PRIMARY KEY NOT NULL,
	"benchmark_id" text NOT NULL,
	"seq" integer NOT NULL,
	"label" text NOT NULL,
	"input" jsonb NOT NULL,
	"setup" jsonb NOT NULL,
	"agent_id" text NOT NULL,
	"revision" integer,
	"fingerprint" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "benchmark_trials" (
	"id" text PRIMARY KEY NOT NULL,
	"benchmark_id" text NOT NULL,
	"item_id" text NOT NULL,
	"setup_id" text NOT NULL,
	"repeat" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"run_id" text,
	"output" text,
	"error" text,
	"model" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"reasoning_tokens" integer,
	"model_calls" integer,
	"tool_calls" integer,
	"cost_usd" double precision,
	"latency_ms" integer,
	"score" double precision,
	"checks" jsonb,
	"judge_run_id" text,
	"judge_error" text,
	"judge_cost_usd" double precision,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "benchmarks" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"repeats" integer NOT NULL,
	"budget_usd" double precision NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"stop_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "benchmark_items" ADD CONSTRAINT "benchmark_items_benchmark_id_benchmarks_id_fk" FOREIGN KEY ("benchmark_id") REFERENCES "public"."benchmarks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "benchmark_questions" ADD CONSTRAINT "benchmark_questions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "benchmark_setups" ADD CONSTRAINT "benchmark_setups_benchmark_id_benchmarks_id_fk" FOREIGN KEY ("benchmark_id") REFERENCES "public"."benchmarks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "benchmark_trials" ADD CONSTRAINT "benchmark_trials_benchmark_id_benchmarks_id_fk" FOREIGN KEY ("benchmark_id") REFERENCES "public"."benchmarks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "benchmark_trials" ADD CONSTRAINT "benchmark_trials_item_id_benchmark_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."benchmark_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "benchmark_trials" ADD CONSTRAINT "benchmark_trials_setup_id_benchmark_setups_id_fk" FOREIGN KEY ("setup_id") REFERENCES "public"."benchmark_setups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "benchmarks" ADD CONSTRAINT "benchmarks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "benchmark_questions_project" ON "benchmark_questions" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "benchmark_setups_agent" ON "benchmark_setups" USING btree ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "benchmark_trials_once" ON "benchmark_trials" USING btree ("item_id","setup_id","repeat");--> statement-breakpoint
CREATE INDEX "benchmark_trials_benchmark" ON "benchmark_trials" USING btree ("benchmark_id","status");--> statement-breakpoint
CREATE INDEX "benchmarks_project" ON "benchmarks" USING btree ("project_id","created_at");