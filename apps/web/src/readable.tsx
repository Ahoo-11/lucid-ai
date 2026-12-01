// Text as people read it: a long prompt as what was asked with the app's part
// folded, a JSON answer as words, a tool's result without its wrapping. The
// reading itself is in @lucid/normalize/readable; this only draws it.

import { isEmpty, jsonOf, keyLabel, readAnswer, readRequest, readToolResult } from "@lucid/normalize/readable";
import { Check, ChevronDown, ChevronRight, ChevronUp, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { CopyButton, LABEL, Prose, cx } from "./ui";

const TOGGLE = "inline-flex items-center gap-1 text-xs font-medium text-zinc-600 hover:text-zinc-900 dark:text-zinc-300 dark:hover:text-white";

/** Cut to a few lines with "Show all" when long. `end` sits right after the last line of text, or beside "Show all" while it is cut. */
export function Fold({ long, end, children }: { long: boolean; end?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const clipped = long && !open;
  return (
    <div>
      <div
        className={cx(
          clipped && "max-h-40 overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]",
          !!end && !clipped && "[&>.prose-lucid]:inline [&>.prose-lucid>:last-child]:inline",
        )}
      >
        {children}
        {end && !clipped && <span className="ml-1">{end}</span>}
      </div>
      {long && (
        <div className="mt-1.5 flex items-center gap-2">
          <button type="button" onClick={() => setOpen(!open)} className={TOGGLE}>
            {open ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            {open ? "Show less" : "Show all"}
          </button>
          {clipped && end}
        </div>
      )}
    </div>
  );
}

const isLong = (text: string, lines: number) => text.split("\n").length > lines || text.length > lines * 120;

export function Expandable({ text, lines = 6, end }: { text: string; lines?: number; end?: ReactNode }) {
  return (
    <Fold long={isLong(text, lines)} end={end}>
      <Prose text={text} />
    </Fold>
  );
}

// ── The request ───────────────────────────────────────────────────────────

/** What was asked, with what the app put around it one click away. */
export function RequestText({ text, end }: { text: string; end?: ReactNode }) {
  const { message, context } = readRequest(text);
  const [open, setOpen] = useState(false);
  return (
    <div className="[&_.prose-lucid_p]:whitespace-pre-line">
      {context !== null && (
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="mb-1.5 inline-flex items-center gap-1 text-left text-xs text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white">
          {open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
          {open ? "Hide" : "Show"} what the app sent with this ({context.length.toLocaleString("en-US")} characters)
        </button>
      )}
      {context !== null && open && <Context text={context} />}
      {context === null && jsonOf(message) ? (
        <Fold long={message.length > 900} end={end}>
          <Fields value={jsonOf(message)!} />
        </Fold>
      ) : (
        <Expandable text={message} end={end} />
      )}
    </div>
  );
}

function Context({ text }: { text: string }) {
  const json = jsonOf(text);
  return (
    <div className="mb-3 max-h-96 overflow-auto rounded-xl bg-white/70 p-3 text-[13px] leading-relaxed ring-1 ring-zinc-200 ring-inset dark:bg-zinc-950/60 dark:ring-white/10">
      {json ? (
        <Fields value={json} />
      ) : (
        <div className="space-y-2">
          {text.split("\n").map((line, i) => line.trim() && <ContextLine key={i} line={line} />)}
        </div>
      )}
    </div>
  );
}

/** A short "Label:" at the start of a line reads as a heading. */
function ContextLine({ line }: { line: string }) {
  const label = /^\s*([A-Z][A-Za-z ]{1,28}):(?=\s)/.exec(line);
  return (
    <p className="break-words text-zinc-600 dark:text-zinc-300">
      {label ? (
        <>
          <span className="font-semibold text-zinc-900 dark:text-zinc-100">{label[1]}:</span>
          {line.slice(label[0].length)}
        </>
      ) : (
        line
      )}
    </p>
  );
}

// ── The answer ────────────────────────────────────────────────────────────

/** An answer in words. One that is JSON shows its words first, then the rest of it, and the JSON on request. */
export function AnswerText({ text, lines = 10 }: { text: string; lines?: number }) {
  const [raw, setRaw] = useState(false);
  const answer = readAnswer(text);
  if (!answer) return <Expandable text={text} lines={lines} />;
  const hasRest = Array.isArray(answer.rest) ? answer.rest.length > 0 : Object.values(answer.rest).some((value) => !isEmpty(value));
  return (
    <div>
      {raw ? (
        <Code text={JSON.stringify(jsonOf(text), null, 2)} />
      ) : (
        <>
          {answer.text && <Expandable text={answer.text} lines={lines} />}
          {hasRest && (
            <div className="mt-3">
              <Fold long={JSON.stringify(answer.rest).length > 900}>
                <Fields value={answer.rest} />
              </Fold>
            </div>
          )}
          {!answer.text && !hasRest && <p className="my-2 text-sm text-zinc-500">The answer was empty.</p>}
        </>
      )}
      <div className="mt-1.5 flex items-center gap-2">
        <button type="button" onClick={() => setRaw(!raw)} className="text-xs text-zinc-400 hover:text-zinc-900 dark:hover:text-white">
          {raw ? "Show as text" : "Show as JSON"}
        </button>
        {raw && <CopyButton text={text} />}
      </div>
    </div>
  );
}

/** Deeper than this, or longer, and a value is shown as the JSON it is. */
const MAX_DEPTH = 3;
const MAX_ITEMS = 50;
/** The field that names an item of a list, and the ones that say how it went. */
const NAME_KEYS = ["title", "name", "action", "label", "problem", "headline", "question"];
const VERDICT_KEYS = ["ok", "success", "met", "passed"];

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function Scalar({ value }: { value: unknown }) {
  if (typeof value === "boolean") return <span>{value ? "Yes" : "No"}</span>;
  const text = String(value);
  return /^https?:\/\/\S+$/.test(text) ? (
    <a href={text} target="_blank" rel="noreferrer" className="break-all text-brand-700 underline dark:text-brand-300">
      {text}
    </a>
  ) : (
    <span className="break-words whitespace-pre-line">{text}</span>
  );
}

function Value({ value, depth }: { value: unknown; depth: number }) {
  if (value === null || typeof value !== "object") return <Scalar value={value} />;
  if (depth >= MAX_DEPTH) return <Code text={JSON.stringify(value, null, 2)} />;
  if (Array.isArray(value)) return <List items={value} depth={depth} />;
  return <Fields value={value as Record<string, unknown>} depth={depth} />;
}

/** A JSON value's fields by name. The empty ones are left out. */
function Fields({ value, depth = 0 }: { value: Record<string, unknown> | unknown[]; depth?: number }) {
  if (Array.isArray(value)) return <List items={value} depth={depth} />;
  const shown = Object.entries(value).filter(([, item]) => !isEmpty(item));
  return (
    <dl className={cx("space-y-2.5 text-sm", depth > 0 && "space-y-1.5")}>
      {shown.map(([key, item]) => {
        const inline = item === null || typeof item !== "object";
        return (
          <div key={key} className={cx(inline && depth > 0 && "sm:flex sm:gap-2")}>
            <dt className={depth > 0 ? "shrink-0 text-zinc-500 dark:text-zinc-400" : cx(LABEL, "mb-1")}>{keyLabel(key)}</dt>
            <dd className="min-w-0">
              <Value value={item} depth={depth + 1} />
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function List({ items, depth }: { items: unknown[]; depth: number }) {
  return (
    <>
      <ul className="space-y-2 text-sm">
        {items.slice(0, MAX_ITEMS).map((item, i) => (
          <li key={i} className="border-l-2 border-zinc-200 pl-3 dark:border-white/10">
            {isObject(item) ? <Item item={item} depth={depth} /> : <Value value={item} depth={depth + 1} />}
          </li>
        ))}
      </ul>
      {items.length > MAX_ITEMS && <p className="mt-2 text-xs text-zinc-500">And {items.length - MAX_ITEMS} more. Open the JSON to see them.</p>}
    </>
  );
}

function Item({ item, depth }: { item: Record<string, unknown>; depth: number }) {
  const verdict = VERDICT_KEYS.find((key) => typeof item[key] === "boolean");
  const name = NAME_KEYS.find((key) => typeof item[key] === "string" && (item[key] as string).trim());
  const rest = Object.fromEntries(Object.entries(item).filter(([key, value]) => key !== verdict && key !== name && !isEmpty(value)));
  // One more thing to say about a named item doesn't need its field's name.
  const only = Object.values(rest);
  return (
    <div className="space-y-1">
      {(name || verdict) && (
        <div className="flex items-start gap-1.5">
          {verdict &&
            (item[verdict] ? (
              <Check className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-label="Worked" />
            ) : (
              <X className="mt-0.5 size-4 shrink-0 text-rose-600 dark:text-rose-400" aria-label="Didn't work" />
            ))}
          <span className="min-w-0 font-medium break-words">{name ? String(item[name]) : item[verdict!] ? "Worked" : "Didn't work"}</span>
        </div>
      )}
      {name && only.length === 1 && typeof only[0] === "string" ? (
        <div className="text-zinc-600 dark:text-zinc-300">
          <Scalar value={only[0]} />
        </div>
      ) : only.length ? (
        <Value value={rest} depth={depth + 1} />
      ) : null}
    </div>
  );
}

// ── A tool's input and result ─────────────────────────────────────────────

export function Code({ text, className }: { text: string; className?: string }) {
  return (
    <pre className={cx("max-h-72 overflow-auto rounded-lg bg-zinc-50 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words ring-1 ring-zinc-200/70 ring-inset dark:bg-zinc-950 dark:ring-white/10", className)}>
      {text}
    </pre>
  );
}

/** A piece of a prompt, word for word. JSON is laid out, and a tool's result loses its wrapping. */
export function Prompt({ text }: { text: string }) {
  return <Code text={readToolResult(text).text || text} />;
}

export function ResultText({ text, className }: { text: string; className?: string }) {
  const result = readToolResult(text);
  return (
    <div className="space-y-1.5">
      {result.text ? <Code text={result.text} className={className} /> : <p className="text-sm text-zinc-500">It returned nothing.</p>}
      {result.cut && <p className="text-xs text-amber-700 dark:text-amber-400">The end of this result wasn't recorded. The agent may have seen more than this.</p>}
    </div>
  );
}
