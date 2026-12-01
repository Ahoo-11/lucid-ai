import { describe, expect, it } from "vitest";
import { cost } from "../src/format";
import type { Step } from "../src/api";
import { actionFailed, argSummary, buildTree, toRows, toTurns } from "../src/story";

describe("cost", () => {
  it("shows sub-cent costs instead of hiding them", () => {
    expect(cost(0.0025407452)).toBe("$0.0025");
    expect(cost(0.00049)).toBe("$0.00049");
    expect(cost(0.00002)).toBe("<$0.0001");
    expect(cost(7.054)).toBe("$7.05");
    expect(cost(null)).toBe("—");
  });
});

describe("argSummary", () => {
  it("skips uninformative values like path '.'", () => {
    expect(argSummary({ inputPreview: '{"pattern":"*","target":"files","path":"."}' })).toBe("*");
    expect(argSummary({ inputPreview: '{"path":"notes.txt"}' })).toBe("notes.txt");
  });

  it("reads clipped previews that are not valid JSON", () => {
    expect(argSummary({ inputPreview: '{"command":"npm test -- --run","description":"Run the te…' })).toBe("npm test -- --run");
    expect(argSummary({ inputPreview: '{"path":".","pattern":"TODO","limit":5' })).toBe("TODO");
  });

  it("shortens long paths to their last two parts", () => {
    expect(argSummary({ inputPreview: '{"file_path":"D:\\\\repo\\\\src\\\\pages\\\\Run.tsx"}' })).toBe("…/pages/Run.tsx");
  });
});

describe("a run's steps", () => {
  const step = (id: string, kind: string, fields: object = {}) => ({ externalId: id, kind, name: id, status: "ok", outputPreview: null, attrs: null, ...fields }) as unknown as Step;
  const rows = (reasoning?: string) =>
    toRows(toTurns(buildTree([1, 2, 3].flatMap((n) => [step(`c${n}`, "llm", reasoning ? { attrs: { reasoning } } : {}), step(`t${n}`, "tool", { toolName: "read" })])))).map((row) => row.type);

  it("are folded when the same tool repeats, but never when the model thought in between", () => {
    expect(rows()).toEqual(["repeat"]);
    expect(rows("Why read again?")).toEqual(["turn", "turn", "turn"]);
  });

  it("show as failed when a success carries an error back", () => {
    expect(actionFailed({ status: "error", outputPreview: null })).toBe(true);
    expect(actionFailed({ status: "ok", outputPreview: "Wall time: 0.1 seconds Process exited with code 2 Output: no such file" })).toBe(true);
    expect(actionFailed({ status: "ok", outputPreview: '[{"type":"input_text","text":"Wall time: 0.2 seconds\\nOutput:"},{"type":"input_text","text":"MCP error -32602: Input valid…' })).toBe(true);
    expect(actionFailed({ status: "ok", outputPreview: "Wall time: 0.1 seconds Output: 42" })).toBe(false);
    expect(actionFailed({ status: "ok", outputPreview: null })).toBe(false);
  });
});
