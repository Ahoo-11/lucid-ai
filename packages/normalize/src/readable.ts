// Reading what apps and agents exchange the way a person would: what someone
// asked, apart from what their app put around it; an answer sent as JSON; a
// tool's result without its wrapping. Pure and free of imports, because the
// dashboard uses it too. When unsure, each gives back what it was given: text
// is only ever rearranged, never dropped.

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A JSON object or array, or undefined for anything else. A whole-text code fence around it is ignored. */
export function jsonOf(text: string): Json | unknown[] | undefined {
  const body = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(text.trim())?.[1] ?? text.trim();
  if (!/^[{[]/.test(body)) return undefined;
  const value = parseJson(body);
  return isObject(value) || Array.isArray(value) ? value : undefined;
}

// ── What was asked ────────────────────────────────────────────────────────

export type Request = {
  /** What the person, or the task, said. */
  message: string;
  /** What the app put around it: instructions before it, notes, or data after it. */
  context: string | null;
};

/** Labels apps put in front of what someone said, on the last part of a prompt. */
const SPEAKER = /^(?:the )?(?:owner|user|human|customer|client|user message|user request|user input|user query|message from (?:the )?(?:owner|user)):[ \t]*/i;
/** Labels that mean the text is a chat whose last word may be the agent's. */
const AGENT = /^(?:assistant|agent|ai|bot|model):/im;

/** The end of a bracketed group that starts at `start`, or -1 when it never closes. */
function closing(text: string, start: number) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "[") depth++;
    else if (text[i] === "]" && --depth === 0) return i + 1;
  }
  return -1;
}

/** "[note]\n[another]\n\nwhat to do": the notes, and where the rest starts. */
function afterNotes(text: string) {
  let at = 0;
  while (text[at] === "[") {
    const end = closing(text, at);
    if (end < 0 || text[end] !== "\n") return null;
    at = end;
    while (text[at] === "\n" || text[at] === " ") at++;
    // A blank line ends the notes.
    if (/\n[ \t]*\n/.test(text.slice(end, at))) return at;
  }
  return null;
}

/** The field of a JSON request that says what is wanted. */
const ASK_KEYS = ["message", "query", "userQuery", "user_query", "question", "prompt", "request", "task", "instruction"];

export function readRequest(text: string): Request {
  const whole: Request = { message: text, context: null };
  const trimmed = text.trim();
  if (!trimmed) return whole;

  // {"query":"…","limit":5}
  const json = jsonOf(trimmed);
  if (isObject(json)) {
    const key = ASK_KEYS.find((name) => typeof json[name] === "string" && (json[name] as string).trim());
    return key ? { message: (json[key] as string).trim(), context: trimmed } : whole;
  }

  // Instructions, a blank line, then "Owner: what they said".
  const parts = [...trimmed.matchAll(/\n[ \t\r]*\n[ \t\r]*(?=\S)/g)].map((match) => match.index + match[0].length);
  for (const start of parts.reverse()) {
    const part = trimmed.slice(start);
    const label = SPEAKER.exec(part);
    if (!label) continue;
    const message = part.slice(label[0].length).trim();
    if (!message || AGENT.test(message)) break;
    return { message, context: trimmed.slice(0, start).trim() };
  }

  // [What started this] [What was answered before], then the task itself.
  const notes = afterNotes(trimmed);
  if (notes !== null && trimmed.slice(notes).trim()) return { message: trimmed.slice(notes).trim(), context: trimmed.slice(0, notes).trim() };

  // An instruction, then the data it is about.
  const data = /\n[ \t]*(?=[{[])/.exec(trimmed);
  if (data) {
    const rest = trimmed.slice(data.index).trim();
    if (jsonOf(rest)) return { message: trimmed.slice(0, data.index).trim(), context: rest };
  }
  return whole;
}

/** A request's title: the first line of what was asked. Null when the whole text is the ask, so any name it has is as good. */
export function requestTitle(text: string | null | undefined, max = 120): string | null {
  if (!text) return null;
  const { message, context } = readRequest(text);
  if (context === null) return null;
  const line = message.split("\n").find((part) => part.trim())?.trim();
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The name to show for a run: what was asked, unless whoever sent the run named it themselves. */
export function runTitle(name: string | null | undefined, input: string | null | undefined): string | null {
  const start = name?.replace(/(?:…|\.\.\.)$/, "").trim();
  const ownName = !!start && !(input ?? "").trim().startsWith(start);
  return (ownName ? null : requestTitle(input)) ?? name ?? null;
}

// ── What was answered ─────────────────────────────────────────────────────

/** The field of a JSON answer that is the answer itself, most telling first. */
const ANSWER_KEYS = ["summary", "answer", "reply", "message", "response", "text", "headline"];

export type Answer = {
  /** The answer in words, or null when the JSON has no such part. */
  text: string | null;
  /** Everything else in it. */
  rest: Json | unknown[];
};

/** An answer that is JSON, taken apart. Null for one that is ordinary text. */
export function readAnswer(text: string): Answer | null {
  const json = jsonOf(text);
  if (json === undefined) return null;
  if (Array.isArray(json)) return { text: null, rest: json };
  const key = ANSWER_KEYS.find((name) => typeof json[name] === "string" && (json[name] as string).trim());
  if (!key) return { text: null, rest: json };
  const { [key]: answer, ...rest } = json;
  return { text: (answer as string).trim(), rest };
}

/** "needsApproval" and "needs_approval" read as "Needs approval". */
export function keyLabel(key: string) {
  const words = key
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .trim()
    .split(/\s+/)
    .map((word, i) => (/^[A-Z0-9]{2,}$/.test(word) ? word : i ? word.toLowerCase() : word.charAt(0).toUpperCase() + word.slice(1)));
  return words.join(" ") || key;
}

/** Nothing to show: not said, or said to be none. */
export const isEmpty = (value: unknown): boolean =>
  value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0) || (isObject(value) && Object.keys(value).length === 0);

// ── What a tool gave back ─────────────────────────────────────────────────

export type ToolResult = {
  text: string;
  /** It starts as JSON but doesn't end as JSON: whoever recorded it kept only the beginning. */
  cut: boolean;
  /** It is an error, whatever the step's own status says. */
  failed: boolean;
};

/** The text of MCP content parts, also when the end of the list is missing. */
function contentParts(text: string): string | null {
  if (!/^\s*\[\s*\{\s*"type"\s*:\s*"(?:input_|output_)?text"/.test(text)) return null;
  // Parts that aren't text would be lost, so such a result is shown as it is.
  if (/[{,]\s*"type"\s*:\s*"(?!(?:input_|output_)?text")/.test(text)) return null;
  const found: string[] = [];
  for (const match of text.matchAll(/"text"\s*:\s*"((?:[^"\\]|\\.)*)/g)) {
    // A cut can fall inside an escape.
    const body = match[1]!.replace(/\\u[0-9a-fA-F]{0,3}$/, "");
    const decoded = parseJson(`"${body}"`);
    if (typeof decoded === "string") found.push(decoded);
  }
  return found.length ? found.join("\n") : null;
}

/** Codex puts how long it took, and how it ended, in front of every result. In a step's preview its line breaks are spaces. */
const TIMED = /^(?:Chunk ID: \S+\s+)?Wall time: [\d.]+ seconds\s+(?:Process exited with code (-?\d+)\s+)?(?:Original token count: \d+\s+)?Output:\s*/;

export function readToolResult(raw: string): ToolResult {
  const parts = contentParts(raw);
  let text = (parts ?? raw).trim();
  const timed = TIMED.exec(text);
  const exit = timed?.[1];
  if (timed) text = text.slice(timed[0].length).trim();
  const json = jsonOf(text);
  const cut = json === undefined && /^(?:\{\s*"|\[\s*(?:\{\s*"|\["|"))/.test(text);
  const failed = /^MCP error -?\d+/.test(text) || (exit !== undefined && exit !== "0") || (isObject(json) && json.isError === true);
  return { text: json === undefined ? text : JSON.stringify(json, null, 2), cut, failed };
}
