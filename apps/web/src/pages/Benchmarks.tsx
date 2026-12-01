import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronUp, FlaskConical, Loader2, Plus, Trash2, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { type Benchmark, type BenchmarkOptions, type BenchmarkQuestion, type BenchmarkSetupInput, api } from "../api";
import { ago, cost, duration, plural, tokens } from "../format";
import { BUTTON, BackLink, Card, Chip, Empty, LABEL, PageHeader, Prose, Section, Segmented, cx } from "../ui";

const FIELD =
  "w-full rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5 text-sm shadow-[0_1px_2px_rgba(24,24,27,0.04)] outline-none placeholder:text-zinc-400 focus:border-zinc-400 focus:ring-4 focus:ring-zinc-900/5 dark:border-white/10 dark:bg-zinc-950 dark:focus:border-white/25 dark:focus:ring-white/5";
const MORE_LINK = "inline-flex items-center gap-1 text-xs font-medium text-zinc-600 hover:text-zinc-900 dark:text-zinc-300 dark:hover:text-white";
const NOTICE = "border-amber-200 bg-amber-50/70 p-5 text-sm dark:border-white/10 dark:bg-white/[0.03]";

const percent = (share: number | null) => (share === null ? "—" : `${Math.round(share * 100)}%`);
const points = (share: number) => `${Math.round(Math.abs(share) * 100)} points`;
const errorText = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong.");

function Problem({ error }: { error: unknown }) {
  return error ? (
    <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
      {errorText(error)}
    </p>
  ) : null;
}

/** Shows why benchmarks are off for this account instead of a page that can't work. */
function Gate({ children }: { children: ReactNode }) {
  const access = useQuery({ queryKey: ["benchmarks", "access"], queryFn: api.benchmarks.access, staleTime: 60_000 });
  if (access.isPending) return null;
  if (access.data?.enabled) return children;
  return (
    <div className="space-y-8">
      <PageHeader title="Benchmarks" sub="Give the same questions to different agents and see which does better." />
      <Card className={NOTICE}>
        {access.data && !access.data.enabled ? access.data.reason : errorText(access.error)}
        {access.data && !access.data.enabled && access.data.projectId && (
          <p className="mt-2">
            This account is <code className="font-mono">{access.data.projectId}</code>.
          </p>
        )}
      </Card>
    </div>
  );
}

// ── List ──────────────────────────────────────────────────────────────────

const STATUS_LABEL: Record<string, string> = { running: "Running", done: "Done", stopped: "Stopped" };

function Status({ status }: { status: string }) {
  return (
    <span
      className={cx(
        "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset",
        status === "done"
          ? "bg-emerald-50 text-emerald-700 ring-emerald-600/15 dark:bg-emerald-500/10 dark:text-emerald-300 dark:ring-emerald-400/20"
          : "bg-zinc-100 text-zinc-600 ring-zinc-500/10 dark:bg-white/[0.07] dark:text-zinc-300 dark:ring-white/10",
      )}
    >
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}

export function Benchmarks() {
  return (
    <Gate>
      <List />
    </Gate>
  );
}

function List() {
  const list = useQuery({
    queryKey: ["benchmarks", "list"],
    queryFn: api.benchmarks.list,
    refetchInterval: (query) => (query.state.data?.benchmarks.some((b) => b.status === "running") ? 5000 : false),
  });
  const rows = list.data?.benchmarks ?? [];
  return (
    <div className="space-y-8">
      <PageHeader title="Benchmarks" sub="Give the same questions to different agents and see which does better.">
        <Link to="/benchmarks/new" className={BUTTON.primary}>
          <Plus className="size-4" /> New benchmark
        </Link>
      </PageHeader>
      <Problem error={list.error} />
      {list.isPending ? null : rows.length === 0 ? (
        <Card>
          <Empty icon={<FlaskConical className="size-6" />} title="No benchmarks yet">
            Pick some questions and two or more agent setups. Lucid runs every question on every setup, checks the answers, and shows what helped.
          </Empty>
        </Card>
      ) : (
        <Card className="divide-y divide-zinc-100 overflow-hidden dark:divide-white/[0.06]">
          {rows.map((b) => (
            <Link key={b.id} to={`/benchmarks/${b.id}`} className="flex items-center gap-4 px-5 py-4 transition-colors hover:bg-zinc-50/80 dark:hover:bg-white/[0.03]">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">{b.name}</div>
                <div className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                  {plural(b.questions, "question")} · {plural(b.setups, "setup")} · {b.finished} of {plural(b.trials, "answer")} · {cost(b.spentUsd)} spent
                </div>
              </div>
              <Status status={b.status} />
              <span className="hidden w-20 shrink-0 text-right text-xs text-zinc-400 sm:block">{ago(b.createdAt)}</span>
            </Link>
          ))}
        </Card>
      )}
    </div>
  );
}

// ── New ───────────────────────────────────────────────────────────────────

type Draft = BenchmarkSetupInput & { key: number; open: boolean };
let nextKey = 1;

const draftFor = (options: BenchmarkOptions, framework: string, from?: Draft): Draft => {
  const architecture = options.architectures.find((a) => a.framework === framework)!;
  const usable = options.providerKeys.filter((k) => architecture.providers.includes(k.provider));
  // OpenRouter reaches every model on every architecture, which keeps a comparison to one change.
  const key = usable.find((k) => k.id === from?.providerKeyId) ?? usable.find((k) => k.provider === "OpenRouter") ?? usable[0];
  return {
    key: nextKey++,
    open: false,
    framework,
    providerKeyId: key?.id ?? "",
    model: from?.model ?? "",
    ...(from?.instructions ? { instructions: from.instructions } : {}),
    ...(architecture.changes.includes("web") && from?.web === false ? { web: false } : {}),
    ...(architecture.changes.includes("reasoningEffort") && from?.reasoningEffort ? { reasoningEffort: from.reasoningEffort } : {}),
    ...(architecture.changes.includes("thinking") && from?.thinking ? { thinking: true } : {}),
  };
};

export function NewBenchmark() {
  return (
    <Gate>
      <NewForm />
    </Gate>
  );
}

function NewForm() {
  const navigate = useNavigate();
  const options = useQuery({ queryKey: ["benchmarks", "options"], queryFn: api.benchmarks.options, staleTime: 60_000 });
  const questions = useQuery({ queryKey: ["benchmarks", "questions"], queryFn: api.benchmarks.questions });
  const models = useQuery({ queryKey: ["arena", "models"], queryFn: api.arena.models, staleTime: 60_000 });
  const [picked, setPicked] = useState<string[]>(["default:earn-1000"]);
  const [setups, setSetups] = useState<Draft[]>([]);
  const [repeats, setRepeats] = useState(3);
  const [budget, setBudget] = useState("5");
  const [accepted, setAccepted] = useState(false);
  useEffect(() => {
    if (!options.data || setups.length) return;
    setSetups(options.data.architectures.slice(0, 2).map((a) => draftFor(options.data, a.framework)));
  }, [options.data, setups.length]);

  const list = questions.data?.questions ?? [];
  const unsandboxed = setups.some((s) => options.data?.architectures.find((a) => a.framework === s.framework)?.unsandboxed);
  const answers = picked.length * setups.length * repeats;
  const budgetUsd = Number(budget);
  const create = useMutation({
    mutationFn: () =>
      api.benchmarks.create({ questionIds: picked, setups: setups.map(({ key: _key, open: _open, ...setup }) => setup), repeats, budgetUsd, acceptUnsandboxed: accepted }),
    onSuccess: ({ id }) => navigate(`/benchmarks/${id}`),
  });
  const ready = picked.length > 0 && setups.length > 1 && setups.every((s) => s.model.trim() && s.providerKeyId) && budgetUsd > 0 && (!unsandboxed || accepted);
  const update = (key: number, next: Partial<Draft>) => setSetups((all) => all.map((s) => (s.key === key ? { ...s, ...next } : s)));

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader back={<BackLink to="/benchmarks">Benchmarks</BackLink>} title="New benchmark" sub="Every question goes to every setup. Each answer is checked on the same points." />

      <Card className="space-y-4 p-6">
        <Section title="Questions" aside={<span className="text-xs text-zinc-500">{picked.length} picked</span>}>
          <div className="space-y-2">
            {list.map((question) => (
              <QuestionRow
                key={question.id}
                question={question}
                picked={picked.includes(question.id)}
                onToggle={() => setPicked((all) => (all.includes(question.id) ? all.filter((id) => id !== question.id) : [...all, question.id]))}
                onRemoved={() => setPicked((all) => all.filter((id) => id !== question.id))}
              />
            ))}
          </div>
          <AddQuestion onAdded={(id) => setPicked((all) => [...all, id])} />
          <Problem error={questions.error} />
        </Section>
      </Card>

      <Card className="space-y-4 p-6">
        <Section title="Setups" hint="The others are compared with the first">
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            Start with one, then add others that change one thing. Setups have an empty workspace, no memory and none of your connected tools, so a question can run many times without touching anything real.
          </p>
          <Problem error={options.error} />
          {options.data &&
            setups.map((setup, index) => (
              <SetupForm
                key={setup.key}
                index={index}
                setup={setup}
                options={options.data}
                models={models.data?.models ?? []}
                onChange={(next) => update(setup.key, next)}
                onFramework={(framework) => setSetups((all) => all.map((s) => (s.key === setup.key ? { ...draftFor(options.data, framework, s), key: s.key, open: s.open } : s)))}
                onRemove={setups.length > 2 ? () => setSetups((all) => all.filter((s) => s.key !== setup.key)) : undefined}
              />
            ))}
          <datalist id="benchmark-models">
            {(models.data?.models ?? []).map((m) => (
              <option key={m.id} value={m.id} />
            ))}
          </datalist>
          {options.data && setups.length < options.data.limits.setups && (
            <button
              type="button"
              className={BUTTON.secondary}
              onClick={() =>
                setSetups((all) => {
                  const used = new Set(all.map((s) => s.framework));
                  const next = options.data.architectures.find((a) => !used.has(a.framework)) ?? options.data.architectures[0]!;
                  return [...all, draftFor(options.data, next.framework, all[0])];
                })
              }
            >
              <Plus className="size-4" /> Add a setup
            </button>
          )}
        </Section>
      </Card>

      <Card className="space-y-5 p-6">
        <Section title="Times to ask each question" hint="One answer proves little; three shows how much they vary">
          <Segmented label="Times to ask each question" value={repeats} onChange={setRepeats} options={[1, 2, 3, 4, 5].map((n) => ({ value: n, label: String(n) }))} />
        </Section>
        <Section title="Spending limit in US dollars">
          <input type="number" min={0.1} max={options.data?.limits.budgetUsd} step={0.5} value={budget} onChange={(e) => setBudget(e.target.value)} aria-label="Spending limit in US dollars" className={cx(FIELD, "max-w-40 tabular-nums")} />
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {plural(answers, "answer")}, each checked by the judge. Nothing new starts once this much is spent; answers under way are finished, so it can go slightly over.
          </p>
        </Section>
        {unsandboxed && (
          <label className="flex items-start gap-2.5 text-sm">
            <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} className="mt-0.5 accent-brand-600" />
            <span>Claude Code and Prime Agent run without a sandbox on AgentHub's worker: they can run commands there and reach the internet. I accept that for this benchmark.</span>
          </label>
        )}
        <Problem error={create.error} />
        <button type="button" disabled={!ready || create.isPending} onClick={() => create.mutate()} className={BUTTON.primary}>
          {create.isPending && <Loader2 className="size-4 animate-spin" />}
          {create.isPending ? "Preparing the setups" : `Run ${plural(answers, "answer")}`}
        </button>
      </Card>
    </div>
  );
}

function QuestionRow({ question, picked, onToggle, onRemoved }: { question: BenchmarkQuestion; picked: boolean; onToggle: () => void; onRemoved: () => void }) {
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => api.benchmarks.removeQuestion(question.id),
    onSuccess: () => {
      onRemoved();
      return queryClient.invalidateQueries({ queryKey: ["benchmarks", "questions"] });
    },
  });
  return (
    <div className={cx("rounded-xl border p-3.5", picked ? "border-zinc-400 dark:border-white/30" : "border-zinc-200 dark:border-white/10")}>
      <div className="flex items-start gap-3">
        <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 text-sm">
          <input type="checkbox" checked={picked} onChange={onToggle} className="mt-0.5 accent-brand-600" />
          <span className="min-w-0">
            <span className="font-medium">{question.title}</span>
            {question.custom && <span className="ml-2 text-xs text-zinc-500">Yours</span>}
          </span>
        </label>
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className={MORE_LINK}>
          {open ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />} {plural(question.criteria.length, "check")}
        </button>
        {question.custom && (
          <button type="button" onClick={() => remove.mutate()} disabled={remove.isPending} aria-label={`Delete ${question.title}`} title="Delete" className="text-zinc-400 hover:text-zinc-900 dark:hover:text-white">
            <Trash2 className="size-3.5" />
          </button>
        )}
      </div>
      {open && (
        <div className="mt-3 space-y-2 pl-7 text-sm">
          <p className="whitespace-pre-wrap">{question.prompt}</p>
          <ol className="list-decimal space-y-1 pl-4 text-zinc-500 dark:text-zinc-400">
            {question.criteria.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ol>
        </div>
      )}
      <Problem error={remove.error} />
    </div>
  );
}

function AddQuestion({ onAdded }: { onAdded: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [criteria, setCriteria] = useState("");
  const queryClient = useQueryClient();
  const add = useMutation({
    mutationFn: () => api.benchmarks.addQuestion({ prompt, criteria: criteria.split("\n") }),
    onSuccess: async ({ question }) => {
      await queryClient.invalidateQueries({ queryKey: ["benchmarks", "questions"] });
      onAdded(question.id);
      setPrompt("");
      setCriteria("");
      setOpen(false);
    },
  });
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className={BUTTON.secondary}>
        <Plus className="size-4" /> Write your own question
      </button>
    );
  }
  return (
    <div className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-white/10">
      <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={4} aria-label="Question" placeholder="What should every setup answer?" className={FIELD} />
      <textarea
        value={criteria}
        onChange={(e) => setCriteria(e.target.value)}
        rows={4}
        aria-label="Checks, one per line"
        placeholder={"What a good answer does, one per line. For example:\nNames three real options.\nLinks a price for each."}
        className={FIELD}
      />
      <p className="text-xs text-zinc-500 dark:text-zinc-400">An answer's score is the share of these it meets. Leave it empty to use five general checks.</p>
      <Problem error={add.error} />
      <div className="flex gap-2">
        <button type="button" disabled={!prompt.trim() || add.isPending} onClick={() => add.mutate()} className={BUTTON.dark}>
          Save question
        </button>
        <button type="button" onClick={() => setOpen(false)} className={BUTTON.quiet}>
          Cancel
        </button>
      </div>
    </div>
  );
}

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];

function SetupForm({
  index,
  setup,
  options,
  models,
  onChange,
  onFramework,
  onRemove,
}: {
  index: number;
  setup: Draft;
  options: BenchmarkOptions;
  models: { id: string; inputPerMillion: number | null; outputPerMillion: number | null }[];
  onChange: (next: Partial<Draft>) => void;
  onFramework: (framework: string) => void;
  onRemove?: () => void;
}) {
  const architecture = options.architectures.find((a) => a.framework === setup.framework)!;
  const keys = options.providerKeys.filter((k) => architecture.providers.includes(k.provider));
  const provider = keys.find((k) => k.id === setup.providerKeyId)?.provider;
  const has = (change: string) => architecture.changes.includes(change);
  const price = provider === "OpenRouter" ? models.find((m) => m.id === setup.model.trim()) : undefined;
  const name = `Setup ${index + 1}`;
  return (
    <div className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-white/10">
      <div className="flex items-center justify-between">
        <span className={LABEL}>
          {name}
          {index === 0 && " · compared against"}
        </span>
        {onRemove && (
          <button type="button" onClick={onRemove} aria-label={`Remove ${name}`} title="Remove" className="text-zinc-400 hover:text-zinc-900 dark:hover:text-white">
            <X className="size-4" />
          </button>
        )}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs text-zinc-500">
          Architecture
          <select value={setup.framework} onChange={(e) => onFramework(e.target.value)} className={FIELD}>
            {options.architectures.map((a) => (
              <option key={a.framework} value={a.framework}>
                {a.label}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-xs text-zinc-500">
          Provider key
          <select value={setup.providerKeyId} onChange={(e) => onChange({ providerKeyId: e.target.value })} className={FIELD}>
            {keys.length === 0 && <option value="">No key this architecture can use</option>}
            {keys.map((k) => (
              <option key={k.id} value={k.id}>
                {k.provider} · {k.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="block space-y-1 text-xs text-zinc-500">
        Model
        <input
          list={provider === "OpenRouter" ? "benchmark-models" : undefined}
          value={setup.model}
          onChange={(e) => onChange({ model: e.target.value })}
          placeholder={provider === "OpenRouter" ? "author/model, e.g. openai/gpt-6-luna" : "The provider's model id, e.g. gpt-6-luna"}
          className={cx(FIELD, "font-mono")}
        />
        {price?.inputPerMillion != null && price.outputPerMillion != null && (
          <span>
            ${price.inputPerMillion.toFixed(2)} / ${price.outputPerMillion.toFixed(2)} per million tokens in / out
          </span>
        )}
      </label>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
        {has("web") ? (
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={setup.web !== false} onChange={(e) => onChange({ web: e.target.checked ? undefined : false })} className="accent-brand-600" /> Web search
          </label>
        ) : (
          <span className="text-xs text-zinc-500">Has its own web tools</span>
        )}
        {has("thinking") && (
          <label className="flex items-center gap-2" title="Claude Opus 4.6 to 4.8 and Sonnet 4.6. Other models decide for themselves.">
            <input type="checkbox" checked={!!setup.thinking} onChange={(e) => onChange({ thinking: e.target.checked || undefined })} className="accent-brand-600" /> Claude thinking
          </label>
        )}
        {has("reasoningEffort") && (
          <label className="flex items-center gap-2">
            Effort
            <select value={setup.reasoningEffort ?? "medium"} onChange={(e) => onChange({ reasoningEffort: e.target.value === "medium" ? undefined : e.target.value })} className="rounded-lg border border-zinc-200 bg-white px-2 py-1 text-sm dark:border-white/10 dark:bg-zinc-950">
              {EFFORTS.map((effort) => (
                <option key={effort}>{effort}</option>
              ))}
            </select>
          </label>
        )}
        <button type="button" onClick={() => onChange({ open: !setup.open })} aria-expanded={setup.open} className={MORE_LINK}>
          {setup.open ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />} {setup.instructions ? "Own instructions" : "Change the instructions"}
        </button>
      </div>
      {setup.open && (
        <label className="block space-y-1 text-xs text-zinc-500">
          Instructions, instead of the ones every setup shares
          <textarea value={setup.instructions ?? ""} onChange={(e) => onChange({ instructions: e.target.value || undefined })} rows={5} placeholder={options.instructions} className={FIELD} />
        </label>
      )}
    </div>
  );
}

// ── One benchmark ─────────────────────────────────────────────────────────

export function BenchmarkPage() {
  return (
    <Gate>
      <Detail />
    </Gate>
  );
}

function Detail() {
  const { id = "" } = useParams();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const detail = useQuery({
    queryKey: ["benchmarks", "detail", id],
    queryFn: () => api.benchmarks.get(id),
    refetchInterval: (query) => (query.state.data && (query.state.data.benchmark.status === "running" || query.state.data.progress.running > 0) ? 4000 : false),
  });
  const [open, setOpen] = useState<{ itemId: string; setupId: string } | null>(null);
  const [budget, setBudget] = useState("");
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["benchmarks"] });
  const stop = useMutation({ mutationFn: () => api.benchmarks.stop(id), onSettled: refresh });
  const carryOn = useMutation({ mutationFn: () => api.benchmarks.continue(id, budget ? Number(budget) : undefined), onSettled: refresh });
  const retry = useMutation({ mutationFn: () => api.benchmarks.retry(id), onSettled: refresh });
  const remove = useMutation({
    mutationFn: () => api.benchmarks.remove(id),
    onSuccess: async () => {
      await refresh();
      navigate("/benchmarks");
    },
  });
  if (detail.isPending) return null;
  if (!detail.data) return <Problem error={detail.error} />;
  const { benchmark, setups, items, ranking, trials, progress } = detail.data;
  const setupOf = new Map(setups.map((s) => [s.id, s]));
  const running = benchmark.status === "running";
  const retryable = progress.failed + progress.judgeFailed;
  return (
    <div className="space-y-8">
      <PageHeader
        back={<BackLink to="/benchmarks">Benchmarks</BackLink>}
        title={benchmark.name}
        sub={`${progress.finished} of ${plural(progress.total, "answer")} · ${cost(benchmark.spentUsd)} of ${cost(benchmark.budgetUsd)} spent, judging included`}
      >
        {running ? (
          <button type="button" className={BUTTON.secondary} disabled={stop.isPending} onClick={() => stop.mutate()}>
            Stop
          </button>
        ) : (
          <>
            {retryable > 0 && (
              <button type="button" className={BUTTON.secondary} disabled={retry.isPending} onClick={() => retry.mutate()}>
                Retry {plural(retryable, "failed answer")}
              </button>
            )}
            <button type="button" className={BUTTON.quiet} disabled={remove.isPending} onClick={() => window.confirm("Delete this benchmark and its answers? This can't be undone.") && remove.mutate()}>
              Delete
            </button>
          </>
        )}
      </PageHeader>
      <Problem error={stop.error ?? carryOn.error ?? retry.error ?? remove.error} />

      {running && (
        <div className="h-1.5 overflow-hidden rounded-full bg-zinc-200 dark:bg-white/10" role="progressbar" aria-label="Answers finished" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.finished}>
          <div className="h-full bg-brand-300 transition-[width]" style={{ width: `${(progress.finished / Math.max(1, progress.total)) * 100}%` }} />
        </div>
      )}
      {benchmark.status === "stopped" && (
        <Card className={cx(NOTICE, "flex flex-wrap items-center gap-3")}>
          <span className="min-w-0 flex-1">
            {benchmark.stopReason === "budget" ? "Stopped at its spending limit." : benchmark.stopReason === "owner" ? "You stopped it." : benchmark.stopReason}
          </span>
          {benchmark.stopReason === "budget" && (
            <input type="number" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="New limit, $" aria-label="New spending limit in US dollars" className={cx(FIELD, "w-36")} />
          )}
          <button type="button" className={BUTTON.dark} disabled={carryOn.isPending || (benchmark.stopReason === "budget" && !(Number(budget) > benchmark.budgetUsd))} onClick={() => carryOn.mutate()}>
            Continue
          </button>
        </Card>
      )}

      <Verdict data={detail.data} />

      <Card className="overflow-x-auto">
        <table className="w-full min-w-[46rem] text-sm">
          <thead>
            <tr className={cx(LABEL, "border-b border-zinc-100 text-left dark:border-white/[0.06]")}>
              <th className="px-5 py-3 font-medium">Setup</th>
              <th className="px-3 py-3 font-medium" title="Average share of checks met. A run that failed counts as none.">Checks met</th>
              <th className="px-3 py-3 font-medium" title="Everything spent on this setup, failed runs included, for each answer it gave.">Cost per answer</th>
              <th className="px-3 py-3 font-medium">Time</th>
              <th className="px-3 py-3 font-medium">Model calls</th>
              <th className="px-3 py-3 font-medium">Tools used</th>
              <th className="px-3 py-3 font-medium">Thinking</th>
              <th className="px-5 py-3 font-medium">Failed</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100 tabular-nums dark:divide-white/[0.06]">
            {ranking.map((row, index) => {
              const setup = setupOf.get(row.setupId)!;
              return (
                <tr key={row.setupId}>
                  <td className="px-5 py-3.5">
                    <div className="font-medium">{setup.label}</div>
                    <SetupChips setup={setup} first={setup.id === setups[0]?.id} />
                  </td>
                  <td className="px-3 py-3.5">
                    <span className="font-semibold">{percent(row.score)}</span>
                    {row.score !== null && <span className="block text-xs text-zinc-500">{index === 0 ? "highest" : row.tiedWithBest ? "not clearly lower" : `${points(row.versusBest!.difference)} lower`}</span>}
                  </td>
                  <td className="px-3 py-3.5">{cost(row.avgCostUsd)}</td>
                  <td className="px-3 py-3.5">{duration(row.avgLatencyMs)}</td>
                  <td className="px-3 py-3.5">{row.avgModelCalls === null ? "—" : row.avgModelCalls.toFixed(1)}</td>
                  <td className="px-3 py-3.5">{row.avgToolCalls === null ? "—" : row.avgToolCalls.toFixed(1)}</td>
                  <td className="px-3 py-3.5">{row.avgReasoningTokens === null ? "—" : tokens(row.avgReasoningTokens)}</td>
                  <td className="px-5 py-3.5">{row.failed || "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>

      <Section title="By question">
        <div className="space-y-3">
          {items.map((item) => (
            <Card key={item.id} className="p-5">
              <div className="text-sm font-medium">{item.title}</div>
              <div className="mt-3 flex flex-wrap gap-2">
                {setups.map((setup) => {
                  const mine = trials.filter((t) => t.itemId === item.id && t.setupId === setup.id);
                  const score = ranking.find((r) => r.setupId === setup.id)?.byItem[item.id] ?? null;
                  const active = open?.itemId === item.id && open.setupId === setup.id;
                  return (
                    <button
                      key={setup.id}
                      type="button"
                      aria-expanded={active}
                      onClick={() => setOpen(active ? null : { itemId: item.id, setupId: setup.id })}
                      className={cx("rounded-xl border px-3.5 py-2 text-left text-sm", active ? "border-zinc-900 dark:border-white" : "border-zinc-200 hover:border-zinc-300 dark:border-white/10 dark:hover:border-white/20")}
                    >
                      <span className="block text-xs text-zinc-500">{setup.label}</span>
                      <span className="font-semibold tabular-nums">{percent(score)}</span>
                      <span className="ml-2 text-xs text-zinc-500">
                        {mine.filter((t) => t.status === "done" || t.status === "error").length} of {mine.length}
                        {mine.some((t) => t.status === "running") && " · running"}
                      </span>
                    </button>
                  );
                })}
              </div>
              {open?.itemId === item.id && <Answers data={detail.data} itemId={item.id} setupId={open.setupId} />}
            </Card>
          ))}
        </div>
      </Section>
    </div>
  );
}

const CHANGE_LABEL: Record<string, string> = { architecture: "architecture", provider: "provider", model: "model", web: "web search", reasoningEffort: "effort", thinking: "thinking", instructions: "instructions" };

function SetupChips({ setup, first }: { setup: Benchmark["setups"][number]; first: boolean }) {
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1">
      <Chip>{setup.setup.model}</Chip>
      {!setup.setup.web && <Chip>no web</Chip>}
      {setup.setup.reasoningEffort && <Chip>{setup.setup.reasoningEffort} effort</Chip>}
      {setup.setup.thinking && <Chip>thinking</Chip>}
      {setup.instructions && <Chip title={setup.instructions}>own instructions</Chip>}
      {!first && setup.changes.length > 1 && (
        <span className="text-xs text-amber-700 dark:text-amber-400" title="More than one thing differs, so this can't say which one made the difference.">
          {setup.changes.map((c) => CHANGE_LABEL[c] ?? c).join(" and ")} changed
        </span>
      )}
    </div>
  );
}

/** The result in one line, only as strong as the answers support. */
function Verdict({ data }: { data: Benchmark }) {
  const { ranking, setups, benchmark, progress } = data;
  const label = (id: string) => setups.find((s) => s.id === id)?.label ?? "";
  const scored = ranking.filter((r) => r.score !== null);
  if (scored.length < 2) return <p className="text-sm text-zinc-500">No answers have been checked on two setups yet.</p>;
  const best = scored[0]!;
  const unclear = scored.slice(1).filter((r) => r.tiedWithBest);
  const beaten = scored.slice(1).filter((r) => !r.tiedWithBest);
  const names = (rows: typeof scored) => rows.map((r) => label(r.setupId)).join(" and ");
  // Scores that are far apart but vary a lot are not "the same", only not settled.
  const close = unclear.filter((r) => best.score! - r.score! <= 0.1);
  const unsettled = unclear.filter((r) => best.score! - r.score! > 0.1);
  const cheapest = [best, ...close].filter((r) => r.avgCostUsd !== null).sort((a, b) => a.avgCostUsd! - b.avgCostUsd!)[0];
  return (
    <div className="space-y-1">
      <p className="font-display text-xl font-bold tracking-tight">
        {unclear.length === 0
          ? `${label(best.setupId)} did best, meeting ${percent(best.score)} of the checks.`
          : beaten.length === 0 && unsettled.length === 0
            ? "No setup is clearly better than the others."
            : `${label(best.setupId)} scored highest, with ${percent(best.score)} of the checks met.`}
      </p>
      {unclear.length > 0 && beaten.length > 0 && <p className="text-sm text-zinc-500 dark:text-zinc-400">It clearly beat {names(beaten)}.</p>}
      {close.length > 0 && cheapest && (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          {names(close)} scored about the same. Of these, {label(cheapest.setupId)} cost least, at {cost(cheapest.avgCostUsd)} per answer.
        </p>
      )}
      {unsettled.length > 0 && (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          {names(unsettled)} scored lower, but the answers vary too much to be sure. More questions or repeats would settle it.
        </p>
      )}
      {benchmark.status !== "done" && <p className="text-sm text-zinc-500 dark:text-zinc-400">Based on {progress.finished} of {progress.total} answers so far.</p>}
      {progress.unscored > 0 && benchmark.status !== "running" && <p className="text-sm text-amber-700 dark:text-amber-400">{plural(progress.unscored, "answer")} could not be checked and {progress.unscored === 1 ? "is" : "are"} left out.</p>}
    </div>
  );
}

function Answers({ data, itemId, setupId }: { data: Benchmark; itemId: string; setupId: string }) {
  const mine = data.trials.filter((t) => t.itemId === itemId && t.setupId === setupId);
  const [repeat, setRepeat] = useState(1);
  useEffect(() => setRepeat(1), [itemId, setupId]);
  const trial = mine.find((t) => t.repeat === repeat) ?? mine[0];
  return (
    <div className="mt-4 space-y-4 border-t border-zinc-100 pt-4 dark:border-white/[0.06]">
      {mine.length > 1 && <Segmented label="Which answer" value={trial?.repeat ?? 1} onChange={setRepeat} options={mine.map((t) => ({ value: t.repeat, label: `Answer ${t.repeat}` }))} />}
      {trial && <Answer key={`${trial.id}:${trial.status}:${trial.score}`} benchmarkId={data.benchmark.id} trial={trial} criteria={data.items.find((i) => i.id === itemId)!.criteria} />}
    </div>
  );
}

function Answer({ benchmarkId, trial, criteria }: { benchmarkId: string; trial: Benchmark["trials"][number]; criteria: string[] }) {
  const finished = trial.status === "done" || trial.status === "error";
  const full = useQuery({ queryKey: ["benchmarks", "trial", trial.id, trial.attempt, trial.score], queryFn: () => api.benchmarks.trial(benchmarkId, trial.id), enabled: finished });
  if (!finished) return <p className="text-sm text-zinc-500">{trial.status === "running" ? "Running now." : "Not started yet."}</p>;
  const { data } = full;
  return (
    <div className="space-y-4">
      <p className="text-xs text-zinc-500 tabular-nums dark:text-zinc-400">
        {cost(trial.costUsd)} · {duration(trial.latencyMs)}
        {trial.modelCalls !== null && ` · ${plural(trial.modelCalls, "model call")}`}
        {trial.toolCalls !== null && ` · ${plural(trial.toolCalls, "tool call")}`}
        {data?.trial.lucidRunId && (
          <>
            {" · "}
            <Link to={`/runs/${data.trial.lucidRunId}`} className="font-medium underline underline-offset-2">
              See every step
            </Link>
          </>
        )}
      </p>
      {trial.error && <p className="text-sm text-rose-600 dark:text-rose-400">This run failed: {trial.error}</p>}
      {trial.judgeError && trial.score === null && <p className="text-sm text-amber-700 dark:text-amber-400">This answer could not be checked: {trial.judgeError}</p>}
      {data?.trial.checks && (
        <ul className="space-y-2">
          {criteria.map((criterion, index) => {
            const check = data.trial.checks![index];
            return (
              <li key={criterion} className="flex gap-2.5 text-sm">
                {check?.met ? <Check className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-label="Met" /> : <X className="mt-0.5 size-4 shrink-0 text-rose-600 dark:text-rose-400" aria-label="Not met" />}
                <span className="min-w-0">
                  {criterion}
                  {check?.reason && <span className="block text-zinc-500 dark:text-zinc-400">{check.reason}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <Problem error={full.error} />
      {data?.trial.output && (
        <div className="max-h-[32rem] overflow-auto rounded-xl bg-zinc-50 p-4 dark:bg-zinc-950">
          <Prose text={data.trial.output} />
        </div>
      )}
    </div>
  );
}
