import { IMAGE_MENTION_CAP, IMAGE_MENTION_MIMES, inspectImage, mimeForPath } from "./mentions";
import { z } from "zod";
import type { AskUserAnswer, AskUserQuestion, AskUserSetResult, Tool } from "./types";
import type { FilesystemScope } from "./permissions";
import { resolve, isAbsolute, relative, join, dirname } from "node:path";
import { chmodSync, closeSync, constants as fsConstants, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { redactString } from "./redact.js";
import { tmpdir } from "node:os";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
// #1068: static imports. A variable-held `require` of these relative paths
// resolves in a source checkout and fails in a compiled binary — see
// net-guard.ts for the module cycle that made the indirection look
// necessary, and why the laziness bought nothing.
import { browserAvailability, BrowserSession } from "./browser";
import { browserTool } from "./browser-tool";
import { allManualPages, manualIndex, manualPage } from "./manual";
import { gitSync } from "./git";
import { isPrivateHost } from "./net-guard";

/** #1262 (ReDoS): the grep tool compiles a model-supplied pattern. JS has
 * no regex timeout, so the bound comes from input caps instead: the
 * pattern's own length, and the subject each test runs against. */
const MAX_PATTERN_LENGTH = 1_000;
const MAX_SUBJECT_LENGTH = 8_192;

export function compileSearchRegex(pattern: string): RegExp {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`regex pattern too long (${pattern.length} chars; max ${MAX_PATTERN_LENGTH})`);
  }
  try {
    return new RegExp(pattern);
  } catch (e) {
    throw new Error(`invalid regex pattern: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function boundedTest(re: RegExp, line: string): boolean {
  const subject = line.length > MAX_SUBJECT_LENGTH ? line.slice(0, MAX_SUBJECT_LENGTH) : line;
  return re.test(subject);
}

/** #1262 (TOCTOU): `resolvedInRoot` realpaths the target, but the write
 * happened later, through a fresh open that follows symlinks — a path
 * swapped to an outside symlink between check and use escaped the root.
 * The close: open the fd with `O_NOFOLLOW` and pin it to the identity
 * observed at check time. */
type FileIdentity = { dev: number; ino: number };

export function statIdentity(path: string): FileIdentity | null {
  try {
    const st = statSync(path);
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

/**
 * Opens `abs` for writing under the containment check's observation.
 * `prior` is the identity captured when the path was resolved: non-null
 * for a file that existed (the fd must land on that exact file — a
 * symlink swap fails with ELOOP, a rename swap fails the identity
 * match), null for a planned new file (opened exclusively — a path that
 * appeared meanwhile is refused, never truncated).
 */
export function openGuardedWriteFd(abs: string, prior: FileIdentity | null): number {
  const flags = fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW | (prior === null ? fsConstants.O_CREAT | fsConstants.O_EXCL : fsConstants.O_TRUNC);
  const fd = openSync(abs, flags, 0o666);
  try {
    if (prior !== null) {
      const st = fstatSync(fd);
      if (st.dev !== prior.dev || st.ino !== prior.ino) {
        throw new Error(`target changed between the containment check and the write: ${abs}`);
      }
    }
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  return fd;
}

/** Writes through a guarded fd and always closes it. Returns bytes written. */
export function writeGuarded(abs: string, prior: FileIdentity | null, data: string): number {
  if (prior === null) mkdirSync(dirname(abs), { recursive: true });
  const fd = openGuardedWriteFd(abs, prior);
  try {
    return writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

/*
 * The `moh_docs` built-in tool (#1194, ADR-0072): the model's door to the
 * bundled user manual (ADR-0013). Read-only over content compiled into the
 * binary — no filesystem, no network — so a binary-only install answers
 * questions about moh itself from the shipped documentation instead of
 * trained memory.
 */
/** Excerpt context: characters of a match line kept either side. */
const EXCERPT_CONTEXT = 120;
/** Maximum excerpts returned by one search. */
const MAX_EXCERPTS = 40;

const docsSchema = z.object({
  op: z.enum(["index", "read", "search"]).describe("index = page list, read = one page by id, search = keyword query"),
  id: z.string().optional().describe("page id (read): see index"),
  query: z.string().optional().describe("plain keywords (search)"),
});
type DocsArgs = z.infer<typeof docsSchema>;

/** One case-insensitive line match, rendered as a bounded excerpt. */
function excerpt(line: string, query: string): string | null {
  const at = line.toLowerCase().indexOf(query.toLowerCase());
  if (at === -1) return null;
  const start = Math.max(0, at - EXCERPT_CONTEXT);
  const end = Math.min(line.length, at + query.length + EXCERPT_CONTEXT);
  return `${start > 0 ? "…" : ""}${line.slice(start, end).trim()}${end < line.length ? "…" : ""}`;
}

export const docsTool: Tool<DocsArgs> = {
  name: "moh_docs",
  description:
    "Search moh's own user manual (bundled, version-matched to this binary). " +
    "Use for ANY question about moh itself — capabilities, commands, panels, " +
    "overlays, config keys, permissions, providers, extensions — before " +
    "answering from memory. op=index lists pages, op=read gives one full page, " +
    "op=search finds excerpts by keyword. Cite answers as `Manual → <Title>`; " +
    "if no page covers the question, say the manual doesn't cover it.",
  inputSchema: docsSchema,
  execute(args) {
    if (args.op === "index") {
      const lines = manualIndex().map((p) => `- ${p.id}: ${p.title} — ${p.summary}`);
      return [`moh manual pages:`, ...lines, ``, `Use op="read" with a page id for the full page.`].join("\n");
    }
    if (args.op === "read") {
      if (!args.id) throw new Error(`op="read" needs a page id (see the index)`);
      const page = manualPage(args.id);
      if (!page) {
        const ids = manualIndex().map((p) => p.id).join(", ");
        throw new Error(`unknown page id: ${args.id} (known: ${ids})`);
      }
      return `Manual → ${page.title}\n\n${page.body}`;
    }
    // search
    const query = (args.query ?? "").trim();
    if (!query) throw new Error(`op="search" needs a query`);
    const out: string[] = [];
    for (const page of allManualPages()) {
      let shown = 0;
      for (const line of page.body.split("\n")) {
        const ex = excerpt(line, query);
        if (ex === null) continue;
        out.push(`[${page.id}] ${page.title}: ${ex}`);
        if (++shown >= 3) break; // per page, keeps one page from flooding
        if (out.length >= MAX_EXCERPTS) break;
      }
      if (out.length >= MAX_EXCERPTS) break;
    }
    if (out.length === 0) {
      return `No manual page matches "${query}". The manual may not cover this — say so rather than guessing, or try other keywords (op="search") or op="index".`;
    }
    return [
      `Matches for "${query}" (op="read" with a page id for the full page):`,
      "",
      ...out,
    ].join("\n");
  },
};

/**
 * All built-in tools, keyed by name. Pure contract: name, description,
 * Zod inputSchema, execute(args, ctx) with AbortSignal and cwd.
 * Permissions (#24) gate execution; this module only implements behaviour.
 */

const MAX_OUTPUT = 50_000;

function truncate(text: string): string {
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n… [truncated]` : text;
}

/**
 * Resolves `path` against the project root and asserts the *resolved*
 * location is inside it (SEC-03): the nearest existing ancestor is
 * realpath'd, so a lexical in-root path that traverses a symlink pointing
 * outside (e.g. `link/file` with `root/link -> /outside`) is rejected —
 * the tool's view matches the permission resolver's. New files resolve
 * through their deepest existing directory, and a tail containing `..`
 * can never land inside by accident (the realpath of the ancestor already
 * absorbed it).
 */
function resolvedInRoot(path: string, root: string): string {
  const abs = isAbsolute(path) ? path : resolve(root, path);
  let real: string;
  try {
    // Existing final paths must be realpath'd too: otherwise `root/file`
    // could itself be a symlink to an outside file.
    real = realpathSync(abs);
  } catch {
    // For a new path, walk up to the deepest existing ancestor, realpath
    // it, then reattach the non-existing tail (starting at the filename).
    let dir = dirname(abs);
    const tail: string[] = [abs.slice(dir.length + 1)];
    while (true) {
      try {
        dir = realpathSync(dir);
        break;
      } catch {
        const parent = dirname(dir);
        if (parent === dir) throw new Error(`path outside project root: ${path}`);
        tail.unshift(dir.slice(parent.length + 1));
        dir = parent;
      }
    }
    real = join(dir, ...tail);
  }
  const rel = relative(realpathish(root), real);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`path outside project root: ${path}`);
  }
  return real;
}

/** realpath of the root when it exists, the lexical root otherwise. */
function realpathish(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

/** Resolves a user-supplied path inside the session cwd; throws on escapes. */
function inRoot(path: string, cwd: string, scope: FilesystemScope | undefined = undefined): string {
  return scope === "unrestricted" ? resolvedUnrestricted(path, cwd) : resolvedInRoot(path, cwd);
}

/** Like inRoot, but the path may fall inside any of the given roots. */
function inAnyRoot(path: string, roots: readonly string[], scope: FilesystemScope | undefined = undefined): string {
  if (scope === "unrestricted") return resolvedUnrestricted(path, roots[0]!);
  const abs = isAbsolute(path) ? path : resolve(roots[0]!, path);
  for (const root of roots) {
    try {
      const resolved = resolvedInRoot(abs, root);
      const rel = relative(realpathish(root), resolved);
      if (!rel.startsWith("..") && !isAbsolute(rel)) return resolved;
    } catch {
      // A read may be outside cwd but inside a declared skill directory.
    }
  }
  throw new Error(`path outside project root: ${path}`);
}

/**
 * #377 (yolo): canonical resolution without the containment check. The
 * path is realpath'd exactly like `resolvedInRoot` (SEC-03's
 * symlink-awareness is preserved — the path is resolved, never trusted
 * lexically); only the final under-root assertion is skipped.
 */
function resolvedUnrestricted(path: string, cwd: string): string {
  const abs = isAbsolute(path) ? path : resolve(cwd, path);
  try {
    return realpathSync(abs);
  } catch {
    // New path: resolve through the deepest existing ancestor.
    let dir = dirname(abs);
    const tail: string[] = [abs.slice(dir.length + 1)];
    while (true) {
      try {
        dir = realpathSync(dir);
        break;
      } catch {
        const parent = dirname(dir);
        if (parent === dir) throw new Error(`cannot resolve path: ${path}`);
        tail.unshift(dir.slice(parent.length + 1));
        dir = parent;
      }
    }
    return join(dir, ...tail);
  }
}

const bashSchema = z.object({
  command: z.string().min(1),
  timeoutMs: z.number().int().positive().max(600_000).optional(),
});

/**
 * Kills a spawned bash and, best-effort, its whole process tree (#237).
 * `Bun.spawn` offers no process-group option, so when `setsid` is
 * available the command runs as its own session leader and the tree dies
 * with one group kill (`kill(-pid)`). Without it, descendants are killed
 * recursively via `pgrep -P` — children first, then the parent, since
 * killing the parent first re-parents the children to init, past our
 * reach. Both paths are best-effort for descendants that escaped via a
 * new session of their own.
 */
function killTree(proc: Bun.Subprocess): void {
  try { process.kill(-proc.pid, "SIGKILL"); return; } catch { /* not a group leader */ }
  // #297: the enumeration+kill MUST complete before the parent dies —
  // killing the parent first re-parents the descendants to init (PPID 1),
  // and a later `pgrep -P` finds nothing to kill. Synchronous on purpose.
  Bun.spawnSync(
    [
      "bash",
      "-c",
      `kd() { for c in $(pgrep -P \"$1\"); do kd \"$c\"; done; kill -KILL \"$1\" 2>/dev/null; true; }; kd ${proc.pid}`,
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  try { proc.kill("SIGKILL"); } catch { /* already gone */ }
}

/** Cached probe: is util-linux `setsid` on PATH? (absent on stock macOS) */
let setsid: boolean | null = null;
function hasSetsid(): boolean {
  if (setsid === null) {
    setsid = Bun.spawnSync(["bash", "-c", "command -v setsid || true"]).stdout.toString().trim() !== "";
  }
  return setsid;
}

/** #300: bash's effective timeout — the valid arg, else the default.
 * The tool applies it at execution and the runner stamps the same value
 * on the `tool_call` event before validation, so both paths must resolve
 * identically or a rendered limit would lie about the real one. */
const BASH_TIMEOUT_MS = 30_000;
const bashTimeoutMs = (args: unknown): number => {
  const raw = (args as { timeoutMs?: unknown } | null | undefined)?.timeoutMs;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : BASH_TIMEOUT_MS;
};

/**
 * #304: redundant re-run ledger, per session. Expensive *successful*
 * suite-like runs record their full output to a temp file; an identical
 * re-run against an unchanged tree inside the window is short-circuited
 * with a pointer to that file. Every guard exists to protect legitimate
 * re-runs (false positives are worse than the waste they cause).
 */
const RERUN_MIN_MS = 10_000;
const RERUN_WINDOW_MS = 10 * 60_000;
const FRESH_MARK = "# fresh";
/** Escape hatch: a trailing `# fresh` always forces a real run. */
function splitFresh(command: string): { command: string; fresh: boolean } {
  const trimmed = command.trimEnd();
  if (!trimmed.endsWith(FRESH_MARK)) return { command, fresh: false };
  return { command: trimmed.slice(0, trimmed.length - FRESH_MARK.length).trimEnd(), fresh: true };
}
/** Whitespace-normalized command identity: same tokens, any spacing. */
const normalizeCommand = (command: string): string => command.trim().split(/\s+/).join(" ");

/**
 * Suite-like commands (#304): the only class the interception considers —
 * deterministic over the working tree, no external state. Anything else
 * (`gh api`, `curl`, watchers) always runs. Token match, not substring:
 * `grep bun test` must not count.
 */
const SUITE_PREFIXES = ["bun", "npm", "pnpm", "yarn", "npx", "jest", "vitest", "pytest", "cargo", "go", "make", "mvn", "gradle", "composer", "dotnet"];
export function isSuiteLike(command: string): boolean {
  const tokens = normalizeCommand(command).split(" ");
  // Walk past the wrappers the model actually writes: env assignments,
  // `cd pkg &&`, `;`, `timeout N`, `env X=y`, `command`/`exec`. The head
  // found after them decides; anything on a pipe after it is output
  // shaping and doesn't matter.
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || token === "&&" || token === ";" || token === "(" || token === "{") { i++; continue; }
    if (token === "cd" || token === "env" || token === "timeout" || token === "command" || token === "exec") { i += 2; continue; }
    break;
  }
  const head = tokens[i]?.split("/").pop() ?? "";
  const second = tokens[i + 1] ?? "";
  if (SUITE_PREFIXES.includes(head)) {
    if (head === "make" || head === "cargo" || head === "go" || head === "composer" || head === "dotnet") return ["test", "check", "t"].includes(second);
    return true; // bun/npm/pnpm/yarn/npx/jest/vitest/pytest/mvn/gradle: test-shaped by default
  }
  return false;
}

interface RecordedRun {
  /** Normalized command identity. */
  command: string;
  /** Wall-clock duration of the recorded run. */
  durationMs: number;
  /** Output file holding the full, untruncated capture. */
  file: string;
  at: number;
  /** `rev-parse HEAD` + `status --porcelain` at record time. */
  gitState: string;
}
interface RunLedger {
  readonly runs: Map<string, RecordedRun>;
  /** Lazily created per session, so sessions without long runs leave no trace. */
  outputDir?: string;
  readonly root: string;
}

/** Remove abandoned per-session ledgers after their reuse window expires. */
function pruneRunLedgers(root: string): void {
  const now = Date.now();
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("bash-")) continue;
      const dir = join(root, entry.name);
      if (now - statSync(dir).mtimeMs > RERUN_WINDOW_MS) rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Ledger capture and its cleanup are deliberately best-effort.
  }
}

function ledgerOutputDir(ledger: RunLedger): string {
  if (ledger.outputDir) return ledger.outputDir;
  mkdirSync(ledger.root, { recursive: true, mode: 0o700 });
  pruneRunLedgers(ledger.root);
  const dir = mkdtempSync(join(ledger.root, "bash-"));
  // mkdtemp is normally 0700, but make the promise explicit across runtimes.
  chmodSync(dir, 0o700);
  ledger.outputDir = dir;
  return dir;
}

function createRunLedger(root?: string): RunLedger {
  // Direct builtinTools() callers retain a secure mkdtemp-based fallback;
  // normal session builders supply ~/.moh so captures follow moh-home policy.
  const ledgerRoot = root ?? tmpdir();
  pruneRunLedgers(ledgerRoot);
  return { runs: new Map(), root: ledgerRoot };
}

/** Best-effort git snapshot; null when not a repo or git fails → never intercept. */
function gitSnapshot(cwd: string): string | null {
  try {
    const head = gitSync(cwd, ["rev-parse", "HEAD"], { dir: "cwd", stderr: "ignore" });
    if (head.exitCode !== 0) return null;
    const status = gitSync(cwd, ["status", "--porcelain", "--ignored=matching"], { dir: "cwd", stderr: "ignore" });
    if (status.exitCode !== 0) return null;
    return `${head.stdout.trim()}|${status.stdout.trim()}`;
  } catch {
    return null;
  }
}

const bashTool = (ledger: RunLedger, rerunMinMs = RERUN_MIN_MS): Tool<z.infer<typeof bashSchema>> => ({
  name: "bash",
  description:
    "Run a shell command in the project root and capture its output. " +
    "Successful runs of 10s+ save their full output to a file (pointer appended); " +
    "grep that file instead of re-running. An identical suite-like re-run on an unchanged " +
    "tree within 10 minutes is short-circuited with a pointer to the saved output — " +
    `append "${FRESH_MARK}" to the command to force a real run. ` +
    "Long-running commands (test suites, installs, builds) should pass `timeoutMs` " +
    "(up to 600000) — the default 30s limit kills them mid-flight.",
  inputSchema: bashSchema,
  timeoutMs: bashTimeoutMs,
  async execute(args, ctx) {
    const { command: rawCommand, fresh } = splitFresh(args.command);
    const normalized = normalizeCommand(rawCommand);
    const started = Date.now();
    // #304 interception: only identical, suite-like commands on an
    // unchanged git tree, within the window, never after #fresh. Missing
    // ledger info (no git, different duration) → run for real.
    const recorded = ledger.runs.get(normalized);
    if (
      !fresh &&
      recorded &&
      isSuiteLike(normalized) &&
      Date.now() - recorded.at <= RERUN_WINDOW_MS &&
      gitSnapshot(ctx.cwd) === recorded.gitState
    ) {
      const age = Math.round((Date.now() - recorded.at) / 1000);
      return [
        `bash: identical suite-like command already run ${age}s ago (${Math.round(recorded.durationMs / 1000)}s, exit 0, tree unchanged) — not re-executed.`,
        `Full output saved at: ${recorded.file}`,
        `Grep/read that file instead of re-running. Append "${FRESH_MARK}" to this command to force a real run.`,
      ].join("\n");
    }
    const timeout = bashTimeoutMs(args);
    // After the parent exits, background descendants may still hold the
    // output pipes; the drain waits this long past exit before force-closing
    // the streams and returning whatever output arrived.
    const EXIT_GRACE_MS = 500;
    const proc = Bun.spawn(
      hasSetsid() ? ["setsid", "bash", "-c", rawCommand] : ["bash", "-c", rawCommand],
      {
        cwd: ctx.cwd,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    // Why not `signal` on Bun.spawn: it only applies at spawn time — an abort
    // after spawn never reaches the live process. Cancellation is handled
    // here, explicitly.
    let reason: "aborted" | "timeout" | "grace" | null = null;
    let fireStop!: (r: "aborted" | "timeout" | "grace") => void;
    const stopped = new Promise<"aborted" | "timeout" | "grace">((r) => { fireStop = r; });
    const stop = (r: "aborted" | "timeout" | "grace"): void => {
      if (reason) return;
      reason = r;
      if (r !== "grace") killTree(proc); // grace: the command itself is done; only the streams close
      fireStop(r);
    };
    const timer = setTimeout(() => stop("timeout"), timeout);
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    // True once output drained and the parent exited: a late abort must not
    // turn a completed command into a cancellation.
    let finished = false;
    const onAbort = () => { if (!finished) stop("aborted"); };
    if (ctx.signal?.aborted) onAbort();
    else ctx.signal?.addEventListener("abort", onAbort, { once: true });
    // The parent exiting starts the grace clock for pipe-holding descendants.
    void proc.exited.then(() => { graceTimer = setTimeout(() => stop("grace"), EXIT_GRACE_MS); });

    const decoder = new TextDecoder();
    const readAll = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
      const reader = stream.getReader();
      let text = "";
      for (;;) {
        const read = await Promise.race([reader.read(), stopped.then(() => null)]);
        if (read === null || read.done) {
          reader.cancel().catch(() => {}); // drop our end of a pipe still held by a descendant
          break;
        }
        const decoded = decoder.decode(read.value, { stream: true });
        // Live progress (#liveness): relay each chunk as it arrives so
        // clients can render a scrolling tail while the command runs.
        // Fire-and-forget: the tool result remains the sole persisted record.
        if (decoded) ctx.onProgress(decoded);
        text += decoded;
      }
      return text + decoder.decode();
    };
    const [stdout, stderr, exitCode] = await Promise.all([
      readAll(proc.stdout as ReadableStream<Uint8Array>),
      readAll(proc.stderr as ReadableStream<Uint8Array>),
      proc.exited,
    ]).then((r) => { finished = true; return r; });
    clearTimeout(timer);
    if (graceTimer !== null) clearTimeout(graceTimer);
    ctx.signal?.removeEventListener("abort", onAbort);
    const output = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
    if (reason === "aborted") {
      throw new Error(`bash: turn cancelled before the command returned${output ? ` (partial output: ${truncate(output)})` : ""}`);
    }
    if (reason === "timeout") {
      throw new Error(`bash: timed out after ${timeout}ms${output ? `: ${truncate(output)}` : ""}`);
    }
    if (exitCode !== 0) {
      // #731: exit 127 ("command not found") gets an actionable hint — the
      // model repeatedly shells to `rg`, which is not installed here, and
      // burns a turn discovering it.
      const hint =
        exitCode === 127 && /^\s*(rg|grep -P)\b/.test(rawCommand)
          ? " (command not installed — use the built-in grep tool instead)"
          : "";
      throw new Error(`exit code ${exitCode}${hint}: ${truncate(output || "(no output)")}`);
    }
    const durationMs = Date.now() - started;
    // #304: capture the full output of expensive successful suite-like
    // runs and record them for interception. Failures/aborts/cheap runs
    // never record — the ledger only ever short-circuits a proven-green
    // expensive rerun.
    let pointer = "";
    if (durationMs >= rerunMinMs && isSuiteLike(rawCommand)) {
      try {
        const dir = ledgerOutputDir(ledger);
        const file = join(dir, `run-${started}-${Math.random().toString(36).slice(2)}.log`);
        writeFileSync(file, `$ ${rawCommand}\n\n${output}\n`, { mode: 0o600 });
        const gitState = gitSnapshot(ctx.cwd);
        if (gitState !== null) {
          ledger.runs.set(normalized, { command: normalized, durationMs, file, at: started, gitState });
        }
        pointer = `\n[full output saved: ${file}]`;
      } catch {
        // Capture is best-effort; a failure never affects the run result.
      }
    }
    return truncate(output) + pointer;
  },
});

const readSchema = z.object({
  path: z.string().min(1),
  // #731: models occasionally send null/""/0 for offset — coalesced below
  // instead of failing the whole call (20+ observed validation failures).
  offset: z.coerce.number().int().positive().optional().nullable(),
  limit: z.coerce.number().int().positive().optional().nullable(),
});

/** One served read of an unchanged file: content hash, the line ranges
 * already handed to the model, and the turn that served them. */
interface ServedRead {
  hash: string;
  turn: number;
  ranges: Array<[number, number]>; // 1-based, inclusive
}

const sha = (text: string): string =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** True when [from, to] is fully covered by the (unmerged) range list. */
function covers(ranges: Array<[number, number]>, from: number, to: number): boolean {
  const merged: Array<[number, number]> = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  let at = from;
  for (const [a, b] of merged) {
    if (a > at) break;
    at = Math.max(at, b + 1);
    if (at > to) return true;
  }
  return at > to;
}

/** Read tool with the per-session read ledger (#196): within one turn, a
 * repeat read of an unchanged file whose requested range was already
 * served returns a short nudge instead of the content — the model
 * re-reads unchanged files out of habit, burning iteration budget and
 * context. Entries are turn-scoped (a later turn may legitimately need
 * the file again) and content-hash keyed, so an mtime-only touch still
 * nudges while a real edit re-serves in full. */
const readTool = (ledger: Map<string, ServedRead>): Tool<z.infer<typeof readSchema>> => ({
  name: "read",
  description: "Read a text file (optionally a line range) or view a PNG, JPEG, WebP, or GIF image inside the project root or a skill directory. To analyze images in a folder, list them with glob and read each image. Images are limited to 5 MB and require a model with image input.",
  inputSchema: readSchema,
  async execute(args, ctx) {
    const abs = inAnyRoot(args.path, [ctx.cwd, ...(ctx.skillDirs ?? [])], ctx.filesystemScope);
    const st = statSyncSafe(abs);
    if (st?.isDirectory()) throw new Error(`path is a directory, not a file: ${args.path} (open a file inside it, or grep it)`);
    if (st === null || !st.isFile()) throw new Error(`no such path: ${args.path}`);
    const file = Bun.file(abs);
    const mime = mimeForPath(abs);
    if (IMAGE_MENTION_MIMES.has(mime)) {
      if (args.offset !== undefined || args.limit !== undefined) {
        throw new Error("image reads do not support offset or limit; read the whole image");
      }
      if (file.size > IMAGE_MENTION_CAP) throw new Error("image exceeds the 5MB attachment cap and was not attached");
      const bytes = Buffer.from(await file.arrayBuffer());
      if (bytes.length > IMAGE_MENTION_CAP) throw new Error("image exceeds the 5MB attachment cap and was not attached");
      // #1789: a truncated or non-image file never becomes pixels — the
      // provider would reject every later request that replays it.
      const inspected = inspectImage(bytes);
      if ("defect" in inspected) throw new Error(`${inspected.defect} — not attached; skip this file`);
      return { output: `[image: ${args.path}]`, image: { mime: inspected.mime, base64: bytes.toString("base64") } };
    }
    const text = await file.text();
    const lines = text.split("\n");
    const from = args.offset ?? 1;
    const slice = lines.slice(from - 1, args.limit ? from - 1 + args.limit : undefined);
    const to = from - 1 + slice.length;
    const hash = sha(text);
    const served = ledger.get(abs);
    const sameTurn = served !== undefined && served.turn === ctx.turn;
    if (sameTurn && served.hash === hash && covers(served.ranges, from, to)) {
      return `[already read] ${args.path} is unchanged and lines ${from}–${to} were already served earlier in this turn. ` +
        "Reuse the earlier result instead of re-reading; read a different or narrower range only if you truly need it again.";
    }
    const output = slice.join("\n");
    // Only count the range as served when it was handed over whole — a
    // truncated read must stay re-readable (narrower) without a nudge.
    if (output.length <= MAX_OUTPUT) {
      ledger.set(abs, { hash, turn: ctx.turn ?? 0, ranges: sameTurn && served.hash === hash ? [...served.ranges, [from, to]] : [[from, to]] });
    }
    return truncate(output);
  },
});

const writeSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});
const write: Tool<z.infer<typeof writeSchema>> = {
  name: "write",
  description: "Create or overwrite a file inside the project root.",
  inputSchema: writeSchema,
  async execute(args, ctx) {
    const abs = inRoot(args.path, ctx.cwd, ctx.filesystemScope);
    // #1262: the containment check realpaths, but this open used to
    // follow a symlink swapped in afterwards. Write through a guarded fd.
    writeGuarded(abs, statIdentity(abs), args.content);
    return `wrote ${args.content.length} bytes to ${args.path}`;
  },
};

const editSchema = z.object({
  path: z.string().min(1),
  oldText: z.string(),
  newText: z.string(),
});
const edit: Tool<z.infer<typeof editSchema>> = {
  name: "edit",
  description: "Replace an exact, unique text occurrence in a file.",
  inputSchema: editSchema,
  async execute(args, ctx) {
    const abs = inRoot(args.path, ctx.cwd, ctx.filesystemScope);
    const file = Bun.file(abs);
    if (!(await file.exists())) throw new Error(`file not found: ${args.path}`);
    const text = await file.text();
    const count = text.split(args.oldText).length - 1;
    if (count === 0) throw new Error(`oldText not found in ${args.path}`);
    if (count > 1) throw new Error(`oldText is not unique (${count} occurrences) in ${args.path}`);
    // #1262: same guarded-fd write as the write tool — the check above
    // must not be separable from the write by a symlink swap.
    writeGuarded(abs, statIdentity(abs), text.replace(args.oldText, args.newText));
    return `edited ${args.path}`;
  },
};

const globSchema = z.object({ pattern: z.string().min(1) });
const glob: Tool<z.infer<typeof globSchema>> = {
  name: "glob",
  description: "List files matching a glob pattern inside the project root.",
  inputSchema: globSchema,
  async execute(args, ctx) {
    // SEC-07: patterns must stay lexically inside the root — absolute
    // patterns and any `..` segment are rejected up front (Bun's glob
    // honors `..`, which would enumerate outside the project). Yolo
    // (#377) lifts the containment: an absolute or `..`-prefixed pattern
    // retargets the scan onto its literal leading directory instead.
    let scanRoot = ctx.cwd;
    let pattern = args.pattern;
    if (ctx.filesystemScope !== "unrestricted") {
      if (isAbsolute(pattern.replace(/^!+/, "")) || pattern.split(/[/\\]/).includes("..")) {
        throw new Error(`glob pattern escapes the project root: ${args.pattern}`);
      }
    } else {
      const retarget = globRetarget(pattern, ctx.cwd);
      scanRoot = retarget.root;
      pattern = retarget.pattern;
    }
    // #731: a meta-free pattern may name a single *file* — retargeting
    // would scan with a file as cwd (ENOTDIR). Answer directly instead:
    // return the path when it exists, a clear miss otherwise.
    if (scanRoot !== ctx.cwd && pattern === "*") {
      const st = statSyncSafe(scanRoot);
      if (st?.isFile()) {
        const shown = isAbsolute(args.pattern.replace(/^!+/, ""))
          ? scanRoot
          : relative(ctx.cwd, scanRoot) || scanRoot;
        return truncate(shown);
      }
    }
    const globber = new Bun.Glob(pattern);
    const matches: string[] = [];
    // Defense in depth: results are re-resolved canonically (SEC-03) so a
    // matched symlink target outside the root never leaks an outside
    // listing in project scope; in yolo the resolution stays canonical
    // but is not filtered.
    for await (const path of globber.scan({ cwd: scanRoot, onlyFiles: true })) {
      try {
        inRoot(path, scanRoot, ctx.filesystemScope);
      } catch {
        continue;
      }
      matches.push(path);
    }
    return truncate(matches.sort().join("\n"));
  },
};

/**
 * #377 (yolo): split a possibly out-of-root glob pattern into a literal
 * leading directory (resolved canonically) and the remaining glob
 * sub-pattern. Absolute patterns retarget from the filesystem root,
 * relative ones from the session cwd; leading `..` segments resolve.
 */
function globRetarget(pattern: string, cwd: string): { root: string; pattern: string } {
  const raw = pattern.replace(/^!+/, "");
  const parts = raw.split(/[/\\]+/).filter((s) => s.length > 0);
  const literal: string[] = [];
  let i = 0;
  if (isAbsolute(raw)) {
    literal.push("/");
    while (i < parts.length && !/[*?[{]/.test(parts[i]!)) { literal.push(parts[i]!); i++; }
  } else {
    while (i < parts.length && (parts[i] === ".." || parts[i] === "." || !/[*?[{]/.test(parts[i]!))) {
      if (parts[i] !== ".") literal.push(parts[i]!);
      i++;
    }
  }
  const root = resolvedUnrestricted(literal.join("/") || ".", isAbsolute(raw) ? "/" : cwd);
  const rest = parts.slice(i);
  return { root, pattern: rest.length ? rest.join("/") : "*" };
}

/** statSync without throwing — null on any error (missing path, ENOTDIR parent…). */
function statSyncSafe(path: string): { isFile: () => boolean; isDirectory: () => boolean } | null {
  try {
    return statSync(realpathSync(path));
  } catch {
    return null;
  }
}

const grepSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().optional(),
});
const grep: Tool<z.infer<typeof grepSchema>> = {
  name: "grep",
  description:
    "Search file contents with a regular expression (case-sensitive). " +
    "`path` may be a directory (searched recursively — default) or a single file (searched directly).",
  inputSchema: grepSchema,
  async execute(args, ctx) {
    const target = args.path ? inRoot(args.path, ctx.cwd, ctx.filesystemScope) : ctx.cwd;
    // #1262: model-supplied pattern, bounded length and bounded subject
    // per test — a catastrophic backtracking pattern cannot park the turn.
    const re = compileSearchRegex(args.pattern);
    // #731: a file `path` is searched directly — scanning with a file as
    // cwd throws ENOTDIR, which accounted for ~40% of all observed tool
    // failures (the model legitimately points grep at single files).
    if (args.path !== undefined && (await Bun.file(target).exists())) {
      const text = await Bun.file(target).text();
      const out: string[] = [];
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (boundedTest(re, lines[i]!)) out.push(`${args.path}:${i + 1}:${lines[i]}`);
        if (out.length >= 500) break;
      }
      return truncate(out.join("\n"));
    }
    // #1186: a `path` that exists neither as file nor directory used to
    // surface as a raw ENOENT from the glob scan — the model learned the
    // path was wrong only from an errno line. Name the miss instead.
    const st = statSyncSafe(target);
    if (st === null) {
      throw new Error(`no such path: ${args.path ?? target}`);
    }
    const out: string[] = [];
    const globber = new Bun.Glob("**/*");
    outer: for await (const rel of globber.scan({ cwd: target, onlyFiles: true })) {
      let abs: string;
      try {
        // SEC-03: grep is a read primitive too — never follow an in-root
        // symlink to content outside its selected root (#377: in yolo the
        // resolution stays canonical, the containment filter drops).
        abs = inRoot(rel, target, ctx.filesystemScope);
      } catch {
        continue;
      }
      const file = Bun.file(abs);
      if (!(await file.exists())) continue;
      const text = await file.text();
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (boundedTest(re, lines[i]!)) out.push(`${rel}:${i + 1}:${lines[i]}`);
        if (out.length >= 500) break outer;
      }
    }
    return truncate(out.join("\n"));
  },
};

const fetchSchema = z.object({
  url: z.string().url(),
  maxLength: z.number().int().positive().optional(),
});

/** SEC-05: maximum followed redirects. #1079 raised it from 3: real
 * http→https→www→path chains cost four hops, and every hop is still
 * re-checked and re-pinned. */
const FETCH_MAX_REDIRECTS = 10;

/** #1262 (decompression bomb): the hard cap a response body may occupy
 * decompressed. Enforced while streaming in `readBody` — the flow stops
 * at the budget, memory never holds more than it plus one chunk. Tool
 * callers truncate further (`maxLength`), so the budget only has to sit
 * comfortably above every caller's own ceiling. */
export const FETCH_MAX_BODY_BYTES = 2_000_000;

/** #1079: how much of a failed response's own words the model gets. Big
 * enough for a provider's error JSON, small enough that an HTML error
 * page cannot flood the turn. */
const FETCH_ERROR_BODY_MAX = 2_048;

/** #1079: the headers that answer "why" — the quota state in whatever
 * spelling the provider uses (`x-ratelimit-*`), the auth challenge, the
 * wait hint, and the shape of what came back. Everything else is noise on
 * a failure. */
const FETCH_ERROR_HEADER_NAMES = new Set(["content-type", "retry-after", "www-authenticate"]);
const FETCH_ERROR_HEADER_PREFIXES = ["x-ratelimit-"];

/** One retry, and a bounded wait for it: a server must not be able to park
 * a turn on `Retry-After: 3600`. */
const FETCH_RETRY_DELAY_MS = 500;
const FETCH_RETRY_MAX_DELAY_MS = 10_000;

/** 5xx is the server's failure, not the URL's — worth one more dial. */
const isTransientStatus = (status: number): boolean => status >= 500;

/** A transport error is retried once, unless the turn was cancelled or the
 * 30s ceiling already burned (a second 30s wait is worse than the error). */
function isRetryableTransportError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return !/aborted|timed out/i.test(message);
}

function retryDelayMs(headers: Headers): number {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return FETCH_RETRY_DELAY_MS;
  const seconds = Number(raw);
  const parsed = Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(raw) - Date.now();
  if (!Number.isFinite(parsed)) return FETCH_RETRY_DELAY_MS;
  return Math.max(0, Math.min(parsed, FETCH_RETRY_MAX_DELAY_MS));
}

/** Waits, but never past a cancelled turn. */
function sleepUntilRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("fetch aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** The rate-limit verdict is evidence-based and status-bounded: the provider
 * says its quota is spent in a 4xx (429, its own `x-ratelimit-*` headers, or
 * its own words). A 5xx is the server failing, which is `transient` — the
 * two classes are about different fixes, so the status decides which one a
 * failure can be. */
function isRateLimited(status: number, headers: Headers, body: string | null): boolean {
  if (status >= 500) return false;
  if (status === 429) return true;
  if (headers.get("x-ratelimit-remaining") === "0") return true;
  return body !== null && /\b(rate limit|rate-limit|rate_limit|too many requests)\b/i.test(body);
}

/** One failure class, three projections: the status-line tag the classifier
 * reads, the verdict line, and the `ToolErrorKind` it lands in. */
type FetchFailureClass = "transient" | "rate-limited" | "http-status";

function fetchFailureClass(status: number, headers: Headers, body: string | null): FetchFailureClass {
  if (isRateLimited(status, headers, body)) return "rate-limited";
  if (isTransientStatus(status)) return "transient";
  return "http-status";
}

/** Why the server said no, in one line the model can act on. */
function fetchVerdict(kind: FetchFailureClass, status: number, headers: Headers): string {
  if (kind === "transient") {
    return "the server failed twice in a row — a server-side, transient error, not a wrong URL";
  }
  if (kind === "rate-limited") {
    return "the rate limit is exhausted — the quota resets on its own, and an authenticated request has a separate, larger one";
  }
  if (status === 401 || headers.get("www-authenticate") !== null) {
    return "the server requires authentication — this tool sends no credentials";
  }
  if (status === 404) {
    return "not found — the path, ref or repository does not exist on that host";
  }
  if (status === 403) {
    return "refused — often bot protection, a region block, or a missing credential";
  }
  if (status === 422) {
    return "the server understood the request but rejected it as invalid — check the refs and parameters you sent";
  }
  return "the request was rejected";
}

/** The failure text: the status line the classifier reads, the verdict, the
 * headers that carry the reason, and the server's own words (#1079). */
function describeFetchFailure(
  requestUrl: string,
  reachedUrl: string,
  status: number,
  headers: Headers,
  body: string | null,
): string {
  const kind = fetchFailureClass(status, headers, body);
  const lines = [
    `HTTP ${status} for ${requestUrl}${kind === "http-status" ? "" : ` · ${kind}`}`,
    `verdict: ${fetchVerdict(kind, status, headers)}`,
  ];
  // A failure that happened after a redirect names the URL that failed: a
  // 404 on a hop is not the URL the model asked for.
  if (reachedUrl !== requestUrl) lines.push(`fetched: ${reachedUrl}`);
  const shown: string[] = [];
  for (const [name, value] of headers) {
    if (FETCH_ERROR_HEADER_NAMES.has(name) || FETCH_ERROR_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      shown.push(`${name}: ${value}`);
    }
  }
  if (shown.length > 0) lines.push(`headers: ${shown.join(" · ")}`);
  if (body !== null) {
    const excerpt = body.length > FETCH_ERROR_BODY_MAX ? `${body.slice(0, FETCH_ERROR_BODY_MAX)}\n… [truncated]` : body;
    lines.push(`body: ${excerpt.length > 0 ? excerpt : "(empty)"}`);
  } else {
    lines.push("body: (not readable)");
  }
  return lines.join("\n");
}

/** True when the operator explicitly allowed private-network fetches. */
const fetchAllowsPrivate = (): boolean =>
  ["1", "true", "yes"].includes((process.env.MOH_FETCH_ALLOW_PRIVATE ?? "").toLowerCase());

export interface PinnedResponse {
  status: number;
  headers: Headers;
  readBody(): Promise<string>;
  discard(): void;
}

const PINNED_REQUEST_TIMEOUT_MS = 30_000;

function responseHeaders(source: import("node:http").IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(source)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  return headers;
}

/** The optional decoder Fetch used to apply for us. `pipeline` owns
 * propagation from the IncomingMessage through this transform. */
function bodyDecoder(response: import("node:http").IncomingMessage) {
  switch (response.headers["content-encoding"]?.toLowerCase()) {
    case "gzip": return createGunzip();
    case "deflate": return createInflate();
    case "br": return createBrotliDecompress();
    default: return undefined;
  }
}

/**
 * #922: one HTTP(S) request to an already-verified address. Resolves at
 * headers, not body completion: redirect/error callers can discard the
 * stream immediately; successful callers explicitly consume it.
 *
 * The URL hostname remains the authority for Host and TLS SNI; `lookup`
 * supplies the verified address directly, so the socket never re-resolves
 * it. This deliberately avoids undici's Fetch wrapper: under Bun 1.2.19 +
 * undici 7.29.0 a pinned Response settled while body consumption
 * intermittently did not. Node's native request stream is deterministic.
 */
export function requestPinnedUrl(
  url: URL,
  address: { address: string; family: number },
  signal?: AbortSignal,
): Promise<PinnedResponse> {
  return new Promise((resolve, reject) => {
    let headersSettled = false;
    let bodySettled = false;
    let response: import("node:http").IncomingMessage | undefined;
    let rejectBody: ((reason?: unknown) => void) | undefined;
    let bodyError: unknown;

    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: unknown): void => {
      if (!headersSettled) {
        headersSettled = true;
        cleanup();
        reject(error);
      } else if (!bodySettled) {
        bodySettled = true;
        bodyError = error;
        cleanup();
        rejectBody?.(error);
      }
    };
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: "GET",
        lookup: (_host, options, callback) => {
          if (typeof options === "object" && options?.all) callback(null, [address]);
          else callback(null, address.address, address.family);
        },
        headers: { Host: url.host, "Accept-Encoding": "gzip, deflate, br" },
        servername: url.hostname,
      },
      (incoming) => {
        response = incoming;
        headersSettled = true;
        // Observe failures immediately, before the caller chooses readBody
        // or discard: a peer can reset in the header→consume gap.
        incoming.once("error", fail);
        incoming.once("aborted", () => fail(new Error("fetch response aborted")));
        incoming.once("close", () => {
          if (!incoming.complete) fail(new Error("fetch response closed before completion"));
        });
        const headers = responseHeaders(incoming.headers);
        let consumed = false;
        const consumeOnce = (): void => {
          if (consumed) throw new Error("fetch response body was already consumed or discarded");
          consumed = true;
        };
        resolve({
          status: incoming.statusCode ?? 0,
          headers,
          discard: () => {
            if (consumed) return;
            consumed = true;
            bodySettled = true;
            cleanup();
            incoming.destroy();
          },
          readBody: () => {
            consumeOnce();
            if (bodyError !== undefined) return Promise.reject(bodyError);
            return new Promise<string>((resolveBody, rejectBodyPromise) => {
              rejectBody = rejectBodyPromise;
              const chunks: Buffer[] = [];
              let received = 0;
              let truncated = false;
              const sink = new Writable({
                write(chunk: Buffer | string, _encoding, callback) {
                  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                  received += buf.byteLength;
                  if (received > FETCH_MAX_BODY_BYTES) {
                    // #1262 (decompression bomb): keep only the budgeted
                    // head and stop the flow — the peer cannot park memory
                    // or the turn on an unbounded decompressed body.
                    const head = buf.subarray(0, Math.max(0, FETCH_MAX_BODY_BYTES - (received - buf.byteLength)));
                    if (head.byteLength > 0) chunks.push(head);
                    truncated = true;
                    callback(new Error("fetch response body exceeded the read budget"));
                    return;
                  }
                  chunks.push(buf);
                  callback();
                },
              });
              const decoder = bodyDecoder(incoming);
              const flow = decoder ? pipeline(incoming, decoder, sink) : pipeline(incoming, sink);
              flow.then(() => {
                  if (bodySettled) return;
                  const body = Buffer.concat(chunks);
                  const declared = Number(incoming.headers["content-length"]);
                  if (!incoming.headers["content-encoding"] && Number.isFinite(declared) && declared >= 0 && body.byteLength !== declared) {
                    fail(new Error(`fetch response body truncated: expected ${declared} bytes, received ${body.byteLength}`));
                    return;
                  }
                  bodySettled = true;
                  cleanup();
                  resolveBody(body.toString("utf8"));
                })
                .catch((error) => {
                  if (!truncated) return fail(error); // a real transport failure
                  bodySettled = true;
                  cleanup();
                  resolveBody(Buffer.concat(chunks).toString("utf8") + `\n… [truncated after ${FETCH_MAX_BODY_BYTES} bytes]`);
                });
            });
          },
        });
      },
    );
    request.setTimeout(PINNED_REQUEST_TIMEOUT_MS, () => request.destroy(new Error("fetch request timed out")));
    const onAbort = (): void => {
      const error = new Error("fetch aborted");
      response?.destroy(error);
      request.destroy(error);
      fail(error);
    };
    request.on("error", fail);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    request.end();
  });
}

/**
 * SEC-05 + #697: scheme + host checks on one URL, ONE DNS resolution,
 * and a request pinned to the verified address. Closes the DNS-rebinding
 * TOCTOU: the legacy code resolved inside the check and let fetch
 * re-resolve independently at connect time. The single resolution result
 * feeds `requestPinnedUrl`'s lookup hook — every redirect hop resolves and
 * pins independently.
 *
 * Returns null when no pinning applies (numeric/private hosts under the
 * explicit `MOH_FETCH_ALLOW_PRIVATE=1` opt-out resolve normally).
 */
type FetchLookup = (host: string) => Promise<{ address: string; family: number }[]>;

/** Resolve and verify one URL once. The optional lookup seam makes the
 * DNS-rebinding invariant deterministic in tests; production uses
 * `node:dns/promises.lookup({ all: true })`. */
export async function resolveVerifiedUrl(
  rawUrl: string,
  lookupImpl?: FetchLookup,
): Promise<{ url: URL; address: { address: string; family: number } } | null> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`fetch: invalid URL: ${rawUrl}`);
  }
  // file:// and data:// would turn fetch into a local-file read primitive
  // that bypasses the read tool's root containment.
  // file:// and data:// would turn fetch into a local-file read primitive
  // that bypasses the read tool's root containment.
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`fetch: only http/https URLs are supported (got "${url.protocol}") — use the read tool for local files`);
  }
  if (fetchAllowsPrivate()) return null;
  const host = url.hostname;
  if (isPrivateHost(host)) {
    throw new Error(`fetch: private/loopback address "${host}" is blocked by default; set MOH_FETCH_ALLOW_PRIVATE=1 to allow it`);
  }
  if (isNumericHost(host)) return null;
  // The single resolution: verification and pinning share this answer.
  const resolver = lookupImpl ?? (async (hostname: string) => {
    const { lookup } = await import("node:dns/promises");
    return lookup(hostname, { all: true });
  });
  let addresses: { address: string; family: number }[];
  try {
    addresses = await resolver(host);
  } catch (error) {
    // Never let a failed verification fall through to global fetch: that
    // would re-resolve the hostname and reopen the #697 TOCTOU.
    throw new Error(`fetch: DNS lookup failed for "${host}": ${error instanceof Error ? error.message : String(error)}`);
  }
  if (addresses.length === 0) throw new Error(`fetch: DNS lookup returned no addresses for "${host}"`);
  const bad = addresses.find((a) => isPrivateHost(a.address));
  if (bad) {
    throw new Error(`fetch: "${host}" resolves to private address ${bad.address}; blocked by default (set MOH_FETCH_ALLOW_PRIVATE=1 to allow)`);
  }
  return { url, address: addresses[0]! };
}

/** A bare IPv4/IPv6 address literal needs no DNS and no pinning. */
function isNumericHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "");
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":");
}

/** One fetch with the optional verified address; always manual-redirect. */
async function doFetch(
  url: URL,
  pin: { address: { address: string; family: number } } | null,
  signal: AbortSignal,
): Promise<PinnedResponse> {
  if (pin) return requestPinnedUrl(url, pin.address, signal);
  const response = await globalThis.fetch(url, { signal, redirect: "manual" });
  return {
    status: response.status,
    headers: response.headers,
    // Same byte budget as the pinned transport (#1262): `response.text()`
    // would buffer the whole decompressed body before anyone truncates it.
    readBody: async () => {
      const reader = response.body?.getReader();
      if (!reader) return "";
      const chunks: Buffer[] = [];
      let received = 0;
      let truncated = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = FETCH_MAX_BODY_BYTES - received;
        if (value.byteLength > remaining) {
          if (remaining > 0) chunks.push(Buffer.from(value.subarray(0, remaining)));
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(Buffer.from(value));
        received += value.byteLength;
      }
      return Buffer.concat(chunks).toString("utf8") + (truncated ? `\n… [truncated after ${FETCH_MAX_BODY_BYTES} bytes]` : "");
    },
    discard: () => {
      response.body?.cancel().catch(() => {});
    },
  };
}


/** SEC-05: scheme + literal-host checks on one URL (throws on violation).
 * DNS resolution lives in resolveVerifiedUrl (#697) — one resolution per
 * URL, shared by verification and the pinned connection. */
function assertFetchable(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`fetch: invalid URL: ${rawUrl}`);
  }
  // file:// and data:// would turn fetch into a local-file read primitive
  // that bypasses the read tool's root containment.
  // file:// and data:// would turn fetch into a local-file read primitive
  // that bypasses the read tool's root containment.
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`fetch: only http/https URLs are supported (got "${url.protocol}") — use the read tool for local files`);
  }
  if (fetchAllowsPrivate()) return url;
  const host = url.hostname;
  if (isPrivateHost(host)) {
    throw new Error(`fetch: private/loopback address "${host}" is blocked by default; set MOH_FETCH_ALLOW_PRIVATE=1 to allow it`);
  }
  return url;
}

interface FetchTransportDeps {
  lookup?: FetchLookup;
  requestPinned?: typeof requestPinnedUrl;
}

/** The complete fetch algorithm behind the tool, with only the two
 * security-sensitive effects injectable for hermetic integration tests. */
export async function fetchUrlText(
  args: z.infer<typeof fetchSchema>,
  signal: AbortSignal,
  deps: FetchTransportDeps = {},
): Promise<string> {
  const resolveUrl = (raw: string) => resolveVerifiedUrl(raw, deps.lookup);
  const requestPinned = deps.requestPinned ?? requestPinnedUrl;
  const fetchHop = async (url: URL, pin: Awaited<ReturnType<typeof resolveVerifiedUrl>>): Promise<PinnedResponse> => {
    if (pin) return requestPinned(url, pin.address, signal);
    return doFetch(url, null, signal);
  };
  // #1079: one retry on a transient answer — a 5xx status (after honoring
  // `Retry-After`, capped) or a transport error. Never on a 4xx (a 404 does
  // not change its mind), never on a cancelled turn, never a third dial:
  // the retry's own outcome is final.
  const dial = async (url: URL, pin: Awaited<ReturnType<typeof resolveVerifiedUrl>>): Promise<PinnedResponse> => {
    let retryDelay = FETCH_RETRY_DELAY_MS;
    try {
      const first = await fetchHop(url, pin);
      if (!isTransientStatus(first.status)) return first;
      retryDelay = retryDelayMs(first.headers);
      first.discard();
    } catch (error) {
      if (signal.aborted || !isRetryableTransportError(error)) throw error;
    }
    await sleepUntilRetry(retryDelay, signal);
    try {
      return await fetchHop(url, pin);
    } catch (error) {
      if (signal.aborted) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`fetch: transient network failure after 2 attempts: ${detail}`);
    }
  };

  // #697: one DNS resolution per URL — the same answer both verifies the
  // host and pins the dial; every redirect hop re-checks and re-pins.
  let pin = await resolveUrl(args.url);
  let url = assertFetchable(args.url);
  let res = await dial(url, pin);
  for (let hop = 0; hop < FETCH_MAX_REDIRECTS && [301, 302, 303, 307, 308].includes(res.status); hop++) {
    const location = res.headers.get("location");
    if (!location) break;
    res.discard();
    const next = new URL(location, url).toString();
    // #1262 (redirect downgrade): an https origin never follows a hop to
    // plain http — the redirect must not walk the traffic out of TLS.
    if (url.protocol === "https:" && next.startsWith("http:")) {
      throw new Error(`fetch: refusing https to http redirect downgrade: ${next}`);
    }
    pin = await resolveUrl(next);
    url = assertFetchable(next);
    res = await dial(url, pin);
  }
  if ([301, 302, 303, 307, 308].includes(res.status)) {
    res.discard();
    throw new Error(`fetch: too many redirects (> ${FETCH_MAX_REDIRECTS}) for ${args.url}`);
  }
  if (res.status < 200 || res.status >= 300) {
    // #1079: the body (bounded) and the reason headers are the difference
    // between a model that adapts and one that re-dials blindly until it
    // reaches for `curl`.
    let body: string | null = null;
    try {
      // One byte past the cap, so the truncation marker is honest.
      body = (await res.readBody()).slice(0, FETCH_ERROR_BODY_MAX + 1);
    } catch {
      res.discard();
    }
    throw new Error(describeFetchFailure(args.url, url.toString(), res.status, res.headers, body));
  }
  return truncate((await res.readBody()).slice(0, args.maxLength ?? MAX_OUTPUT));
}

const fetchTool: Tool<z.infer<typeof fetchSchema>> = {
  name: "fetch",
  description:
    "Fetch an http/https URL and return the response body as text. " +
    "For local files use the read tool — fetch is for the network only. " +
    "Private/loopback targets are blocked unless MOH_FETCH_ALLOW_PRIVATE=1 is set. " +
    "Connections are pinned to the DNS-verified address (#697): a rebinding host cannot " +
    "pass verification as public and connect as private. " +
    "Redirects are followed up to 10 hops, a transient 5xx or network failure is retried once, " +
    "and a non-2xx error carries the server's status, headers and body so you can tell a quota wall from a wrong URL.",
  inputSchema: fetchSchema,
  execute(args, ctx) {
    return fetchUrlText(args, ctx.signal);
  },
};

const todoStatuses = ["pending", "in_progress", "done"] as const;
const statusMark: Record<(typeof todoStatuses)[number], string> = {
  pending: "[ ]",
  in_progress: "[~]",
  done: "[x]",
};

const todoSchema = z.object({
  todos: z.array(
    z.object({
      content: z.string().min(1),
      status: z.enum(todoStatuses),
      activeForm: z.string().optional(),
    }),
  ),
});
const todo: Tool<z.infer<typeof todoSchema>> = {
  name: "todo",
  description: "Replace the session task list with a new state.",
  inputSchema: todoSchema,
  execute(args) {
    return args.todos.map((t) => `${statusMark[t.status]} ${t.content}`).join("\n");
  },
};

/**
 * The read-only `git` built-in tool (T7, #1165): the referent of the
 * `tool:git` whole-tool grant (ADR-0067). A read allow-list, nothing else:
 * an extension asks the host for repository *reads* without holding the
 * shell, and the model may call the same tool under the ordinary gate.
 * Every inspection subcommand is allowed verbatim; anything that mutates,
 * moves history, or relocates the repository (`-C`, `--git-dir`) is a typed
 * refusal before any spawn — whole-tool grant, never argv sub-scoping, so
 * the tool itself is where read-only is enforced. Non-zero exit is a failed
 * tool_result carrying stderr; outside a repository git's own wording is
 * the failure — callers treat an off-repo read as a no-op, never a crash.
 *
 * The filter scans the full argv, not just the pre-subcommand segment
 * (#1257): options whose value is a file git writes (`--output[=]`,
 * `--output-indicator-*`) or reads (`config --file[=]`, `--blob[=]`) are
 * refused anywhere they appear, and transient-config / exec options in the
 * leading global-flag segment (`-c`, `--config-env*`, `--exec-path`,
 * `--super-prefix`) are refused because their values can execute commands
 * or point git at attacker-chosen code (#1261).
 */
const GIT_READ_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "branch",
  "remote",
  "describe",
  "config",
]);
/**
 * Global flags that would point git somewhere the session is not. The
 * exact-match set covers the space-separated form (`-C /tmp`), the
 * `=`-prefixed checks the attached form (`--git-dir=/tmp`); the `-C`
 * attached form (`-C/tmp`) is caught by the /^-C./ test below, the same
 * class as the fixed `-ckey=value` attached form (#1261).
 */
const GIT_RELOCATING_FLAGS = new Set(["-C", "--git-dir", "--work-tree"]);
/** Leading global flags whose values execute commands or choose code (#1261). */
const GIT_EXEC_FLAGS = new Set(["-c", "--config-env", "--exec-path", "--super-prefix"]);
/**
 * Options whose value is a file git writes out or reads in (#1257). The
 * refusal is deliberately over-broad: `--file`/`-f`/`--blob` are config-only
 * today, but they are rejected regardless of subcommand so a future
 * allow-listed subcommand cannot quietly gain a file path. `--output` and
 * `--output-indicator-*` (diff/log family) round out the write side.
 */
const GIT_PATH_FLAGS = new Set(["--output", "--output-indicator-new", "--output-indicator-old", "--output-indicator-context", "--file", "-f", "--blob"]);

function gitRejects(option: string): string | undefined {
  if (GIT_RELOCATING_FLAGS.has(option) || option.startsWith("--git-dir=") || option.startsWith("--work-tree=")) {
    return `git: not allowed: "${option}" relocates the repository; this tool reads the session's project root only`;
  }
  const [name] = option.split("=", 1);
  if (GIT_RELOCATING_FLAGS.has(name) || (!name.startsWith("--") && /^-C./.test(name))) {
    return `git: not allowed: "${name}" relocates the repository; this tool reads the session's project root only`;
  }
  if (GIT_EXEC_FLAGS.has(name) || (!name.startsWith("--") && /^-c./.test(name))) {
    return `git: not allowed: "${name}" sets transient config or redirects git's execution; this tool only runs plain repository reads`;
  }
  if (GIT_PATH_FLAGS.has(name)) {
    return `git: read-only tool: "${name}" writes to or reads an arbitrary file; this tool captures output and reads the repository only`;
  }
  return undefined;
}

const gitSchema = z.object({
  args: z.array(z.string()).min(1).describe("Git arguments; the subcommand must be a read-only one."),
  /** Optional working directory for the read; must stay inside the session
   * root — a per-call cwd is how a caller reads a subdirectory's state. */
  cwd: z.string().optional(),
});
const gitTool: Tool<z.infer<typeof gitSchema>> = {
  name: "git",
  description:
    "Run a read-only git command in the project root and capture its output. " +
    "Inspection subcommands only (status, diff, log, show, rev-parse, ls-files, branch, remote, describe, config reads); " +
    "mutating commands (add, commit, push, checkout, reset, clean, …) are refused. " +
    "Options that execute commands (-c, --exec-path, --super-prefix) or write/read files (--output=, config --file=) are refused wherever they appear.",
  inputSchema: gitSchema,
  execute(args, toolCtx) {
    const a = args.args;
    // #1165: the per-call cwd, when given, must stay inside the session
    // root — a read elsewhere is a different question the tool never
    // answers. Containment follows the real filesystem (resolvedInRoot,
    // symlink-aware), the repo's one convention for path containment.
    // #1522: the root itself is a valid cwd — `resolvedInRoot` refuses it
    // (a path tool never targets the root), but Jev passes the session's
    // own root (an auto-lane worktree included) on every read.
    let cwd = toolCtx.cwd;
    if (args.cwd !== undefined) {
      const abs = isAbsolute(args.cwd) ? args.cwd : resolve(toolCtx.cwd, args.cwd);
      cwd = realpathish(abs) === realpathish(toolCtx.cwd) ? toolCtx.cwd : resolvedInRoot(args.cwd, toolCtx.cwd);
    }
    let i = 0;
    while (i < a.length && (a[i]!.startsWith("-") || a[i]!.includes("="))) {
      const refusal = gitRejects(a[i]!);
      if (refusal !== undefined) throw new Error(refusal);
      i += 1;
    }
    const sub = a[i];
    if (sub === undefined || !GIT_READ_SUBCOMMANDS.has(sub)) {
      throw new Error(`git: read-only tool: "${sub ?? ""}" is not an allowed subcommand (${[...GIT_READ_SUBCOMMANDS].sort().join(", ")})`);
    }
    // #1257: the scan covers the whole argv — write/read-path options are
    // refused after the subcommand too, before any spawn.
    for (let j = i + 1; j < a.length; j += 1) {
      const refusal = gitRejects(a[j]!);
      if (refusal !== undefined) throw new Error(refusal);
    }
    if (sub === "config") {
      // `config --get/--list <key>` reads; any bare `key value` tail writes.
      const rest = a.slice(i + 1).filter((t) => !t.startsWith("-"));
      if (rest.length > 1) throw new Error("git: read-only tool: config writes are not allowed (use `config --get/--list <key>`)");
    }
    const out = gitSync(cwd, a, { dir: "cwd", stderr: "pipe" });
    if (out.exitCode !== 0) {
      const err = out.stderr.trim();
      throw new Error(`git exited with code ${out.exitCode}${err ? `: ${err}` : ""}`);
    }
    const text = out.stdout;
    // #1262 (config exfil): `config --list` (and `--get` of a secret-shaped
    // key) lifts stored credentials into tool output. The same pass every
    // persisted event goes through masks them here too — read-only stays
    // read-only for secrets as well.
    if (sub === "config") return redactString(text);
    return text;
  },
};

const askUserQuestionSchema = z.object({
  question: z.string().min(1),
  header: z.string().min(1),
  options: z
    .array(
      z.object({
        label: z.string().min(1),
        description: z.string(),
        preview: z.string().optional(),
      }),
    )
    .min(2)
    .max(4),
  multiSelect: z.boolean().optional(),
  // Optional by contract (suggested is purely visual): GLM-class models
  // routinely omit it and a hard failure here costs a full retry round —
  // observed twice in a row in production (sessions a1dfb4c8/9695c69c).
  suggested: z.string().min(1).optional(),
});

/**
 * #731: tolerate the two observed model mistakes instead of failing the
 * whole ask_user call (~80 validation failures in production): a header
 * over 12 characters is trimmed to the 12-char budget, and a `suggested`
 * that does not exactly match an option label is snapped to a
 * case-insensitive/prefix match when unambiguous, dropped otherwise.
 * Both are purely visual fields — normalizing them is strictly better
 * than a failed round trip. Applied in execute (not a schema transform —
 * JSON Schema cannot represent transforms).
 */
function tolerantAskUserQuestions(questions: Array<z.infer<typeof askUserQuestionSchema>>) {
  return questions.map((q) => {
    let header = q.header;
    if (header.length > 12) {
      const trimmed = header.trim();
      if (trimmed.length > 0) header = trimmed.slice(0, 12);
    }
    let suggested = q.suggested;
    if (suggested !== undefined) {
      const labels = q.options.map((o) => o.label);
      if (!labels.includes(suggested)) {
        const lower = suggested.toLowerCase();
        const matches = labels.filter(
          (l) => l.toLowerCase() === lower || l.toLowerCase().startsWith(lower) || lower.startsWith(l.toLowerCase()),
        );
        if (matches.length === 1) suggested = matches[0]!;
        else if (matches.length === 0 && labels.length === 1) suggested = labels[0]!;
        else suggested = undefined;
      }
    }
    return { ...q, header, suggested, ...(suggested !== undefined ? {} : { suggested: undefined }) };
  });
}

const askUserSchema = z
  .object({ questions: z.array(askUserQuestionSchema).min(1).max(4) })
  .superRefine((args, ctx) => {
    const seenQuestions = new Set<string>();
    for (const q of args.questions) {
      if (seenQuestions.has(q.question)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["questions"],
          message: `duplicate question text: "${q.question}"`,
        });
      }
      seenQuestions.add(q.question);
      const labels = new Set(q.options.map((o) => o.label));
      if (labels.size !== q.options.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["questions"],
          message: `option labels must be unique within a question ("${q.question}")`,
        });
      }
    }
  });

/** Rejects a settled-but-invalid answer with a precise message (#68:
 * never silently substitute a default). */
function askUserAnswerError(detail: string): never {
  throw new Error(`ask_user: ${detail}`);
}

/** Normalizes one answer against its question: validates labels and the
 * single/multi shape, and produces the result's answer line. */
function askUserAnswerLine(question: AskUserQuestion, answer: AskUserAnswer): string {
  const offered = new Set(question.options.map((o) => o.label));
  const labels = answer.labels ?? [];
  if (labels.some((l) => !offered.has(l))) {
    askUserAnswerError(
      `answer for "${question.question}" includes a label that was not offered (${labels.filter((l) => !offered.has(l)).join(", ")})`,
    );
  }
  if (!question.multiSelect && labels.length > 1) {
    askUserAnswerError(`answer for "${question.question}" carries multiple labels but the question is single-select`);
  }
  if (question.multiSelect && labels.length === 0 && answer.other === undefined) {
    askUserAnswerError(`answer for "${question.question}" carries neither a selection nor "Other" text`);
  }
  if (!question.multiSelect && labels.length > 0 && answer.other !== undefined) {
    askUserAnswerError(`answer for "${question.question}" combines a choice with "Other" text in single-select mode`);
  }
  const parts: string[] = [];
  if (labels.length > 0) parts.push(labels.join(", "));
  if (answer.other !== undefined) parts.push(`Other: ${answer.other}`);
  if (parts.length === 0) askUserAnswerError(`answer for "${question.question}" is empty`);
  // #414: the chosen option's preview is echoed to the model — it saw the
  // box only on the user's screen, so the selection carries its content.
  const previews = labels
    .map((label) => question.options.find((o) => o.label === label)?.preview)
    .filter((p): p is string => p !== undefined);
  return previews.length > 0 ? `${parts.join(" + ")}\n${previews.join("\n---\n")}` : parts.join(" + ");
}

/** The settled result of one ask_user set (ADR-0019): question → answer
 * lines, or an explicit "cancelled" when the user aborted the set. */
function formatAskUserSetResult(
  questions: AskUserQuestion[],
  result: AskUserSetResult,
): string {
  if (result.cancelled) return "cancelled";
  const { answers } = result;
  if (answers.length !== questions.length) {
    askUserAnswerError(`expected ${questions.length} answers, got ${answers.length}`);
  }
  return questions
    .map((q, i) => `${q.question}: ${askUserAnswerLine(q, answers[i]!)}`)
    .join("\n");
}

const askUser: Tool<z.infer<typeof askUserSchema>> = {
  name: "ask_user",
  interactive: true,
  description:
    "Ask the user 1–4 questions in one round. Each question has full text (unique in the set), a required short header (≤12 chars, a chip label shown ABOVE the question — never repeat the header or the keybinding inside the question text), 2–4 options (label + short description, optional preview), optional multiSelect, and an optional `suggested` — the recommended option label, purely visual. The user may answer with an option, options (multiSelect), or free text ('Other'). How many questions per round is your decision; prefer fewer. Prefer this over asking in plain chat when a decision has clear alternatives.",
  inputSchema: askUserSchema,
  async execute(args, ctx) {
    if (!ctx.askUser) {
      throw new Error(
        "ask_user: no interactive user is attached (headless mode). " +
          "Proceed without asking — rephrase or make the decision yourself.",
      );
    }
    // #731: normalization lives here (not in a schema transform) — JSON
    // Schema cannot represent transforms, and the provider-facing schema
    // must stay expressible.
    const result = await ctx.askUser({ questions: tolerantAskUserQuestions(args.questions) });
    return formatAskUserSetResult(args.questions, result);
  },
};

export interface BuiltinToolsOptions {
  /** Root for secure, per-session bash capture directories. */
  ledgerRoot?: string;
  /** #304 test seam: minimum duration for a run to count as expensive
   * (default 10s). Tests inject a small value so the capture/re-run
   * paths run against sub-second fake suites. */
  rerunMinMs?: number;
  /** #774 / ADR-0029: moh.json `browser` section. Absent or
   * `enabled: false` → the tool is not registered at all (zero-config
   * silence). When enabled but the toolchain is missing, the tool is
   * still not registered and `diagnostics` carries the install hint. */
  browser?: { enabled?: boolean; headless?: boolean; allowedHosts?: string[] };
  /** #777: project root for `upload` containment (default process.cwd()). */
  browserRoot?: string;
  /**
   * #777: consent seam for the browser's per-occurrence asks. Used for
   * an out-of-root upload source (never persistable) and a required
   * download (name + size). Absent → out-of-root uploads are refused
   * and downloads stay blocked (no silent writes). Wired by from-config
   * to the session's permission consent; the TUI renders the question.
   */
  browserAsk?: (question: { kind: "out_of_root_upload" | "download"; path?: string; filename?: string; size?: number }) =>
    | Promise<boolean>
    | boolean;
  /** Out-param: why the browser tool is absent (toolchain missing), for
   * the session-start diagnostic. Always null when enabled is falsy. */
  diagnostics?: string[];
  /** Out-param: the live browser session, present only when the tool
   * registered. The caller disposes it with the session (#774). */
  browserSession?: BrowserSession;
}

export function builtinTools(options: BuiltinToolsOptions = {}): Record<string, Tool> {
  const readLedger = new Map<string, ServedRead>();
  const runLedger = createRunLedger(options.ledgerRoot);
  const all: Tool[] = [bashTool(runLedger, options.rerunMinMs), readTool(readLedger), write, edit, glob, grep, fetchTool, todo, gitTool, askUser, docsTool];
  // #774 / ADR-0029: the browser tool registers only when explicitly
  // enabled. A missing toolchain is a visible diagnostic, never a turn
  // error and never a session failure — the other tools stay untouched.
  if (options.browser?.enabled) {
    const home = options.ledgerRoot ? dirname(dirname(options.ledgerRoot)) : undefined;
    // #935: one project root for the whole browser seam — the project's
    // own `node_modules` wins resolution, and the same cwd picks the
    // profile/download slug.
    const cwd = options.browserRoot ?? process.cwd();
    const headless = options.browser.headless ?? true;
    const availability = browserAvailability({ cwd, home, headless });
    if (availability.available) {
      const session = new BrowserSession({ home, cwd, headless });
      all.push(
        browserTool({
          session,
          allowedHosts: options.browser.allowedHosts,
          describeElement: (ref) => session.describeElement(ref),
          root: options.browserRoot,
          // #777: per-occurrence asks ride the session's consent seam.
          askOutOfRoot: options.browserAsk
            ? (path) => options.browserAsk!({ kind: "out_of_root_upload", path })
            : undefined,
          askDownload: options.browserAsk
            ? async (info) => ((await options.browserAsk!({ kind: "download", ...info })) ? "allow" : "deny")
            : undefined,
        }),
      );
      // Session-lifecycle seam: the caller (from-config) reads it to reap
      // the browser at session dispose.
      (options as { browserSession?: BrowserSession }).browserSession = session;
    } else {
      // #935: the reason is the diagnosis the clients frame for their own
      // surface (the event type already says which tool is missing); the
      // actionable setup sentence travels with it.
      (options.diagnostics ??= []).push(availability.reason);
    }
  }
  return Object.fromEntries(all.map((t) => [t.name, t as Tool]));
}
