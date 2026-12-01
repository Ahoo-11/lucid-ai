import { describe, expect, it } from "vitest";
import { isEmpty, keyLabel, readAnswer, readRequest, readToolResult, requestTitle, runTitle } from "../src/readable";

describe("readRequest", () => {
  const same = (text: string) => expect(readRequest(text)).toEqual({ message: text, context: null });

  it("finds what the owner said after the app's instructions", () => {
    const rules = "You are the council.\nTools attached: gitmanager.\n\nReturn JSON: summary (your reply).";
    expect(readRequest(`${rules}\n\nOwner: @council list my deployed projects`)).toEqual({ message: "@council list my deployed projects", context: rules });
    expect(readRequest(`${rules}\n\nUser: first line\n\nsecond paragraph`).message).toBe("first line\n\nsecond paragraph");
  });

  it("takes the last thing said in a transcript, unless the agent spoke last", () => {
    expect(readRequest("Rules.\n\nUser: hi\n\nAssistant: hello\n\nUser: bye")).toEqual({ message: "bye", context: "Rules.\n\nUser: hi\n\nAssistant: hello" });
    same("Rules.\n\nUser: hi\n\nAssistant: hello");
  });

  it("leaves ordinary messages alone", () => {
    for (const text of [
      "continue",
      "Please fix this.\n\nIt breaks on Windows.",
      "Goal: five clips\nMaterial: the video\n\nDone when: five clips are ready",
      "The user: field is missing",
      "[a link](https://example.com)\n\nsummarise it",
      "[1] first\n[2] second",
      "[unclosed\n\nnote",
      "Use this list:\n[not json]",
      "User: hi",
    ]) same(text);
  });

  it("folds the notes a schedule puts before its task, with their own brackets and blank lines", () => {
    const notes = '[Scheduled task "Greeting" (id a1), run 45.]\n[What you answered then:\nMorning [again]!\n\n—Zeno]';
    expect(readRequest(`${notes}\n\nSend a greeting.`)).toEqual({ message: "Send a greeting.", context: notes });
  });

  it("reads a JSON request by the field that asks, and keeps all of it as context", () => {
    const json = '{"query":"Airport delays","includeSocial":true}';
    expect(readRequest(json)).toEqual({ message: "Airport delays", context: json });
    same('{"limit":5}');
  });

  it("splits an instruction from the data it is about", () => {
    expect(readRequest('Extract the ideas.\n{"notes":"1. Blog"}')).toEqual({ message: "Extract the ideas.", context: '{"notes":"1. Blog"}' });
    same('Extract.\n{"notes":"cut off');
  });

  it("never loses text", () => {
    for (const text of ["A.\n\nOwner: b", "[n]\n\nt", 'do\n{"a":1}']) {
      const { message, context } = readRequest(text);
      expect(text).toContain(message);
      expect(text).toContain(context!);
      expect(message.length + context!.length).toBeGreaterThanOrEqual(text.replace(/\s|Owner:/g, "").length);
    }
  });
});

describe("titles", () => {
  const input = "You are the council.\n\nOwner: list my projects\nplease";
  it("name a run by what was asked", () => {
    expect(requestTitle(input)).toBe("list my projects");
    expect(requestTitle("plain")).toBeNull();
    expect(runTitle("You are the council.", input)).toBe("list my projects");
    expect(runTitle("You are the…", input)).toBe("list my projects");
    expect(runTitle(null, input)).toBe("list my projects");
  });
  it("keep a name the sender chose, and the one a plain message has", () => {
    expect(runTitle("Nightly report", input)).toBe("Nightly report");
    expect(runTitle("plain", "plain")).toBe("plain");
    expect(runTitle(null, null)).toBeNull();
  });
});

describe("readAnswer", () => {
  it("takes the words out of a JSON answer, fenced or not", () => {
    const json = '{"summary":"Found 30.","did":[{"action":"Listed","ok":true}],"blockers":[]}';
    for (const text of [json, `\`\`\`json\n${json}\n\`\`\``]) expect(readAnswer(text)).toEqual({ text: "Found 30.", rest: { did: [{ action: "Listed", ok: true }], blockers: [] } });
  });
  it("shows the rest when no field is the answer", () => {
    expect(readAnswer('{"scores":[1]}')).toEqual({ text: null, rest: { scores: [1] } });
    expect(readAnswer("[1,2]")).toEqual({ text: null, rest: [1, 2] });
  });
  it("leaves words, and JSON that was cut, as they are", () => {
    for (const text of ["Hello", '{"summary":"cut', "[0:00–0:05]\nHook", "42"]) expect(readAnswer(text)).toBeNull();
  });
});

it("keyLabel reads as words", () => {
  expect(["needsApproval", "needs_approval", "did", "apiURL", "ID", "keyHTMLPage"].map(keyLabel)).toEqual(["Needs approval", "Needs approval", "Did", "Api URL", "ID", "Key HTML page"]);
});

it("isEmpty knows what says nothing", () => {
  expect([[], {}, "", null, undefined].every(isEmpty)).toBe(true);
  expect([0, false, "x", [0]].some(isEmpty)).toBe(false);
});

describe("readToolResult", () => {
  it("unwraps Codex's timing and MCP's content parts", () => {
    expect(readToolResult('Wall time: 0.09 seconds\nOutput:\n{"ok":true}')).toEqual({ text: '{\n  "ok": true\n}', cut: false, failed: false });
    expect(readToolResult(JSON.stringify([{ type: "input_text", text: "Wall time: 1.5 seconds\nOutput:" }, { type: "input_text", text: 'say "hi"\nthere' }])).text).toBe('say "hi"\nthere');
  });
  it("says when only the beginning was kept", () => {
    const parts = JSON.stringify([{ type: "input_text", text: "Wall time: 1 seconds\nOutput:" }, { type: "input_text", text: '{"total":212,"names":["a","b"]}' }]);
    const cut = readToolResult(parts.slice(0, -12));
    expect(cut).toMatchObject({ cut: true, failed: false });
    expect(cut.text.startsWith('{"total":212')).toBe(true);
    // Cut inside an escape.
    expect(readToolResult('[{"type":"text","text":"caf\\u00').text).toBe("caf");
    expect(readToolResult('[{"type":"text","text":"a\\').text).toBe("a");
    expect(readToolResult('Wall time: 1 seconds\nOutput:\n{"a":[1,').cut).toBe(true);
  });
  it("sees an error that was recorded as a success", () => {
    expect(readToolResult('[{"type":"input_text","text":"Wall time: 0.1 seconds\\nOutput:"},{"type":"input_text","text":"MCP error -32602: Input validation error"}]').failed).toBe(true);
    expect(readToolResult("Wall time: 0.1 seconds\nProcess exited with code 1\nOutput:\nno such file")).toEqual({ text: "no such file", cut: false, failed: true });
    expect(readToolResult("Wall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n")).toEqual({ text: "", cut: false, failed: false });
    expect(readToolResult('{"isError":true}').failed).toBe(true);
  });
  it("keeps a result whole when part of it isn't text", () => {
    const parts = [{ type: "text", text: "here" }, { type: "image", data: "abc" }];
    expect(readToolResult(JSON.stringify(parts)).text).toBe(JSON.stringify(parts, null, 2));
    // JSON quoted inside a text part is still text.
    expect(readToolResult(JSON.stringify([{ type: "text", text: '{"type":"image"}' }])).text).toBe('{\n  "type": "image"\n}');
  });
  it("leaves ordinary output alone, logs included", () => {
    for (const text of ["done", "[INFO] started", "{not json}", "The docs mention MCP error -32602"]) expect(readToolResult(text)).toEqual({ text, cut: false, failed: false });
  });
});
