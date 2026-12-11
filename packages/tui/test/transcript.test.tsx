import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
const chalk = createRequire(import.meta.resolve("ink"))("chalk").default as { level: 0 | 1 | 2 | 3 };
import { beforeEach, afterEach } from "bun:test";

import { render } from "ink-testing-library";
import type { AgentEvent } from "@moh/core";
import { blockTint, compactionCannotHelpNow, editDiffLines, projectTranscript, assistantSegments, capReasoningText, closedPrefixLength, inertPrefixLength, openBlockStableRows, REASONING_DISPLAY_CAP, TranscriptBlockView } from "../src/transcript";
import { createMarkdownRenderer, renderMarkdownRows } from "../src/markdown";
import { ThemeProvider, THEMES } from "../src/themes";
import { stripAnsi } from "./helpers";
import { DEFAULT_THEME } from "../src/themes";

const base: AgentEvent[] = [
  { type: "session_start", schemaVersion: 1, promptVersion: "abcdef123456" },
  { type: "session_mode", mode: "normal" },
  { type: "user_message", text: "hello" },
  { type: "assistant_delta", text: "prose\n```diff\n-old\n+new\n```" },
  { type: "tool_call", callId: "c1", name: "bash", args: { command: "bun test" } },
  { type: "permission_requested", callId: "c1", tool: "bash" },
  { type: "permission_granted", callId: "c1", tool: "bash", reason: "user" },
  { type: "tool_result", callId: "c1", ok: true, output: "1 pass ✓" },
  { type: "model_call", model: "mock", usage: { inputTokens: 100, outputTokens: 20 } },
  { type: "done", usage: { inputTokens: 100, outputTokens: 20 }, models: ["mock"] },
  { type: "model_switched", from: "mock", to: "next" },
  { type: "memory_updated", entries: 1, topics: ["testing"] },
  { type: "subagent_spawn", callId: "s1", name: "worker", log: "/tmp/log", requester: { kind: "model" }, limits: { mode: "normal", maxIterations: 50 } },
  { type: "subagent_result", callId: "s1", name: "worker", status: "done", usage: { inputTokens: 3, outputTokens: 4 }, log: "/tmp/log" },
  { type: "mcp_server_started", server: "github", tools: ["issue"] },
  { type: "extension_failed", name: "broken", reason: "load", message: "boom" },
  { type: "cancelled" },
];

describe("render-side sanitizer (SEC-08)", () => {
  test("strips terminal controls from argument details and output previews without changing line breaks", () => {
    const raw = "echo safe\u001b[2K\u001b[1A\nnext";
    const blocks = projectTranscript([
      { type: "tool_call", callId: "c", name: "bash", args: { command: raw } },
      { type: "tool_result", callId: "c", ok: true, output: `result\u001b[2K\nnext` },
    ], { mode: "dev" });
    const block = blocks.find((item) => item.type === "bash")!;
    expect(block.detail).toBe("echo safe");
    expect(block.lines).toEqual(["result", "next"]);
    expect(raw).toContain("\u001b[2K"); // the event bytes are never rewritten
    expect(projectTranscript([{ type: "assistant_delta", text: "reply\u001b[2K\nnext" }])[0]?.lines).toEqual(["reply", "next"]);
  });

  test("sanitizes ask_user question and answer previews", () => {
    const blocks = projectTranscript([
      { type: "tool_call", callId: "ask", name: "ask_user", args: { question: "Choose\u009b2K now" } },
      { type: "tool_result", callId: "ask", ok: true, output: "yes\u001b[2K" },
    ]);
    expect(blocks.find((item) => item.type === "ask")?.lines).toEqual(["Choose now", "↳ you: yes"]);
  });

  test("#1789: an image withdrawal is a visible block in both modes, with the provider's refusal sanitized", () => {
    for (const mode of ["dev", "vibe"] as const) {
      const blocks = projectTranscript([{ type: "images_dropped", count: 2, message: "[truncated_image] incomplete\u001b[2K" }], { mode });
      expect(blocks).toEqual([expect.objectContaining({
        kind: "info",
        type: "images withdrawn",
        lines: [
          "The provider rejected image data: [truncated_image] incomplete",
          "2 images withdrawn from the model's context; the request was retried without them. Files stay on disk — re-read a fixed copy to show it again.",
        ],
      })]);
    }
  });

  test("question-set ask_user: one row per question plus its answer; unchosen options omitted (#413); legacy shape still works", () => {
    const set = projectTranscript([
      {
        type: "tool_call",
        callId: "set",
        name: "ask_user",
        args: { questions: [{ question: "Choose now", header: "Pick", options: [{ label: "a", description: "" }, { label: "b", description: "" }], suggested: "a" }, { question: "Second?", header: "Next", options: [{ label: "c", description: "" }, { label: "d", description: "" }], suggested: "c" }] },
      },
      { type: "tool_result", callId: "set", ok: true, output: "Choose now: a\nSecond?: c" },
    ])[0]!;
    expect(set.lines).toEqual(["Choose now", "↳ you: a", "Second?", "↳ you: c"]);
    expect(set.lineKinds).toEqual(["ask", "answer", "ask", "answer"]);
    // Unchosen options never appear in the compact projection.
    expect(set.lines.join("\n")).not.toContain("suggested");
    // Unanswered (open) set: question rows only, no invented answers.
    const open = projectTranscript([
      {
        type: "tool_call",
        callId: "set2",
        name: "ask_user",
        args: { questions: [{ question: "Q1?", header: "A", options: [{ label: "x", description: "" }, { label: "y", description: "" }] }] },
      },
    ])[0]!;
    expect(open.lines).toEqual(["Q1?"]);
    expect(open.state).toBe("run");
    // Cancelled set: the questions record themselves, no answer rows.
    const cancelled = projectTranscript([
      {
        type: "tool_call",
        callId: "set3",
        name: "ask_user",
        args: { questions: [{ question: "Q1?", header: "A", options: [{ label: "x", description: "" }] }] },
      },
      { type: "tool_result", callId: "set3", ok: true, output: "cancelled" },
    ])[0]!;
    expect(cancelled.lines).toEqual(["Q1?"]);
    // A colon inside the question text cannot misalign the answer parse
    // (#413 review): the prefix match keys on the question, not position.
    const colon = projectTranscript([
      {
        type: "tool_call",
        callId: "set4",
        name: "ask_user",
        args: { questions: [{ question: "Deploy: where?", header: "Deploy", options: [{ label: "prod", description: "" }, { label: "staging", description: "" }] }, { question: "Rollback?", header: "Roll", options: [{ label: "auto", description: "" }] }] },
      },
      { type: "tool_result", callId: "set4", ok: true, output: "Deploy: where?: staging\nRollback?: auto" },
    ])[0]!;
    expect(colon.lines).toEqual(["Deploy: where?", "↳ you: staging", "Rollback?", "↳ you: auto"]);
  });
});

describe("semantic transcript projection (#183)", () => {
  test("#868: a switch-skipped notice renders its line in dev and survives vibe", () => {
    const events: AgentEvent[] = [
      {
        type: "extension_event",
        extension: "jev-guard",
        name: "jev_routing",
        payload: { kind: "switch-skipped", reason: "invalid_model", target: "openrouter/openai/o3-mini-high", staying: "openai-compat/glm-5.3-flash" },
      } as AgentEvent,
    ];
    const dev = projectTranscript(events, { mode: "dev" });
    expect(dev[0]?.type).toBe("jev · routing · switch skipped (invalid_model), staying openai-compat/glm-5.3-flash, tried openrouter/openai/o3-mini-high");
    const vibe = projectTranscript(events, { mode: "vibe" });
    expect(vibe[0]?.type).toBe("jev · routing · switch skipped (invalid_model), staying openai-compat/glm-5.3-flash, tried openrouter/openai/o3-mini-high");
  });

  test("ADR-0076: vibe shows a user-typed (!) bash command's output like dev does", () => {
    const call: AgentEvent = { type: "tool_call", callId: "b1", name: "bash", args: { command: "cat package.json" }, source: "user" } as unknown as AgentEvent;
    const result: AgentEvent = { type: "tool_result", callId: "b1", ok: true, output: '{\n  "name": "root",\n  "private": true\n}' };
    const blocks = projectTranscript([call, result], { mode: "vibe" });
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.lines).toEqual(['{', '  "name": "root",', '  "private": true', '}']);
    // A loop-driven bash call keeps vibe's one-line collapse.
    const loopCall: AgentEvent = { type: "tool_call", callId: "b2", name: "bash", args: { command: "ls" } };
    const loopResult: AgentEvent = { type: "tool_result", callId: "b2", ok: true, output: "a.ts\nb.ts" };
    const loop = projectTranscript([loopCall, loopResult], { mode: "vibe" });
    expect(loop).toHaveLength(1);
    expect(loop[0]!.lines).toEqual(["ran a command · ls"]);
  });

  test("vibe hides metric/chrome blocks and keeps failures; dev keeps the full grammar (#193)", () => {
    const vibe = projectTranscript(base, { mode: "vibe" });
    expect(vibe.some((block) => block.type === "usage" || block.usage)).toBe(false);
    expect(vibe.some((block) => block.type === "done")).toBe(false);
    expect(vibe.some((block) => block.type === "session started" || block.type === "permission mode" || block.type === "model switched" || block.type === "memory updated" || block.type === "MCP started")).toBe(false);
    expect(vibe.some((block) => block.kind === "error" && block.type === "extension failed")).toBe(true);
    expect(vibe.some((block) => block.type === "cancelled")).toBe(true);
    // One `model` line closes the turn; no usage line and no per-call model blocks (#213).
    const dev = projectTranscript(base, { mode: "dev" });
    expect(dev.filter((block) => block.type === "model").map((block) => block.detail)).toEqual(["mock"]);
    expect(dev.some((block) => block.type === "usage" || block.usage)).toBe(false);
  });

  test("vibe renders tool activity as plain language without command or output (#193)", () => {
    const events: AgentEvent[] = [
      { type: "tool_call", callId: "v1", name: "bash", args: { command: "rm -rf secrets" } },
      { type: "tool_result", callId: "v1", ok: true, output: "1 pass" },
      { type: "tool_call", callId: "v2", name: "read", args: { path: "src/a.ts" } },
      { type: "tool_result", callId: "v2", ok: true, output: "one\ntwo" },
      { type: "tool_call", callId: "v3", name: "grep", args: { pattern: "vibe", path: "src" } },
      { type: "tool_call", callId: "v4", name: "ask_user", args: { question: "Proceed?" } },
      { type: "tool_result", callId: "v4", ok: true, output: "yes" },
    ];
    const blocks = projectTranscript(events, { mode: "vibe" });
    const plain = blocks.filter((block) => block.lines.length === 1);
    expect(plain.map((block) => block.lines[0])).toContain("ran a command · rm -rf secrets");
    expect(plain.map((block) => block.lines[0])).toContain("read a file · src/a.ts");
    expect(plain.map((block) => block.lines[0])).toContain("searched the code · vibe");
    expect(blocks.some((block) => block.type === "preview")).toBe(false);
    expect(blocks.some((block) => block.lines.includes("1 pass") || block.lines.includes("  1 │ one"))).toBe(false);
    expect(blocks.find((block) => block.type === "ask")?.lines).toEqual(["Proceed?", "↳ you: yes"]);
    // The in-flight marker survives the plain-language collapse.
    expect(plain.find((block) => block.lines[0] === "searched the code · vibe")?.state).toBe("run");
    // dev keeps the technical detail
    const dev = projectTranscript(events, { mode: "dev" });
    expect(dev.find((block) => block.type === "bash")?.detail).toBe("rm -rf secrets");
    expect(dev.find((block) => block.type === "bash")?.lines).toEqual(["1 pass"]);
    expect(dev.some((block) => block.type === "preview")).toBe(true);
  });

  test("vibe renders the todo box fully expanded like dev (task list is always visible)", () => {
    const events: AgentEvent[] = [
      { type: "tool_call", callId: "t1", name: "todo", args: { todos: [
        { content: "first task", status: "done" },
        { content: "second task", status: "in_progress" },
        { content: "third task", status: "pending" },
      ] } },
      { type: "tool_result", callId: "t1", ok: true, output: "updated" },
    ];
    for (const mode of ["vibe", "dev"] as const) {
      const block = projectTranscript(events, { mode }).find((b) => b.type === "todo" || b.type === "plan");
      expect(block?.lines).toEqual(["[x] first task", "[~] second task", "[ ] third task"]);
    }
  });

  test("vibe bash hint skips leading comment lines in multi-line payloads (#749-adjacent)", () => {
    const events: AgentEvent[] = [
      { type: "tool_call", callId: "c1", name: "bash", args: { command: "# Check:\nbun test pkg/x.test.ts" } },
      { type: "tool_result", callId: "c1", ok: true, output: "ok" },
      { type: "tool_call", callId: "c2", name: "bash", args: { command: "# Maybe\n# Clamp\ngit status" } },
      { type: "tool_result", callId: "c2", ok: true, output: "ok" },
      { type: "tool_call", callId: "c3", name: "bash", args: { command: "# only comments" } },
      { type: "tool_result", callId: "c3", ok: true, output: "ok" },
    ];
    const lines = projectTranscript(events, { mode: "vibe" })
      .filter((block) => block.lines.length === 1)
      .map((block) => block.lines[0]);
    expect(lines).toContain("ran a command · bun test pkg/x.test.ts");
    expect(lines).toContain("ran a command · git status");
    // all-comment payload degrades to the first line rather than crashing/empty
    expect(lines).toContain("ran a command · # only comments");
  });

  test("vibe shows a failed tool as an error with its message (#193)", () => {
    const blocks = projectTranscript([
      { type: "tool_call", callId: "f1", name: "bash", args: { command: "bun test" } },
      { type: "tool_result", callId: "f1", ok: false, output: "error: boom" },
    ], { mode: "vibe" });
    const failed = blocks.find((block) => block.state === "fail")!;
    expect(failed.kind).toBe("error");
    expect(failed.type).toBe("bash");
    expect(failed.detail).toBe("bun test");
    expect(failed.lines).toEqual(["error: boom"]);
  });



  test("auto-accept grants are ambient noise; explicit grants and denials still show (#215)", () => {
    const events: AgentEvent[] = [
      { type: "permission_requested", callId: "p1", tool: "bash" },
      { type: "permission_granted", callId: "p1", tool: "bash", reason: "auto_accept" },
      { type: "permission_requested", callId: "p2", tool: "bash" },
      { type: "permission_granted", callId: "p2", tool: "bash", reason: "yolo" },
      { type: "permission_granted", callId: "p3", tool: "bash", reason: "user" },
      { type: "permission_denied", callId: "p4", tool: "bash", reason: "user" },
    ];
    for (const mode of ["dev", "vibe"] as const) {
      const blocks = projectTranscript(events, { mode });
      expect(blocks.filter((block) => block.type === "permission" && block.state === "ok").map((block) => block.detail)).toEqual(["bash · allowed (user)"]);
      expect(blocks.some((block) => block.type === "permission" && block.state === "fail")).toBe(true);
    }
  });

  test("bash technical titles skip leading comments but preserve the logged command", () => {
    const command = "  # explain the test\n\n# retain this note\nbun test packages/tui/test/transcript.test.tsx";
    const event: AgentEvent = { type: "tool_call", callId: "commented", name: "bash", args: { command } };
    const [block] = projectTranscript([event], { mode: "dev" });
    expect(block?.detail).toBe("bun test packages/tui/test/transcript.test.tsx");
    expect((event.args as { command: string }).command).toBe(command);

    const [plain] = projectTranscript([
      { type: "tool_call", callId: "plain", name: "bash", args: { command: "git status --short" } },
    ], { mode: "dev" });
    expect(plain?.detail).toBe("git status --short");

    const [commentOnly] = projectTranscript([
      { type: "tool_call", callId: "comment-only", name: "bash", args: { command: "\n  # no executable command\n\n" } },
    ], { mode: "dev" });
    expect(commentOnly?.detail).toBe("  # no executable command");
  });

  test("vibe preserves agent commands while bang keeps its reduced hint (#1300)", () => {
    const events: AgentEvent[] = [
      { type: "tool_call", callId: "h1", name: "bash", args: { command: "FOO=1 bun test packages/tui" } },
      { type: "tool_call", callId: "h2", name: "bash", args: { command: "git status --porcelain -b" } },
      { type: "tool_call", callId: "h3", name: "bash", args: { command: "/usr/bin/git log --oneline" } },
    ];
    const lines = projectTranscript(events, { mode: "vibe" }).filter((block) => block.lines.length === 1).map((block) => block.lines[0]);
    // #1300: the agent-run arm prints the command in full — env assignments
    // and wrapper paths shown verbatim, no reduction, no … cap.
    expect(lines).toContain("ran a command · FOO=1 bun test packages/tui");
    expect(lines).toContain("ran a command · git status --porcelain -b");
    expect(lines).toContain("ran a command · /usr/bin/git log --oneline");
    expect(lines.every((line) => !line.includes("…"))).toBe(true);
    // The bang path (source: "user") keeps the reduced, capped hint.
    const bang: AgentEvent[] = [
      { type: "tool_call", callId: "b1", name: "bash", source: "user", args: { command: "FOO=1 /usr/bin/git log --oneline" } },
      { type: "tool_result", callId: "b1", ok: true, output: "ok" },
    ];
    const bangLines = projectTranscript(bang, { mode: "vibe" }).map((block) => block.detail);
    expect(bangLines).toContain("git log --oneline");
    const longBang = projectTranscript([{ type: "tool_call", callId: "long-bang", name: "bash", source: "user", args: { command: `FOO=1 /usr/bin/git log ${"--long-option ".repeat(8)}` } }], { mode: "vibe" });
    expect(longBang[0]!.detail).toHaveLength(48);
    expect(longBang[0]!.detail).toEndWith("…");

  });

  test("#1300: the agent-run vibe bash line is the full command, verbatim", () => {
    const events: AgentEvent[] = [
      { type: "tool_call", callId: "long", name: "bash", args: { command: "npm run build --configuration production --output-hashing all --source-map true" } },
      { type: "tool_result", callId: "long", ok: true, output: "ok" },
      { type: "tool_call", callId: "pipe", name: "bash", args: { command: "npm test --filter session | tee out.txt > log.txt" } },
      { type: "tool_result", callId: "pipe", ok: true, output: "ok" },
      { type: "tool_call", callId: "env", name: "bash", args: { command: "FOO=1 /usr/bin/git log --oneline | head -20 > log.txt 2>&1" } },
      { type: "tool_result", callId: "env", ok: true, output: "ok" },
      { type: "tool_call", callId: "heredoc", name: "bash", args: { command: "cat <<EOF\nhello\nEOF" } },
      { type: "tool_result", callId: "heredoc", ok: true, output: "ok" },
    ];
    const lines = projectTranscript(events, { mode: "vibe" }).map((block) => block.lines[0]);
    expect(lines).toContain("ran a command · npm run build --configuration production --output-hashing all --source-map true");
    expect(lines).toContain("ran a command · npm test --filter session | tee out.txt > log.txt");
    expect(lines).toContain("ran a command · FOO=1 /usr/bin/git log --oneline | head -20 > log.txt 2>&1");
    // Stated limitation: a multi-line payload renders its first executable line only.
    expect(lines).toContain("ran a command · cat <<EOF");
    expect(lines.every((line) => !line.includes("…"))).toBe(true);
  });

  test("fetch collapses to a plain-language line in both modes; failures show (#219)", () => {
    const ok: AgentEvent[] = [
      { type: "tool_call", callId: "d1", name: "fetch", args: { url: "https://example.com/doc" } },
      { type: "tool_result", callId: "d1", ok: true, output: "<html>" + "x".repeat(9_000) },
    ];
    for (const mode of ["dev", "vibe"] as const) {
      const blocks = projectTranscript(ok, { mode });
      const fetch = blocks.find((block) => block.lines.length === 1 && block.lines[0]!.startsWith("fetched a page"));
      expect(fetch?.lines[0]).toBe("fetched a page · https://example.com/doc");
      expect(blocks.some((block) => block.type === "fetch" && block.lines.length > 0)).toBe(false);
    }
    const fail: AgentEvent[] = [
      { type: "tool_call", callId: "d2", name: "fetch", args: { url: "https://example.com/missing" } },
      { type: "tool_result", callId: "d2", ok: false, output: "HTTP 404" },
    ];
    const failed = projectTranscript(fail, { mode: "dev" }).find((block) => block.state === "fail");
    expect(failed?.lines).toContain("HTTP 404");
  });

  test("long body lines render once — no duplicated tail across wrap rows", () => {
    const question = `Q6 — Le ~10 skill portate entrano nel circuito workflow-mode esistente, con ask-moh che resta comando base sempre disponibile e nothing else matters here to force wrap`;
    const events: AgentEvent[] = [
      { type: "tool_call", callId: "q1", name: "ask_user", args: { question } },
      { type: "tool_result", callId: "q1", ok: true, output: "sì" },
    ];
    const block = projectTranscript(events)[0]!;
    const ink = render(<ThemeProvider value={THEMES["tokyo-night"]}><TranscriptBlockView block={block} width={70} /></ThemeProvider>);
    const frame = stripAnsi(ink.lastFrame() ?? "");
    const tail = "comando base sempre";
    expect(frame.split(tail).length - 1).toBe(1);
    expect(frame.split("↳ you: sì").length - 1).toBe(1);
    ink.unmount();
  });

  test("tight lists split per item and promote while streaming; loose lists stay whole (#226)", () => {
    const tight = "Riepilogo:\n\n1. primo punto\n2. secondo punto\n3. terzo punto";
    const segments = assistantSegments(tight);
    // intro paragraph + one segment per list item
    expect(segments.length).toBe(4);
    const partial = "Riepilogo:\n\n1. primo punto\n2. secondo";
    // item 1 is final while item 2 still streams (settled boundary may promote it)
    expect(closedPrefixLength(partial)).toBe("Riepilogo:\n\n1. primo punto\n".length);
    // projection marks item continuations tight: no blank row between items
    const blocks = projectTranscript([{ type: "assistant_delta", text: tight }]);
    expect(blocks.filter((b) => b.tight).length).toBe(2);
    expect(blocks.filter((b) => b.continuation && !b.tight).length).toBe(1);
  });

  test("split ordered lists keep their literal numbering when rendered (#226)", () => {
    const text = "1. primo punto\n2. secondo punto\n3. terzo punto";
    const blocks = projectTranscript([{ type: "assistant_delta", text }]);
    expect(blocks.length).toBe(3);
    const ink = render(<ThemeProvider value={THEMES["tokyo-night"]}><TranscriptBlockView block={blocks[2]!} width={80} /></ThemeProvider>);
    const frame = stripAnsi(ink.lastFrame() ?? "");
    expect(frame).toContain("3. terzo punto");
    ink.unmount();
  });

  test("a trailing blank line does not close a prefix that may still grow (#227)", () => {
    // A delta ending in \n used to promote its segment immediately; the
    // next table/list row then grew a Static-printed block — raw header
    // printed, following rows lost forever.
    expect(closedPrefixLength("| PR | Issue |\n")).toBe(0);
    expect(closedPrefixLength("| PR | Issue |\n|---|---|---|\n")).toBe(0);
    expect(closedPrefixLength("| PR | Issue |\n|---|---|---|\n| #212 | #211 | x |\n")).toBe(0);
    // An internal blank (content follows) still closes — one delta later
    // than before, when the next paragraph's first text arrives.
    expect(closedPrefixLength("para\n\nnext")).toBe("para\n\n".length);
    // A real blank line that ends the run closes too (the paragraph cannot
    // be extended): promotion timing for paragraph-ending deltas is kept.
    expect(closedPrefixLength("para\n\n")).toBe("para\n\n".length);
    // …but a loose-list separator must not split a list that continues.
    expect(closedPrefixLength("- uno\n\n")).toBe(0);
    expect(closedPrefixLength("- uno\n\n- due")).toBe(0);
  });

  test("covers productive, permission, usage, subagent and chrome events", () => {
    const blocks = projectTranscript(base);
    expect(blocks.some((block) => block.glyph === "›" && block.type === "you")).toBe(true);
    expect(blocks.some((block) => block.glyph === "◆" && block.type === "moh")).toBe(true);
    // Fenced diffs render inline through the Markdown renderer (#205), not
    // as a separate `diff` block.
    expect(blocks.some((block) => block.markdown?.includes("```diff") && block.markdown.includes("-old"))).toBe(true);
    expect(blocks.some((block) => block.type === "bash" && block.state === "ok" && block.lines[0] === "1 pass ✓")).toBe(true);
    expect(blocks.some((block) => block.type === "permission" && block.state === "ok")).toBe(true);
    expect(blocks.some((block) => block.type === "model" && block.detail === "mock")).toBe(true);
    expect(blocks.some((block) => block.type === "model switched")).toBe(true);
    expect(blocks.some((block) => block.type === "memory updated")).toBe(true);
    expect(blocks.some((block) => block.type === "worker" && block.detail?.startsWith("done"))).toBe(true);
    expect(blocks.some((block) => block.type === "MCP started")).toBe(true);
    expect(blocks.some((block) => block.kind === "error" && block.type === "extension failed")).toBe(true);
    expect(blocks.some((block) => block.type === "cancelled")).toBe(true);
  });

  test("read output is rendered once as a numbered preview and obeys preview policy", () => {
    const events: AgentEvent[] = [
      { type: "tool_call", callId: "read-1", name: "read", args: { path: "a.ts" } },
      { type: "tool_result", callId: "read-1", ok: true, output: "one\ntwo" },
    ];
    const shown = projectTranscript(events, { filePreview: "on-demand" });
    expect(shown.find((block) => block.type === "read")?.lines).toEqual([]);
    expect(shown.filter((block) => block.type === "preview")).toHaveLength(1);
    expect(shown.find((block) => block.type === "preview")?.lines).toEqual(["  1 │ one", "  2 │ two"]);
    expect(projectTranscript(events, { filePreview: "none" }).some((block) => block.type === "preview")).toBe(false);
    const offset = projectTranscript([
      { type: "tool_call", callId: "read-2", name: "read", args: { path: "a.ts", offset: 8 } },
      { type: "tool_result", callId: "read-2", ok: true, output: "eight\nnine" },
    ], { filePreview: "always" }).find((block) => block.type === "preview")!;
    expect(offset.detail).toContain("8–9");
    expect(offset.lines[0]).toBe("  8 │ eight");
  });

  test("ask-user preserves question/answer semantic styling", () => {
    const block = projectTranscript([
      { type: "tool_call", callId: "ask-1", name: "ask_user", args: { question: "Choose?" } },
      { type: "tool_result", callId: "ask-1", ok: true, output: "first" },
    ])[0]!;
    expect(block.lines).toEqual(["Choose?", "↳ you: first"]);
    expect(block.lineKinds).toEqual(["ask", "answer"]);
  });

  test("never drops done or non-preview tool output", () => {
    expect(projectTranscript([{ type: "done", models: ["m"] }])[0]?.type).toBe("model");
    expect(projectTranscript([{ type: "done" }]).length).toBe(0);
    const tool = projectTranscript([
      { type: "tool_call", callId: "bash-1", name: "bash", args: { command: "echo ok" } },
      { type: "tool_result", callId: "bash-1", ok: true, output: "ok" },
    ], { filePreview: "none" })[0]!;
    expect(tool.lines).toEqual(["ok"]);
  });

  test("groups consecutive assistant deltas into one prose block", () => {
    const blocks = projectTranscript([
      { type: "assistant_delta", text: "one " },
      { type: "assistant_delta", text: "two" },
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.lines).toEqual(["one two"]);
  });

  test("interprets markdown headings and bullets within prose blocks", () => {
    const block = projectTranscript([{ type: "assistant_delta", text: "## Result\n- first" }])[0]!;
    expect(block.lines).toEqual(["Result", "· first"]);
    expect(block.lineKinds).toEqual(["heading", "bullet"]);
  });

  test("renders assistant prose through the terminal Markdown renderer", () => {
    const block = projectTranscript([{ type: "assistant_delta", text: "## Result with **bold** and `code`" }])[0]!;
    expect(block.markdown).toBe("## Result with **bold** and `code`");
    const ink = render(<ThemeProvider value={THEMES["tokyo-night"]}><TranscriptBlockView block={block} width={80} /></ThemeProvider>);
    const frame = stripAnsi(ink.lastFrame() ?? "");
    expect(frame).toContain("Result");
    expect(frame).toContain("bold");
    ink.unmount();
  });

  test("splits a reply into append-only paragraph segments with stable keys; continuation segments render without a head row (#205)", () => {
    const events: AgentEvent[] = [{ type: "assistant_delta", text: "first paragraph.\n\nsecond paragraph with a list:\n\n- one\n\n- two\n\nfinal unclosed tail" }];
    const blocks = projectTranscript(events);
    expect(blocks.length).toBeGreaterThan(1);
    expect(blocks[0]!.continuation).toBeFalsy();
    expect(blocks.slice(1).every((block) => block.continuation === true)).toBe(true);
    // Append-only across growth: the prefix projection never mutates an
    // already-emitted segment.
    const partial = projectTranscript([{ type: "assistant_delta", text: "first paragraph.\n\n" }]);
    expect(blocks[0]).toEqual(partial[0]);
    // Loose-list blank lines do not split: the list stays one segment.
    const list = projectTranscript([{ type: "assistant_delta", text: "intro:\n\n- one\n\n- two" }]);
    expect(list.filter((block) => block.markdown?.includes("- one")).length).toBe(1);
    const ink = render(<ThemeProvider value={THEMES["tokyo-night"]}><TranscriptBlockView block={blocks[1]!} width={80} /></ThemeProvider>);
    // Continuations open with the single GFM inter-block blank row, then the
    // body — never a `◆ moh` head row.
    const frame = stripAnsi(ink.lastFrame() ?? "");
    expect(frame.startsWith("\n    second")).toBe(true);
    ink.unmount();
  });

  test("wraps long head detail and body lines into their own rows (#213)", () => {
    const long = "cmd-" + "x".repeat(100);
    const blocks = projectTranscript([{ type: "tool_call", callId: "w1", name: "bash", args: { command: long } }], { mode: "dev" });
    const ink = render(<ThemeProvider value={THEMES["tokyo-night"]}><TranscriptBlockView block={blocks[0]!} width={60} /></ThemeProvider>);
    const frame = stripAnsi(ink.lastFrame() ?? "");
    // The full command survives across rows; continuation rows are indented under the label.
    expect(frame).toContain("bash cmd-");
    expect(frame.split("\n").filter((line) => line.includes("xxxxx"))).toHaveLength(2);
    ink.unmount();
  });

  test("renders the user head directly above its body inside a heavy frame", () => {
    const block = projectTranscript([{ type: "user_message", text: "select this cleanly" }])[0]!;
    const ink = render(<ThemeProvider value={THEMES["tokyo-night"]}><TranscriptBlockView block={block} width={80} /></ThemeProvider>);
    const raw = ink.lastFrame() ?? "";
    const clean = stripAnsi(raw);
    expect(clean).toContain("› you");
    expect(clean).toContain("┃ select this cleanly");
    expect(clean).toContain("┏");
    expect(clean).not.toMatch(/[┌┐└┘╭╮╰╯]/);
    expect(blockTint(block, THEMES["tokyo-night"])).not.toBe(THEMES["tokyo-night"].bg);
    expect(blockTint({ key: "cot", kind: "thinking", glyph: "⋯", type: "thinking", lines: ["inner"] }, THEMES["tokyo-night"])).toBeUndefined();
    ink.unmount();
  });
});

describe("provider reasoning projection (#242)", () => {
  test("hidden by default; enabling display renders historical model-labelled reasoning", () => {
    const events: AgentEvent[] = [
      { type: "user_message", text: "why?" },
      { type: "assistant_delta", text: "because" },
      { type: "reasoning", text: "first premise" },
      { type: "reasoning", text: "second premise" },
      { type: "model_call", model: "anthropic/claude", usage: { inputTokens: 1, outputTokens: 2 }, thinkingLevel: "high" },
      { type: "done", usage: { inputTokens: 1, outputTokens: 2 }, models: ["anthropic/claude"] },
    ];
    expect(projectTranscript(events).some((block) => block.kind === "thinking")).toBe(false);

    const thinking = projectTranscript(events, { showReasoning: true }).find((block) => block.kind === "thinking")!;
    expect(thinking.glyph).toBe("⋯");
    expect(thinking.detail).toBe("· anthropic/claude");
    expect(thinking.lines).toEqual(["first premise", "", "second premise"]);
    // Several persisted parts are one call-level display block.
    expect(projectTranscript(events, { showReasoning: true }).filter((block) => block.kind === "thinking")).toHaveLength(1);
  });

  test("failed calls retain reasoning with an error state", () => {
    const events: AgentEvent[] = [
      { type: "reasoning", text: "diagnostic thought" },
      { type: "model_call", model: "provider/model", usage: { inputTokens: 1, outputTokens: 0 } },
      { type: "error", reason: "provider_failure", message: "boom" },
    ];
    const blocks = projectTranscript(events, { showReasoning: true });
    expect(blocks[0]).toMatchObject({ kind: "thinking", state: "fail", detail: "· provider/model · failed" });
    expect(blocks[1]).toMatchObject({ kind: "error", state: "fail" });
  });

  test("context_length error names the next action (#947)", () => {
    const blocks = projectTranscript([{ type: "error", reason: "context_length", message: "maximum context length is 131072 tokens" }]);
    const block = blocks.find((b) => b.kind === "error");
    expect(block?.lines).toContain("Context is full for this model — /compact to summarize it, or /models to switch to a bigger window.");
    // Other errors keep the raw provider text only.
    const other = projectTranscript([{ type: "error", reason: "rate_limited", message: "429" }]).find((b) => b.kind === "error");
    expect(other?.lines).toEqual(["429"]);
  });

  test("a declared window is one visible line naming both numbers (ADR-0049)", () => {
    const blocks = projectTranscript([
      { type: "declared_window", model: "openrouter/x-ai/grok-4.20", window: 131_072, catalog: 2_000_000 },
    ]);
    const block = blocks.find((b) => b.kind === "chrome" && b.type === "declared window");
    expect(block).toBeDefined();
    expect(block!.detail).toContain("openrouter/x-ai/grok-4.20");
    expect(block!.detail).toContain("131072 tokens");
    expect(block!.detail).toContain("catalog 2000000");
    // An unknown catalog row says so rather than inventing a figure.
    const unknown = projectTranscript([
      { type: "declared_window", model: "compat/m", window: 131_072, catalog: 0 },
    ]).find((b) => b.kind === "chrome" && b.type === "declared window");
    expect(unknown!.detail).toContain("catalog —");
  });

  test("fallback call failures still mark their reasoning block failed", () => {
    const blocks = projectTranscript([
      { type: "fallback", from: "primary/model", to: "backup/model", reason: "overloaded" },
      { type: "reasoning", text: "backup diagnostic" },
      { type: "model_call", model: "backup/model", usage: { inputTokens: 1, outputTokens: 0 } },
      { type: "error", reason: "provider_failure", message: "backup failed" },
    ], { showReasoning: true });
    expect(blocks.find((block) => block.kind === "thinking")).toMatchObject({ state: "fail", detail: "· backup/model · failed" });

    const primary = projectTranscript([
      { type: "fallback", from: "primary/model", to: "backup/model", reason: "overloaded" },
      { type: "reasoning", text: "primary diagnostic" },
      { type: "model_call", model: "primary/model", usage: { inputTokens: 1, outputTokens: 0 } },
      { type: "assistant_delta", text: "backup succeeded" },
    ], { showReasoning: true }).find((block) => block.kind === "thinking");
    expect(primary).toMatchObject({ state: "fail", detail: "· primary/model · failed" });
  });

  test("64 KiB call buffer is tail-capped visibly without mutating logged data", () => {
    const full = `discard-me-${"a".repeat(REASONING_DISPLAY_CAP)}TAIL`;
    const event: AgentEvent = { type: "reasoning", text: full };
    const capped = capReasoningText(full);
    expect(new TextEncoder().encode(capped).byteLength).toBeLessThanOrEqual(REASONING_DISPLAY_CAP);
    expect(capped).toStartWith("… reasoning truncated");
    expect(capped).toEndWith("TAIL");
    expect(event.text).toBe(full); // projection never truncates persisted/history data

    const blocks = projectTranscript([
      event,
      { type: "model_call", model: "big/model", usage: { inputTokens: 0, outputTokens: 0 } },
    ], { showReasoning: true });
    expect(blocks[0]?.lines.join("\n")).toBe(capped);
    expect(new TextEncoder().encode(capReasoningText("🧠".repeat(REASONING_DISPLAY_CAP))).byteLength).toBeLessThanOrEqual(REASONING_DISPLAY_CAP);

    const tabs = "\t".repeat(REASONING_DISPLAY_CAP);
    const tabBlock = projectTranscript([
      { type: "reasoning", text: tabs },
      { type: "model_call", model: "big/model", usage: { inputTokens: 0, outputTokens: 0 } },
    ], { showReasoning: true })[0]!;
    expect(new TextEncoder().encode(tabBlock.lines.join("\n")).byteLength).toBeLessThanOrEqual(REASONING_DISPLAY_CAP);
  });

  test("reasoning rendering obeys narrow width wrapping", () => {
    const block = projectTranscript([
      { type: "reasoning", text: "one two three four five six seven eight nine ten" },
      { type: "model_call", model: "wide/provider-model-name", usage: { inputTokens: 0, outputTokens: 0 } },
    ], { showReasoning: true })[0]!;
    const rendered = render(
      <ThemeProvider value={THEMES["tokyo-night"]}>
        <TranscriptBlockView block={block} width={28} />
      </ThemeProvider>,
    );
    const rows = stripAnsi(rendered.lastFrame() ?? "").split("\n");
    expect(rows.every((row) => row.length <= 27)).toBe(true);
    expect(rows.join("\n")).toContain("thinking");
  });
});

describe("subagent block (#320)", () => {
  test("spawn + result project as ONE block with final state, tokens and preview", () => {
    const events: AgentEvent[] = [
      { type: "session_start", schemaVersion: 1, promptVersion: "abcdef123456" },
      { type: "subagent_spawn", callId: "s1", name: "worker", preset: "research", log: "/tmp/log", requester: { kind: "model" }, limits: { mode: "normal", maxIterations: 50 } },
      { type: "subagent_result", callId: "s1", name: "worker", status: "done", usage: { inputTokens: 3000, outputTokens: 9000 }, log: "/tmp/log", preview: "found the seam\napplied the fix" },
    ];
    const blocks = projectTranscript(events);
    const sub = blocks.filter((b) => b.kind === "subagent");
    expect(sub).toHaveLength(1);
    expect(sub[0]!.type).toBe("worker");
    expect(sub[0]!.detail).toContain("research");
    expect(sub[0]!.detail).toContain("done");
    expect(sub[0]!.detail).toContain("12.0k tok");
    expect(sub[0]!.lines).toContain("found the seam");
    expect(sub[0]!.state).toBe("ok");
  });

  test("a spawned-but-unfinished subagent renders running (volatile, never settled)", () => {
    const events: AgentEvent[] = [
      { type: "session_start", schemaVersion: 1, promptVersion: "abcdef123456" },
      { type: "subagent_spawn", callId: "s1", name: "worker", log: "/tmp/log", requester: { kind: "model" }, limits: { mode: "normal", maxIterations: 50 } },
    ];
    const blocks = projectTranscript(events);
    const sub = blocks.find((b) => b.kind === "subagent");
    expect(sub?.state).toBe("run");
    expect(sub?.detail).toContain("running");
  });

  test("a failed subagent keeps its error visible in both modes", () => {
    const events: AgentEvent[] = [
      { type: "session_start", schemaVersion: 1, promptVersion: "abcdef123456" },
      { type: "subagent_spawn", callId: "s1", name: "worker", log: "/tmp/log", requester: { kind: "model" }, limits: { mode: "normal", maxIterations: 50 } },
      { type: "subagent_result", callId: "s1", name: "worker", status: "error", usage: { inputTokens: 1, outputTokens: 1 }, log: "/tmp/log" },
    ];
    for (const mode of ["vibe", "dev"] as const) {
      const sub = projectTranscript(events, { mode }).find((b) => b.kind === "subagent");
      expect(sub?.state).toBe("fail");
    }
  });

  test("vibe shows subagent runs as a single plain-language line, failures excepted", () => {
    const events: AgentEvent[] = [
      { type: "session_start", schemaVersion: 1, promptVersion: "abcdef123456" },
      { type: "subagent_spawn", callId: "s1", name: "worker", log: "/tmp/log", requester: { kind: "model" }, limits: { mode: "normal", maxIterations: 50 } },
      { type: "subagent_result", callId: "s1", name: "worker", status: "done", usage: { inputTokens: 3, outputTokens: 4 }, log: "/tmp/log", preview: "summary line" },
    ];
    const sub = projectTranscript(events, { mode: "vibe" }).find((b) => b.kind === "subagent");
    expect(sub?.lines.join(" ")).toContain("worker");
    expect(sub?.state).toBe("ok");
  });

  test("the spawn tool_call line names the subagent, not 'used spawn' (owner UX)", () => {
    const events: AgentEvent[] = [
      { type: "session_start", schemaVersion: 1, promptVersion: "abcdef123456" },
      { type: "tool_call", callId: "t1", name: "spawn", args: { preset: "research", task: "find it" } },
    ];
    const line = projectTranscript(events, { mode: "vibe" }).find((b) => b.kind === "moh")?.lines[0] ?? "";
    expect(line).toContain("spawn subagent");
    expect(line).toContain("research");
  });

  test("a spawn with an explicit child name shows the name over the preset", () => {
    const events: AgentEvent[] = [
      { type: "session_start", schemaVersion: 1, promptVersion: "abcdef123456" },
      { type: "tool_call", callId: "t1", name: "spawn", args: { preset: "research", name: "scout", task: "find it" } },
    ];
    const line = projectTranscript(events, { mode: "vibe" }).find((b) => b.kind === "moh")?.lines[0] ?? "";
    expect(line).toContain("scout");
    expect(line).not.toContain("research");
  });

  test("a failed or refused spawn keeps its error visible in vibe too", () => {
    const events: AgentEvent[] = [
      { type: "session_start", schemaVersion: 1, promptVersion: "abcdef123456" },
      { type: "tool_call", callId: "t1", name: "spawn", args: { preset: "research", task: "find it" } },
      { type: "tool_result", callId: "t1", ok: false, output: "spawn aborted while waiting for a slot" },
    ];
    const block = projectTranscript(events, { mode: "vibe" }).find((b) => b.kind === "error");
    expect(block?.state).toBe("fail");
    expect(block?.lines[0]).toContain("aborted");
  });

  test("malformed spawn args degrade to the bare verb, never a crash or raw junk", () => {
    const events: AgentEvent[] = [
      { type: "session_start", schemaVersion: 1, promptVersion: "abcdef123456" },
      { type: "tool_call", callId: "t1", name: "spawn", args: { name: 42, preset: ["x"], task: "y" } },
      { type: "tool_call", callId: "t2", name: "spawn", args: "not-an-object" },
    ];
    const blocks = projectTranscript(events, { mode: "vibe" }).filter((b) => b.kind === "moh");
    expect(blocks.map((b) => b.lines[0])).toEqual(["spawn subagent", "spawn subagent"]);
  });

  test("a child name carrying terminal controls is sanitized before render", () => {
    const events: AgentEvent[] = [
      { type: "session_start", schemaVersion: 1, promptVersion: "abcdef123456" },
      { type: "tool_call", callId: "t1", name: "spawn", args: { name: "bad\x1b[31mname", task: "y" } },
    ];
    const line = projectTranscript(events, { mode: "vibe" }).find((b) => b.kind === "moh")?.lines[0] ?? "";
    expect(line).not.toContain("\x1b");
    expect(line).toContain("bad");
  });

  test("dev mode shows 'spawn <child-name>' as the block head, both modes agree on the name", () => {
    const events: AgentEvent[] = [
      { type: "session_start", schemaVersion: 1, promptVersion: "abcdef123456" },
      { type: "tool_call", callId: "t1", name: "spawn", args: { preset: "research", name: "scout", task: "find it" } },
    ];
    const dev = projectTranscript(events, { mode: "dev" }).find((b) => b.kind === "tool");
    expect(dev?.type).toBe("spawn");
    expect(dev?.detail).toBe("scout");
    const bare = projectTranscript([
      { type: "tool_call", callId: "t2", name: "spawn", args: { task: "y" } },
    ], { mode: "dev" }).find((b) => b.kind === "tool");
    expect(bare?.detail).toBe("subagent");
  });
});

describe("synthetic user_message (ADR-0037)", () => {
  test("renders with its own glyph, type and a visible machine-triggered label", () => {
    const blocks = projectTranscript([
      { type: "user_message", text: "please fix error handling", synthetic: true } as AgentEvent,
      { type: "user_message", text: "typed by me" } as AgentEvent,
    ], { mode: "dev" });
    const synthetic = blocks.find((b) => b.type === "synthetic")!;
    expect(synthetic).toBeDefined();
    expect(synthetic.glyph).toBe("»");
    expect(synthetic.lines[0]).toContain("[automatic correction]");
    expect(synthetic.lines[0]).toContain("please fix error handling");
    const human = blocks.find((b) => b.type === "you")!;
    expect(human.glyph).toBe("›");
    expect(human.lines[0]).not.toContain("[automatic correction]");
  });
});

// The open-tail rule of the live promotion (#972): rows of an OPEN assistant
// block may print only where later text cannot re-read them.
describe("open-block stability — what may print while a reply streams (#972)", () => {
  const WIDTH = 40;
  const md = createMarkdownRenderer(THEMES["tokyo-night"], WIDTH);
  const rowsOf = (text: string) => renderMarkdownRows(text, md, WIDTH);
  const stable = (source: string, closed = false, pending = true) => openBlockStableRows(source, rowsOf(source), rowsOf, closed, pending);
  const PARAGRAPH = `PSTART ${Array.from({ length: 12 }, (_, i) => `word-${i} the core owns the agent loop`).join(" ")} PEND`;

  test("inert prose promotes every row but the last — a paragraph with no blank line is not invisible (the #972 shape)", () => {
    const rows = rowsOf(PARAGRAPH);
    expect(rows.length).toBeGreaterThan(4);
    expect(inertPrefixLength(PARAGRAPH)).toBe(PARAGRAPH.length);
    expect(stable(PARAGRAPH)).toBe(rows.length - 1);
  });

  test("the inert prefix ends at the first character later text can pair with", () => {
    expect(inertPrefixLength("plain text here, nothing to re-read")).toBe("plain text here, nothing to re-read".length);
    expect(inertPrefixLength("plain *emphasis")).toBe("plain ".length);
    expect(inertPrefixLength("plain `code")).toBe("plain ".length);
    expect(inertPrefixLength("see [a link")).toBe("see ".length);
    expect(inertPrefixLength("a hard  \nbreak")).toBe("a hard".length);
    // A setext underline in progress re-reads the line above: one dash is
    // enough for CommonMark, so the in-progress line counts too.
    expect(inertPrefixLength("heading\n---")).toBe("heading\n".length);
    expect(inertPrefixLength("heading\n-")).toBe("heading\n".length);
    expect(inertPrefixLength("heading\n===")).toBe("heading\n".length);
    expect(inertPrefixLength("heading\n- list item later")).toBe("heading\n".length);
  });

  test("a row the prefix does not render identically is never promoted", () => {
    // The setext underline turns the line above into a heading: the row is
    // still volatile, so Static cannot freeze the paragraph styling.
    expect(stable("a paragraph that becomes a heading\n---")).toBe(0);
    // Table header row: the delimiter row re-reads the row above it.
    expect(stable("| a | b |\n|---|---|")).toBe(0);
    expect(stable("| a | b |\n|---|---|\n| 1 | 2 |")).toBe(0);
    // Emphasis and code spans pairing across a soft break change the rows
    // above them — nothing prints.
    expect(stable("plain lead-in then *emphasis\nacross a soft break*")).toBe(0);
    expect(stable("plain lead-in then `code\nacross a soft break`")).toBe(0);
  });

  test("no promoted row's TEXT ever changes when more text arrives: the append-only property", () => {
    const appends = [" more words", "\n---", "\n| x |", " **bold**", "`code", "\n\nnext paragraph"];
    const sources = [
      PARAGRAPH,
      `para one\n\n${PARAGRAPH}`,
      "intro line\nsecond line of the same paragraph keeps going here",
      "closes later\n- list item",
    ];
    const text = (rows: readonly string[]) => rows.map((row) => stripAnsi(row));
    for (const source of sources) {
      for (const append of appends) {
        const printed = stable(source);
        // What printed for `source` is still what `source + append` renders
        // at those indices — the row's text is final, as promised. Static is
        // append-only, so a row that could be re-read would be lost forever.
        expect(text(rowsOf(source + append)).slice(0, printed)).toEqual(text(rowsOf(source)).slice(0, printed));
      }
    }
  });

  test("a setext underline over an already-printed row can only restyle it (the documented residue)", () => {
    const printed = rowsOf(PARAGRAPH);
    // While the paragraph is open nothing promotes past the boundary row.
    expect(stable(PARAGRAPH)).toBe(printed.length - 1);
    // The underline re-reads the line above as a heading: its rows stop
    // being promotable from that render on, and the text is unchanged, so
    // the already printed row keeps the paragraph styling (no repaint, no
    // lost text — the residue ADR-0047 accepts).
    expect(stable(`${PARAGRAPH}\n---`)).toBe(0);
    expect(stripAnsi(rowsOf(`${PARAGRAPH}\n---`)[0]!)).toBe(stripAnsi(printed[0]!));
  });

  test("a closed block promotes whole, and a settled block is not cut", () => {
    expect(stable(PARAGRAPH, true)).toBe(rowsOf(PARAGRAPH).length);
    expect(stable(PARAGRAPH, false, false)).toBe(rowsOf(PARAGRAPH).length);
  });

  test("inert prose is not stopped by a blank line; a markdown paragraph behind one still promotes", () => {
    const inert = "first paragraph of the reply, long enough to wrap a few times over here\n\nsecond paragraph still streaming";
    const inertRows = rowsOf(inert);
    // Nothing in the source can re-read it, so the whole block is inert and
    // wrap stability governs: every row but the last may print, blank line
    // and all.
    expect(inertPrefixLength(inert)).toBe(inert.length);
    expect(stable(inert)).toBe(inertRows.length - 1);
    // With markdown in the tail the inert prefix stops at it; the blank line
    // is still a boundary, but the row withheld is the prefix's tail (the
    // half-written second paragraph), not the closed paragraph's last row —
    // a blank line has already frozen that one (#970).
    const mixed = "first paragraph of the reply, long enough to wrap a few times over here\n\nsecond paragraph with **bold** in it";
    const firstParagraph = "first paragraph of the reply, long enough to wrap a few times over here\n\n";
    expect(stable(mixed)).toBe(rowsOf(firstParagraph).length);
  });
});

describe("#949: compaction_skipped", () => {
  const skip = (over: Partial<Extract<AgentEvent, { type: "compaction_skipped" }>> = {}): AgentEvent => ({
    type: "compaction_skipped",
    reason: "too_few_turns",
    turns: 3,
    measuredTokens: 253_325,
    window: 200_000,
    ...over,
  } as AgentEvent);

  test("renders one warn line with the numbers", () => {
    const blocks = projectTranscript([skip()]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.detail).toBe("too_few_turns");
    expect(blocks[0]!.lines[0]).toContain("3 turns");
    expect(blocks[0]!.lines[0]).toContain("253k tokens");
  });

  test("window 0 reads as unknown", () => {
    const blocks = projectTranscript([skip({ window: 0 })]);
    expect(blocks[0]!.lines[0]).toContain("unknown window");
  });

  test("compactionCannotHelpNow: a skip after the newest marker hides the /compact promise", () => {
    const marker: AgentEvent = { type: "compaction", summary: "s", upToId: "x" };
    const before = [skip(), marker];
    const after = [marker, skip()];
    expect(compactionCannotHelpNow(before)).toBe(false);
    expect(compactionCannotHelpNow(after)).toBe(true);
    // No marker at all, any skip counts.
    expect(compactionCannotHelpNow([skip()])).toBe(true);
    expect(compactionCannotHelpNow([])).toBe(false);
  });

  test("context_length hint stops promising /compact when a skip is newest", () => {
    const error: AgentEvent = { type: "error", reason: "context_length", message: "too long" };
    const ok = projectTranscript([error]);
    expect(ok[0]!.lines.some((l) => l.includes("/compact"))).toBe(true);
    const refused = projectTranscript([{ type: "compaction", summary: "s", upToId: "x" } as AgentEvent, skip(), error]);
    const lines = refused.find((b) => b.type === "error")?.lines ?? [];
    expect(lines.some((l) => l.includes("/models"))).toBe(true);
    expect(lines.some((l) => l.includes("/compact"))).toBe(false);
  });
});

describe("#1300 glyph colors and the bordered user block", () => {
let previousColorLevel: typeof chalk.level;
let previousNoColor: string | undefined;
beforeEach(() => {
  previousColorLevel = chalk.level;
  previousNoColor = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  chalk.level = 3;
});
afterEach(() => {
  chalk.level = previousColorLevel;
  if (previousNoColor === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = previousNoColor;
});
  test("a tool block's ✓ head and body glyphs render the fixed semantic colors on an off-hue theme (TRON)", () => {
    const block = projectTranscript([
      { type: "tool_call", callId: "g1", name: "bash", args: { command: "bun test" } },
      { type: "tool_result", callId: "g1", ok: true, output: "1 pass ✓" },
    ])[0]!;
    const ink = render(<ThemeProvider value={THEMES["tron"]}><TranscriptBlockView block={block} width={60} /></ThemeProvider>);
    const frame = ink.lastFrame() ?? "";
    // TRON's ok token is cyan #00d9ff — the glyph must never wear it.
    expect(frame).toContain("\u001b[38;2;46;160;67m✓");
    expect(frame).not.toContain("\u001b[38;2;0;217;255m✓");
    ink.unmount();
  });

  test("a failed block's ✗ renders the fixed semantic red on an off-hue theme (TRON)", () => {
    const block = projectTranscript([
      { type: "tool_call", callId: "g2", name: "bash", args: { command: "bun test" } },
      { type: "tool_result", callId: "g2", ok: false, output: "boom" },
    ])[0]!;
    const ink = render(<ThemeProvider value={THEMES["tron"]}><TranscriptBlockView block={block} width={60} /></ThemeProvider>);
    const frame = ink.lastFrame() ?? "";
    expect(frame).toContain("\u001b[38;2;238;90;82m✗");
    expect(frame).not.toContain("\u001b[38;2;255;51;85m✗");
    ink.unmount();
  });

  test("the user block renders inside a heavy warn border at every width class", () => {
    for (const width of [80, 44, 24]) {
      const block = projectTranscript([{ type: "user_message", text: "fix the login bug" }])[0]!;
      const ink = render(<ThemeProvider value={THEMES[DEFAULT_THEME]}><TranscriptBlockView block={block} width={width} /></ThemeProvider>);
      const frame = stripAnsi(ink.lastFrame() ?? "");
      expect(frame).toContain("┏");
      expect(frame).toContain("┗");
      expect(frame).toContain("› you");
      expect(frame.replace(/[┃┏┗━╋]/g, " ").replace(/\s+/g, " ")).toContain("fix the login bug");
      ink.unmount();
    }
  });

  test("a long user message wraps inside the border and the body stays narrower than the border", () => {
    const text = "this is a deliberately long user message that must wrap across several rows inside the heavy border frame";
    const block = projectTranscript([{ type: "user_message", text }])[0]!;
    const ink = render(<ThemeProvider value={THEMES[DEFAULT_THEME]}><TranscriptBlockView block={block} width={44} /></ThemeProvider>);
    const frame = stripAnsi(ink.lastFrame() ?? "");
    expect(frame).toContain("┏");
    expect(frame.split("\n").every((row) => row.length <= 44)).toBe(true);
    ink.unmount();
  });
});

describe("#1310: the edit tool shows its diff (kind: diff, revived)", () => {
  const editEvents = (oldText: string, newText: string, ok = true): AgentEvent[] => [
    { type: "tool_call", callId: "edit-1", name: "edit", args: { path: "src/foo.ts", oldText, newText } },
    { type: "tool_result", callId: "edit-1", ok, output: ok ? "edited src/foo.ts" : `oldText not found in src/foo.ts` },
  ];

  test("a successful edit emits a bounded diff block beside the tool block", () => {
    const blocks = projectTranscript(editEvents("alpha\nbeta\ngamma", "alpha\nbeta\ngamma!"));
    const diff = blocks.find((block) => block.kind === "diff");
    expect(diff).toBeDefined();
    expect(diff!.glyph).toBe("±");
    expect(diff!.type).toBe("edit");
    expect(diff!.detail).toBe("src/foo.ts · +1 −1");
    expect(diff!.lines).toEqual([
      " alpha",
      " beta",
      "-gamma",
      "+gamma!",
    ]);
    // the record of the call stays untouched
    expect(blocks.some((block) => block.kind === "tool" && block.type === "edit")).toBe(true);
  });

  test("the diff derives from logged args only (no disk read) and stays deterministic", () => {
    expect(projectTranscript(editEvents("a", "b"))).toEqual(projectTranscript(editEvents("a", "b")));
  });

  test("a failed edit keeps its error block — no invented diff", () => {
    const blocks = projectTranscript(editEvents("a", "b", false));
    expect(blocks.some((block) => block.kind === "diff")).toBe(false);
    expect(blocks.some((block) => block.kind === "tool" && block.state === "fail")).toBe(true);
  });

  test("a long diff is capped at 40 body rows with a trailing count row", () => {
    const oldText = Array.from({ length: 60 }, (_, i) => `old ${i}`).join("\n");
    const newText = Array.from({ length: 60 }, (_, i) => `new ${i}`).join("\n");
    const lines = editDiffLines(oldText, newText).lines;
    expect(lines).toHaveLength(41);
    expect(lines[40]).toBe("… 80 more lines");
    expect(lines[0]!.startsWith("-")).toBe(true);
  });

  test("vibe mode is unchanged: one plain-language line, no diff block", () => {
    const blocks = projectTranscript(editEvents("a\nb", "a\nc"), { mode: "vibe" });
    expect(blocks.some((block) => block.kind === "diff")).toBe(false);
    expect(blocks.some((block) => block.kind === "moh")).toBe(true);
  });
});

test("peer exchanges have a compact attributed preview in live and replay projections (#1743)", () => {
  const events: AgentEvent[] = [
    { type: "subagent_message", messageId: "m1", extension: "team", group: "g1", sender: "builder", recipient: "reviewer", senderCallId: "s1", recipientCallId: "s2", status: "queued", message: `Please review\n${"detail ".repeat(40)}\u001b[2K` },
    { type: "subagent_message", messageId: "m1", extension: "team", group: "g1", sender: "builder", recipient: "reviewer", senderCallId: "s1", recipientCallId: "s2", status: "done" },
  ];
  for (const mode of ["dev", "vibe"] as const) {
    const blocks = projectTranscript(events, { mode });
    expect(blocks.map((b) => b.type)).toEqual(["peer · builder → reviewer · queued", "peer · builder → reviewer · done"]);
    expect(blocks[0]!.lines[0]!.length).toBeLessThanOrEqual(120);
    expect(blocks[0]!.lines[0]).not.toContain("\u001b");
    expect(events[0]).toHaveProperty("message", `Please review\n${"detail ".repeat(40)}\u001b[2K`);
  }
});

test("native audio/video chips never render attachment bytes or terminal escapes", () => {
  const blocks = projectTranscript([{ type: "user_message", text: "Analyze attachments", attachments: [
    { kind: "audio", path: "voice.wav", mime: "audio/wav", content: "DO_NOT_RENDER_BYTES" },
    { kind: "video", path: "clip\u001b[2K.mp4", mime: "video/mp4", content: "DO_NOT_RENDER_BYTES" },
  ] }]);
  expect(blocks[0]?.lines).toEqual(["Analyze attachments", "[audio: voice.wav]", "[video: clip.mp4]"]);
  expect(JSON.stringify(blocks)).not.toContain("DO_NOT_RENDER_BYTES");
});
