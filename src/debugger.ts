// The Jupyter debugger protocol (#18): JupyterLab's visual debugger sends
// DAP requests as debug_request messages and listens for DAP events on
// debug_event. For CDP targets (Node, Deno) this translates them to V8's
// Debugger domain on the target's existing session.
//
// Cells are named as JupyterLab names them, tmpFilePrefix + murmur2(code,
// hashSeed) + tmpFileSuffix (src/murmur2.ts), and evaluated with that name
// as their //# sourceURL, so breakpoints bind and frames point at the cell.
// Lines go through the cell's source map (src/sourcemap.ts), since esbuild
// rewrites TypeScript.

import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { type CdpParams, isRecord, isRemoteObject, type RemoteObject } from "./cdp.ts";
import { murmur2 } from "./murmur2.ts";
import type { LineMap } from "./sourcemap.ts";
import { type CellTransformOptions, SETTLE, transformCellWithLines, YIELD } from "./transform.ts";

/** What the debugger needs from a CDP target: its session, with the Debugger domain. */
export interface DebugChannel {
  send(method: string, params?: CdpParams): Promise<CdpParams>;
  on(method: string, listener: (params: CdpParams) => void): void;
  /** The execution context cells run in. */
  readonly contextId: number;
  /** Enumerable globals the runtime had before any cell ran. */
  readonly baselineGlobals: ReadonlySet<string>;
  /** Runs a call of the kernel's own with pausing on exceptions held off (#307). */
  withoutPausing?<T>(call: () => Promise<T>): Promise<T>;
}

export type DapMessage = { [key: string]: unknown };

/** ipykernel's seed, so a kernel switch doesn't move JupyterLab's breakpoints. */
export const HASH_SEED = 0xc70f6907;
export const THREAD_ID = 1;

const EXCEPTION_FILTERS = [
  { filter: "caught", label: "Caught Exceptions", default: false },
  { filter: "uncaught", label: "Uncaught Exceptions", default: false },
];

/** URLs of the runtime's built-in modules: Deno's `ext:`, Node's `node:`. */
const RUNTIME_SCRIPTS = ["^ext:", "^node:"];
const RUNTIME_SCRIPT = /^(ext|node):/;

/** Bindings the kernel itself installs, hidden from the variable views. */
const KERNEL_GLOBALS = new Set(["__cdpk", "__cdpk_send", "jupyter", "prompt", "confirm"]);

const SCOPE_NAMES: { [type: string]: string } = {
  local: "Locals",
  block: "Block",
  closure: "Closure",
  catch: "Catch",
  with: "With",
  script: "Script",
  module: "Module",
  eval: "Eval",
  global: "Globals",
};

interface CallFrame {
  callFrameId: string;
  functionName: string;
  location: { scriptId: string; lineNumber: number; columnNumber?: number };
  scopeChain: { type: string; object: RemoteObject; name?: string }[];
}


/**
 * CDPK_DEBUG_TRACE=1 logs every debug request, reply and event to stderr
 * (the Jupyter server's log), for diagnosing a frontend.
 */
function trace(kind: string, ...parts: unknown[]): void {
  if (process.env.CDPK_DEBUG_TRACE !== "1") return;
  const text = parts.map((p) => JSON.stringify(p)).join(" -> ");
  process.stderr.write(`[cdp-kernel debugger] ${kind} ${text.length > 600 ? `${text.slice(0, 600)}…` : text}\n`);
}

function isCallFrame(value: unknown): value is CallFrame {
  return isRecord(value) && typeof value.callFrameId === "string" && typeof value.functionName === "string" &&
    isRecord(value.location) && typeof value.location.scriptId === "string" &&
    typeof value.location.lineNumber === "number" && Array.isArray(value.scopeChain) &&
    value.scopeChain.every((scope) => isRecord(scope) && typeof scope.type === "string" && isRemoteObject(scope.object));
}

/**
 * Whether `dir` is a directory, not a symlink, owned by this user and
 * closed to others. Windows has no uids; its tmpdir() is per-user.
 */
function isOwnPrivateDir(dir: string): boolean {
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) return false;
  if (process.getuid === undefined) return true;
  return stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
}

type RefKind = "frame" | "inspector" | "eval";

interface RefEntry {
  objectId: string;
  kind: RefKind;
  objectGroup?: string;
  globals?: boolean;
  scope?: boolean;
  evaluateName?: string;
}

interface VariableSummary {
  value: string;
  type: string;
  collectionKind?: string;
  expandable: boolean;
  indexedVariables?: number;
  namedVariables?: number;
}

interface SlicedItem extends VariableSummary {
  name: string;
  entryKind?: string;
  evaluateName?: string;
  refIndex?: number;
}

interface SlicePayload {
  total: number;
  totalMatched: number;
  truncated?: boolean;
  items: SlicedItem[];
}

const MAX_EVAL_GROUPS = 32;
const DESCRIBE_FN = "function () { return typeof globalThis.__cdpk?.describeVariable === 'function' ? globalThis.__cdpk.describeVariable(this) : null; }";
const SLICE_FN = "function (opts) { return typeof globalThis.__cdpk?.sliceVariable === 'function' ? globalThis.__cdpk.sliceVariable(this, opts) : null; }";

/** A DAP value string for a CDP RemoteObject. */
export function describeRemote(object: RemoteObject): string {
  if (object.type === "string") return JSON.stringify(object.value);
  if (object.unserializableValue !== undefined) return object.unserializableValue;
  if (object.description !== undefined) return object.description;
  if (object.type === "undefined") return "undefined";
  return JSON.stringify(object.value) ?? String(object.value);
}

function typeOf(object: RemoteObject): string {
  return object.className ?? object.subtype ?? object.type;
}

export class Debugger {
  readonly prefix: string;
  readonly suffix = ".ts";
  #channel: DebugChannel | null = null;
  #started = false;
  #seq = 0;
  /** Breakpoint lines (1-based, as the frontend set them) by cell path. */
  readonly #breakpoints = new Map<string, number[]>();
  /** The CDP breakpoint ids set for a path, to replace them. */
  readonly #cdpBreakpoints = new Map<string, string[]>();
  /** Each cell's code and line map, by path. */
  readonly #cells = new Map<string, { code: string; lines: LineMap | null }>();
  readonly #scripts = new Map<string, string>(); // scriptId -> url
  #frames: CallFrame[] = [];
  #stopped = false;
  #refs = new Map<number, RefEntry>();
  #nextRef = 1;
  #inspectorGroup: string | null = null;
  #inspectorGroupSeq = 0;
  #evalGroups: string[] = [];
  #evalGroupSeq = 0;
  #pauseOnExceptions: "none" | "uncaught" | "all" = "none";
  /** Called at the next pause; see #unlessPaused. */
  readonly #pauseWaiters: (() => void)[] = [];
  readonly #emit: (event: DapMessage) => void;
  readonly #transformOptions: () => CellTransformOptions;
  #cleanupRegistered = false;

  constructor(emit: (event: DapMessage) => void, transformOptions: () => CellTransformOptions = () => ({})) {
    this.#emit = emit;
    this.#transformOptions = transformOptions;
    this.prefix = join(tmpdir(), `cdp-kernel_${process.pid}`) + sep;
  }

  get started(): boolean {
    return this.#started && this.#channel !== null;
  }

  get stopped(): boolean {
    return this.#stopped;
  }

  /** A cell's path, as JupyterLab computes it for the same code. */
  pathFor(code: string): string {
    return `${this.prefix}${murmur2(code, HASH_SEED)}${this.suffix}`;
  }

  /**
   * The target to debug: called with each target the kernel launches. A
   * restarted target gets the session's breakpoints again.
   */
  async attachTarget(channel: DebugChannel | null): Promise<void> {
    this.#channel = channel;
    this.#scripts.clear();
    this.#resetStop();
    this.#refs.clear();
    this.#inspectorGroup = null;
    this.#evalGroups = [];
    if (!channel) return;
    channel.on("Debugger.scriptParsed", (p) => {
      if (typeof p.scriptId === "string" && typeof p.url === "string") this.#scripts.set(p.scriptId, p.url);
    });
    channel.on("Debugger.paused", (p) => this.#onPaused(p));
    channel.on("Debugger.resumed", () => {
      if (!this.#stopped) return;
      this.#resetStop();
      this.#event("continued", { threadId: THREAD_ID, allThreadsContinued: true });
    });
    if (this.#started) await this.#enable();
  }

  /**
   * The script for a cell while debugging: transformed with its line map
   * kept, and named for its path. `source` is what actually runs (the cell,
   * or the cell wrapped as an object literal); the path comes from `code`,
   * the cell as the frontend sent it.
   */
  cellScript(code: string, source: string): string {
    const path = this.pathFor(code);
    const { script, lines } = transformCellWithLines(source, this.#transformOptions());
    this.#cells.set(path, { code, lines });
    this.#writeCell(path, code);
    return `${script}\n//# sourceURL=${path}`;
  }

  async handle(request: DapMessage): Promise<DapMessage> {
    const command = String(request.command ?? "");
    const args = isRecord(request.arguments) ? request.arguments : {};
    let response: DapMessage;
    try {
      const body = await this.#dispatch(command, args);
      response = { type: "response", seq: ++this.#seq, request_seq: request.seq, command, success: true, body };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      response = { type: "response", seq: ++this.#seq, request_seq: request.seq, command, success: false, message, body: {} };
    }
    trace("request", { command, arguments: args }, response);
    return response;
  }

  // --- requests -------------------------------------------------------------

  async #dispatch(command: string, args: CdpParams): Promise<CdpParams> {
    switch (command) {
      case "debugInfo":
        return this.#debugInfo();
      case "initialize":
        return {
          supportsConfigurationDoneRequest: true,
          supportsEvaluateForHovers: true,
          supportsSetVariable: false,
          supportsModulesRequest: false,
          supportsVariablePaging: true,
          supportsVariableFilter: true,
          supportsVariableSort: true,
          supportsPureEvaluate: true,
          exceptionBreakpointFilters: EXCEPTION_FILTERS,
        };
      case "attach":
        this.#started = true;
        if (this.#channel) await this.#enable();
        this.#event("initialized", {});
        return {};
      case "configurationDone":
        return {};
      case "disconnect":
        await this.#disable();
        return {};
      case "dumpCell": {
        const code = String(args.code ?? "");
        const path = this.pathFor(code);
        if (!this.#cells.has(path)) this.#cells.set(path, { code, lines: null });
        this.#writeCell(path, code);
        return { sourcePath: path };
      }
      case "setBreakpoints":
        return await this.#setBreakpoints(args);
      case "setExceptionBreakpoints": {
        const filters = Array.isArray(args.filters) ? args.filters.map(String) : [];
        this.#pauseOnExceptions = filters.includes("caught") ? "all" : filters.includes("uncaught") ? "uncaught" : "none";
        if (this.started) await this.#channel?.send("Debugger.setPauseOnExceptions", { state: this.#pauseOnExceptions });
        return {};
      }
      case "threads":
        return { threads: [{ id: THREAD_ID, name: "Main Thread" }] };
      // JupyterLab asks while restoring state, whatever the capability says,
      // and treats a failure as fatal: its debugger button stays disabled.
      case "modules":
        return { modules: [], totalModules: 0 };
      case "stackTrace":
        return this.#stackTrace();
      case "scopes":
        return this.#scopes(Number(args.frameId));
      case "variables":
        return await this.#variables(args);
      case "inspectVariables":
        return { variables: await this.#globals() };
      case "richInspectVariables":
        return await this.#richInspect(String(args.variableName ?? ""), args.frameId);
      case "evaluate":
        return await this.#evaluate(
          String(args.expression ?? ""),
          args.frameId,
          typeof args.context === "string" ? args.context : undefined,
          args.readOnly === true,
        );
      case "source":
        return this.#source(args);
      case "continue":
        await this.#command("Debugger.resume");
        return { allThreadsContinued: true };
      case "next":
        await this.#command("Debugger.stepOver");
        return {};
      case "stepIn":
        await this.#command("Debugger.stepInto");
        return {};
      case "stepOut":
        await this.#command("Debugger.stepOut");
        return {};
      case "pause":
        await this.#command("Debugger.pause");
        return {};
      default:
        throw new Error(`unsupported debug command: ${command}`);
    }
  }

  #debugInfo(): CdpParams {
    return {
      isStarted: this.#started,
      hashMethod: "Murmur2",
      hashSeed: HASH_SEED,
      tmpFilePrefix: this.prefix,
      tmpFileSuffix: this.suffix,
      breakpoints: [...this.#breakpoints].map(([source, lines]) => ({ source, breakpoints: lines.map((line) => ({ line })) })),
      stoppedThreads: this.#stopped ? [THREAD_ID] : [],
      richRendering: true,
      supportsVariablePaging: true,
      supportsVariableFilter: true,
      supportsVariableSort: true,
      supportsPureEvaluate: true,
      exceptionPaths: ["JavaScript Exceptions"],
      copyToGlobals: false,
    };
  }

  async #enable(): Promise<void> {
    const channel = this.#channel;
    if (!channel) return;
    await channel.send("Debugger.enable");
    // Stepping doesn't enter the runtime's own code (#380).
    await channel.send("Debugger.setBlackboxPatterns", { patterns: RUNTIME_SCRIPTS });
    await channel.send("Debugger.setPauseOnExceptions", { state: this.#pauseOnExceptions });
    this.#cdpBreakpoints.clear();
    for (const path of this.#breakpoints.keys()) await this.#applyBreakpoints(path);
  }

  async #disable(): Promise<void> {
    const channel = this.#channel;
    this.#started = false;
    this.#breakpoints.clear();
    if (channel) {
      for (const ids of this.#cdpBreakpoints.values()) {
        for (const breakpointId of ids) await channel.send("Debugger.removeBreakpoint", { breakpointId }).catch(() => {});
      }
      if (this.#stopped) await channel.send("Debugger.resume").catch(() => {});
      await channel.send("Debugger.disable").catch(() => {});
    }
    this.#cdpBreakpoints.clear();
    this.#resetStop();
  }

  async #setBreakpoints(args: CdpParams): Promise<CdpParams> {
    const source = isRecord(args.source) ? args.source : {};
    const path = String(source.path ?? "");
    const requested = Array.isArray(args.breakpoints) ? args.breakpoints : [];
    const lines = requested.map((b) => Number(isRecord(b) ? b.line : NaN)).filter((n) => Number.isInteger(n) && n > 0);
    if (lines.length > 0) this.#breakpoints.set(path, lines);
    else this.#breakpoints.delete(path);
    if (this.started) await this.#applyBreakpoints(path);
    return { breakpoints: lines.map((line) => ({ verified: true, line, source: { path } })) };
  }

  /** The cell's line map, from its code if it hasn't run yet. */
  #linesFor(path: string): LineMap | null {
    const cell = this.#cells.get(path);
    if (!cell) return null;
    if (cell.lines === null) {
      try {
        cell.lines = transformCellWithLines(cell.code, this.#transformOptions()).lines;
      } catch {
        return null; // a syntax error: the cell won't run anyway
      }
    }
    return cell.lines;
  }

  async #applyBreakpoints(path: string): Promise<void> {
    const channel = this.#channel;
    if (!channel) return;
    for (const breakpointId of this.#cdpBreakpoints.get(path) ?? []) {
      await channel.send("Debugger.removeBreakpoint", { breakpointId }).catch(() => {});
    }
    const ids: string[] = [];
    const lines = this.#linesFor(path);
    for (const line of this.#breakpoints.get(path) ?? []) {
      // A cell not seen yet keeps its line numbers.
      const lineNumber = lines ? lines.toGenerated(line - 1) : line - 1;
      if (lineNumber === null) continue;
      const res = await channel.send("Debugger.setBreakpointByUrl", { url: path, lineNumber });
      if (typeof res.breakpointId === "string") ids.push(res.breakpointId);
    }
    this.#cdpBreakpoints.set(path, ids);
  }

  async #command(method: string): Promise<void> {
    if (!this.#channel) throw new Error("no target to debug");
    await this.#channel.send(method);
  }

  // --- stopped state ----------------------------------------------------------

  #onPaused(params: CdpParams): void {
    const hit = Array.isArray(params.hitBreakpoints) && params.hitBreakpoints.length > 0;
    const exception = params.reason === "exception" || params.reason === "promiseRejection";
    if (exception && !hit && this.#inRuntime(params.callFrames)) {
      // Thrown in the runtime's own code, as Chrome's ignore list treats it.
      // Deno's lazy node:process setup throws and catches one there, which
      // blackboxing doesn't always skip, and it held the cell (#380). The
      // cell still sees an error that reaches it.
      void this.#channel?.send("Debugger.resume").catch(() => {});
      return;
    }
    this.#frames = Array.isArray(params.callFrames) ? params.callFrames.filter(isCallFrame) : [];
    this.#stopped = true;
    for (const notify of this.#pauseWaiters.splice(0)) notify();
    this.#clearFrameRefs();
    const reason = hit
      ? "breakpoint"
      : exception
      ? "exception"
      : params.reason === "other"
      ? "step"
      : String(params.reason ?? "pause");
    this.#event("stopped", { reason, threadId: THREAD_ID, allThreadsStopped: true });
  }

  /** Whether the top frame is the runtime's own code. */
  #inRuntime(callFrames: unknown): boolean {
    const top = Array.isArray(callFrames) ? callFrames[0] : undefined;
    if (!isRecord(top) || !isRecord(top.location)) return false;
    const url = this.#scripts.get(String(top.location.scriptId)) ?? (typeof top.url === "string" ? top.url : "");
    return RUNTIME_SCRIPT.test(url);
  }

  #resetStop(): void {
    this.#stopped = false;
    this.#frames = [];
    this.#clearFrameRefs();
  }

  #clearFrameRefs(): void {
    for (const [ref, entry] of this.#refs) {
      if (entry.kind === "frame") this.#refs.delete(ref);
    }
  }

  #releaseObjectGroup(objectGroup: string): void {
    for (const [ref, entry] of this.#refs) {
      if (entry.objectGroup === objectGroup) this.#refs.delete(ref);
    }
    void this.#channel?.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
  }

  #trackEvalGroup(objectGroup: string): void {
    this.#evalGroups.push(objectGroup);
    while (this.#evalGroups.length > MAX_EVAL_GROUPS) {
      const oldest = this.#evalGroups.shift();
      if (oldest) this.#releaseObjectGroup(oldest);
    }
  }

  /** Cells, and the user's own files; not the runtime's or the kernel's. */
  #userFrame(url: string): boolean {
    if (url.startsWith(this.prefix)) return true;
    if (!url.startsWith("file:")) return false;
    return !/\/runtime\/[^/]+\.mjs$/.test(url) && !url.includes("/node_modules/");
  }

  #stackTrace(): CdpParams {
    const stackFrames = this.#frames.flatMap((frame, id) => {
      const url = this.#scripts.get(frame.location.scriptId) ?? "";
      if (!this.#userFrame(url)) return [];
      const lines = url.startsWith(this.prefix) ? this.#linesFor(url) : null;
      const line = (lines ? lines.toOriginal(frame.location.lineNumber) : frame.location.lineNumber) + 1;
      const path = url.startsWith("file:") ? fileURLToPath(url) : url;
      return [{ id, name: frame.functionName || "<cell>", line, column: (frame.location.columnNumber ?? 0) + 1, source: { path } }];
    });
    return { stackFrames, totalFrames: stackFrames.length };
  }

  #ref(
    objectId: string,
    kind: RefKind,
    options: { objectGroup?: string; globals?: boolean; scope?: boolean; evaluateName?: string } = {},
  ): number {
    const ref = this.#nextRef++;
    this.#refs.set(ref, { objectId, kind, ...options });
    return ref;
  }

  #scopes(frameId: number): CdpParams {
    const frame = this.#frames[frameId];
    if (!frame) throw new Error(`no frame ${frameId}`);
    const scopes = frame.scopeChain.filter((s) => s.object.objectId).map((s) => ({
      name: SCOPE_NAMES[s.type] ?? s.type,
      variablesReference: this.#ref(s.object.objectId ?? "", "frame", {
        globals: s.type === "global",
        scope: true,
      }),
      expensive: s.type === "global",
    }));
    return { scopes };
  }

  #fallbackSummary(value: RemoteObject): VariableSummary {
    const expandable = value.objectId !== undefined && (value.type === "object" || value.type === "function");
    if (value.subtype === "null") {
      return { value: "null", type: "null", collectionKind: "primitive", expandable: false };
    }
    return {
      value: describeRemote(value),
      type: typeOf(value),
      ...(expandable ? {} : { collectionKind: "primitive" }),
      expandable,
    };
  }

  async #describeRemoteValue(value: RemoteObject, guardPause: boolean): Promise<VariableSummary | null> {
    if (value.subtype === "proxy") {
      return {
        value: value.type === "function" || value.className === "Function" ? "Proxy(function)" : "Proxy",
        type: "Proxy",
        collectionKind: "object",
        expandable: false,
      };
    }
    if (!value.objectId || (value.type !== "object" && value.type !== "function")) {
      return this.#fallbackSummary(value);
    }
    const channel = this.#channel;
    if (!channel) return this.#fallbackSummary(value);
    const call = this.#withoutPausing(() =>
      channel.send("Runtime.callFunctionOn", {
        objectId: value.objectId,
        functionDeclaration: DESCRIBE_FN,
        returnByValue: true,
        silent: true,
      })
    );
    const res = guardPause ? await this.#unlessPaused(call) : await call.catch(() => null);
    if (res === null) return guardPause ? null : this.#fallbackSummary(value);
    const raw = (res.result as RemoteObject | undefined)?.value;
    if (typeof raw === "string") {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed) && typeof parsed.value === "string" && typeof parsed.type === "string") {
          return {
            value: parsed.value,
            type: parsed.type,
            ...(typeof parsed.collectionKind === "string" ? { collectionKind: parsed.collectionKind } : {}),
            expandable: parsed.expandable === true,
            ...(typeof parsed.indexedVariables === "number" ? { indexedVariables: parsed.indexedVariables } : {}),
            ...(typeof parsed.namedVariables === "number" ? { namedVariables: parsed.namedVariables } : {}),
          };
        }
      } catch {
        // Fall back to basic RemoteObject description.
      }
    }
    return this.#fallbackSummary(value);
  }

  async #variableFromRemote(
    name: string,
    value: RemoteObject,
    kind: RefKind,
    objectGroup: string | undefined,
    evaluateName: string | undefined,
    guardPause: boolean,
  ): Promise<CdpParams | null> {
    const summary = await this.#describeRemoteValue(value, guardPause);
    if (summary === null) return null;
    let variablesReference = 0;
    if (summary.expandable && value.objectId) {
      variablesReference = this.#ref(value.objectId, kind, { objectGroup, evaluateName });
    } else if (value.objectId && objectGroup) {
      void this.#channel?.send("Runtime.releaseObject", { objectId: value.objectId }).catch(() => {});
    }
    return {
      name,
      value: summary.value,
      type: summary.type,
      variablesReference,
      ...(summary.indexedVariables !== undefined ? { indexedVariables: summary.indexedVariables } : {}),
      ...(summary.namedVariables !== undefined ? { namedVariables: summary.namedVariables } : {}),
      ...(evaluateName !== undefined ? { evaluateName } : {}),
      ...(summary.collectionKind !== undefined ? { collectionKind: summary.collectionKind } : {}),
    };
  }

  async #variables(args: CdpParams): Promise<CdpParams> {
    const reference = Number(args.variablesReference);
    const entry = this.#refs.get(reference);
    if (!entry || !this.#channel) return { variables: [] };
    if (entry.scope) return await this.#variablesFromScope(entry, args);
    const sliced = await this.#variablesViaSlice(entry, args);
    if (sliced !== null) return sliced;
    return await this.#variablesFromScope(entry, args);
  }

  async #variablesViaSlice(entry: RefEntry, args: CdpParams): Promise<CdpParams | null> {
    const channel = this.#channel;
    if (!channel) return null;
    const opts: CdpParams = {};
    if (args.filter === "indexed" || args.filter === "named") opts.filter = args.filter;
    if (typeof args.start === "number" && Number.isFinite(args.start)) opts.start = args.start;
    if (typeof args.count === "number" && Number.isFinite(args.count)) opts.count = args.count;
    if (typeof args.query === "string" && args.query.trim()) opts.query = args.query;
    if (args.sortBy === "natural" || args.sortBy === "key" || args.sortBy === "value") opts.sortBy = args.sortBy;
    if (args.sortDir === "asc" || args.sortDir === "desc") opts.sortDir = args.sortDir;
    if (entry.evaluateName) opts.evaluateName = entry.evaluateName;

    const callParams: CdpParams = {
      objectId: entry.objectId,
      functionDeclaration: SLICE_FN,
      arguments: [{ value: opts }],
      silent: true,
    };
    if (entry.objectGroup) callParams.objectGroup = entry.objectGroup;

    let res: CdpParams;
    try {
      res = await this.#withoutPausing(() => channel.send("Runtime.callFunctionOn", callParams));
    } catch {
      return null;
    }
    if (isRecord(res.exceptionDetails) || !isRemoteObject(res.result) || !res.result.objectId) return null;

    const wrapperId = res.result.objectId;
    let refsId: string | undefined;
    try {
      const wrapperProps = await channel.send("Runtime.getProperties", { objectId: wrapperId, ownProperties: true });
      const props = Array.isArray(wrapperProps.result) ? wrapperProps.result as { name: string; value?: RemoteObject }[] : [];
      const metaRaw = props.find((p) => p.name === "metaJson")?.value?.value;
      if (typeof metaRaw !== "string") return null;
      const meta = JSON.parse(metaRaw) as SlicePayload;
      if (!isRecord(meta) || !Array.isArray(meta.items)) return null;

      const refObjectIds = new Map<number, string>();
      const needsRefs = meta.items.some((it) => typeof it.refIndex === "number" && it.refIndex >= 0);
      refsId = props.find((p) => p.name === "refs")?.value?.objectId;
      if (needsRefs && refsId) {
        const refProps = await channel.send("Runtime.getProperties", { objectId: refsId, ownProperties: true });
        const list = Array.isArray(refProps.result) ? refProps.result as { name: string; value?: RemoteObject }[] : [];
        for (const p of list) {
          const idx = Number(p.name);
          if (Number.isInteger(idx) && idx >= 0 && p.value?.objectId) {
            refObjectIds.set(idx, p.value.objectId);
          }
        }
      }

      const variables: CdpParams[] = meta.items.map((item) => {
        const refObjId = typeof item.refIndex === "number" && item.refIndex >= 0 ? refObjectIds.get(item.refIndex) : undefined;
        const variablesReference = item.expandable && refObjId
          ? this.#ref(refObjId, entry.kind, { objectGroup: entry.objectGroup, evaluateName: item.evaluateName })
          : 0;
        return {
          name: item.name,
          value: item.value,
          type: item.type,
          variablesReference,
          ...(item.indexedVariables !== undefined ? { indexedVariables: item.indexedVariables } : {}),
          ...(item.namedVariables !== undefined ? { namedVariables: item.namedVariables } : {}),
          ...(item.evaluateName !== undefined ? { evaluateName: item.evaluateName } : {}),
          ...(item.collectionKind !== undefined ? { collectionKind: item.collectionKind } : {}),
          ...(item.entryKind !== undefined ? { entryKind: item.entryKind } : {}),
        };
      });
      return {
        variables,
        total: meta.total,
        totalMatched: meta.totalMatched,
        ...(meta.truncated ? { truncated: true } : {}),
      };
    } catch {
      return null;
    } finally {
      // Release the temporary wrapper and refs array; individual child objectIds
      // stay alive in entry.objectGroup until the group is released.
      void channel.send("Runtime.releaseObject", { objectId: wrapperId }).catch(() => {});
      if (refsId) void channel.send("Runtime.releaseObject", { objectId: refsId }).catch(() => {});
    }
  }

  async #variablesFromScope(entry: RefEntry, args: CdpParams): Promise<CdpParams> {
    const channel = this.#channel;
    if (!channel) return { variables: [] };
    if (args.filter === "indexed") return { variables: [], total: 0, totalMatched: 0 };
    const res = await channel.send("Runtime.getProperties", { objectId: entry.objectId, ownProperties: true });
    const props = Array.isArray(res.result) ? res.result as { name: string; value?: RemoteObject; enumerable?: boolean }[] : [];
    const filtered = props
      .filter((p) => p.value !== undefined)
      // The global object's own properties are mostly the runtime's builtins.
      .filter((p) => !entry.globals || (p.enumerable && !channel.baselineGlobals.has(p.name)))
      .filter((p) => !KERNEL_GLOBALS.has(p.name) && !p.name.startsWith("__cdpk"));
    const total = filtered.length;
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    let list = query
      ? filtered.filter((p) => {
        const val = p.value as RemoteObject;
        return p.name.toLowerCase().includes(query) || describeRemote(val).toLowerCase().includes(query) ||
          typeOf(val).toLowerCase().includes(query);
      })
      : filtered;
    const sortDir = args.sortDir === "desc" ? -1 : 1;
    if (args.sortBy === "key") {
      list = [...list].sort((a, b) => sortDir * a.name.localeCompare(b.name, undefined, { numeric: true }));
    } else if (args.sortBy === "value") {
      list = [...list].sort((a, b) =>
        sortDir * describeRemote(a.value as RemoteObject).localeCompare(describeRemote(b.value as RemoteObject), undefined, { numeric: true })
      );
    }
    const totalMatched = list.length;
    const start = typeof args.start === "number" && Number.isFinite(args.start) && args.start > 0 ? Math.floor(args.start) : 0;
    // Per DAP VariablesArguments.count, missing or 0 returns all variables.
    const count = typeof args.count === "number" && Number.isFinite(args.count) && args.count > 0 ? Math.min(Math.floor(args.count), 1000) : list.length;
    const page = list.slice(start, start + count);
    const variables: CdpParams[] = [];
    for (const p of page) {
      const evalName = entry.scope ? p.name : undefined;
      const v = await this.#variableFromRemote(p.name, p.value as RemoteObject, entry.kind, entry.objectGroup, evalName, false);
      if (v) variables.push(v);
    }
    return { variables, total, totalMatched };
  }

  /**
   * inspectVariables: what the cells have defined. Their top-level
   * declarations (replMode keeps them in the global lexical scope) and the
   * globals they added, each read with V8's side-effect check, so a getter
   * never runs (JupyterLab asks during every cell).
   */
  /**
   * A CDP call's result, or null if the target pauses first: a global
   * evaluation sent just before a breakpoint hits doesn't finish while the
   * target is paused, and the kernel's control requests are answered one at
   * a time, so it would hold up the stackTrace JupyterLab sends next.
   */
  #unlessPaused(call: Promise<CdpParams>): Promise<CdpParams | null> {
    if (this.#stopped) return Promise.resolve(null);
    const paused = new Promise<null>((resolve) => this.#pauseWaiters.push(() => resolve(null)));
    call.catch(() => {}); // settles after the pause, unwatched
    return Promise.race([call, paused]);
  }

  async #globals(): Promise<CdpParams[]> {
    const channel = this.#channel;
    // While paused, the frontend shows the frame's scopes instead.
    if (!channel || this.#stopped) return [];
    const lexical = await this.#unlessPaused(channel.send("Runtime.globalLexicalScopeNames", { executionContextId: channel.contextId }));
    const keys = await this.#unlessPaused(this.#withoutPausing(() =>
      channel.send("Runtime.evaluate", {
        expression: "Object.keys(globalThis)",
        contextId: channel.contextId,
        returnByValue: true,
        throwOnSideEffect: true,
        silent: true,
      })
    ));
    if (lexical === null || keys === null) return [];
    const added = Array.isArray((keys.result as RemoteObject | undefined)?.value)
      ? ((keys.result as RemoteObject).value as string[]).filter((n) => !channel.baselineGlobals.has(n))
      : [];
    const names = [...new Set([...(Array.isArray(lexical.names) ? lexical.names.map(String) : []), ...added])]
      .filter((n) => !KERNEL_GLOBALS.has(n) && !n.startsWith("__cdpk"));
    const group = `cdpk-inspector-${++this.#inspectorGroupSeq}`;
    const variables: CdpParams[] = [];
    try {
      for (const name of names) {
        const res = await this.#unlessPaused(this.#withoutPausing(() =>
          channel.send("Runtime.evaluate", {
            expression: name,
            contextId: channel.contextId,
            throwOnSideEffect: true,
            silent: true,
            objectGroup: group,
          })
        ));
        if (res === null) {
          this.#releaseObjectGroup(group);
          return [];
        }
        if (!res.exceptionDetails && isRemoteObject(res.result)) {
          const variable = await this.#variableFromRemote(name, res.result, "inspector", group, name, true);
          if (variable === null) {
            this.#releaseObjectGroup(group);
            return [];
          }
          variables.push(variable);
        }
      }
    } catch (err) {
      this.#releaseObjectGroup(group);
      throw err;
    }
    const previous = this.#inspectorGroup;
    this.#inspectorGroup = group;
    if (previous) this.#releaseObjectGroup(previous);
    return variables;
  }

  /** An expression's value: in a paused frame, or globally (side-effect free when pure). */
  async #valueOf(expression: string, frameId: unknown, pure: boolean, objectGroup?: string): Promise<RemoteObject> {
    const channel = this.#channel;
    if (!channel) throw new Error("no target to debug");
    // While paused, only a frame can evaluate: use the top one if none was named.
    const frame = typeof frameId === "number" ? this.#frames[frameId] : this.#stopped ? this.#frames[0] : undefined;
    // replMode (for the console's `await`) returns a promise the inspector
    // holds only weakly: YIELD and SETTLE close that window, as for cells
    // (#55, #329). A side-effect-free lookup can't await, so it uses a plain
    // evaluate.
    const groupParam = objectGroup ? { objectGroup } : {};
    const res = frame
      ? await channel.send("Debugger.evaluateOnCallFrame", {
        callFrameId: frame.callFrameId,
        expression,
        throwOnSideEffect: pure,
        ...(pure ? { silent: true } : {}),
        ...groupParam,
      })
      : pure
      ? await this.#withoutPausing(() =>
        channel.send("Runtime.evaluate", {
          expression,
          contextId: channel.contextId,
          throwOnSideEffect: true,
          silent: true,
          ...groupParam,
        })
      )
      : await this.#withoutPausing(() =>
        channel.send("Runtime.evaluate", {
          expression: YIELD + expression + SETTLE,
          contextId: channel.contextId,
          replMode: true,
          ...groupParam,
        })
      );
    if (isRecord(res.exceptionDetails)) {
      const exception = res.exceptionDetails.exception as RemoteObject | undefined;
      throw new Error(exception ? describeRemote(exception) : String(res.exceptionDetails.text ?? "evaluation failed"));
    }
    if (!isRemoteObject(res.result)) throw new Error("the target returned no value");
    return res.result;
  }

  async #evaluate(expression: string, frameId: unknown, context?: string, readOnly = false): Promise<CdpParams> {
    const pure = readOnly || context === "watch" || context === "hover";
    const inFrame = (typeof frameId === "number" ? this.#frames[frameId] : this.#stopped ? this.#frames[0] : undefined) !== undefined;
    const kind: RefKind = inFrame ? "frame" : "eval";
    const group = inFrame ? undefined : `cdpk-eval-${++this.#evalGroupSeq}`;
    const trimmed = expression.trim();
    const evalRoot = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[\d+\])*$/.test(trimmed) ? trimmed : `(${trimmed})`;
    try {
      const value = await this.#valueOf(expression, frameId, pure, group);
      const variable = await this.#variableFromRemote(expression, value, kind, group, evalRoot, false);
      if (!variable) throw new Error("evaluation unavailable");
      if (group) {
        if (Number(variable.variablesReference) > 0) this.#trackEvalGroup(group);
        else this.#releaseObjectGroup(group);
      }
      return {
        result: variable.value,
        type: variable.type,
        variablesReference: variable.variablesReference,
        ...(variable.indexedVariables !== undefined ? { indexedVariables: variable.indexedVariables } : {}),
        ...(variable.namedVariables !== undefined ? { namedVariables: variable.namedVariables } : {}),
        ...(variable.collectionKind !== undefined ? { collectionKind: variable.collectionKind } : {}),
      };
    } catch (err) {
      if (group) this.#releaseObjectGroup(group);
      throw err;
    }
  }

  /** The rich variable viewer: the value's MIME bundle, as a cell would display it. */
  async #richInspect(name: string, frameId: unknown): Promise<CdpParams> {
    const channel = this.#channel;
    if (!channel) throw new Error("no target to debug");
    const group = `cdpk-rich-${++this.#evalGroupSeq}`;
    try {
      const value = await this.#valueOf(name, frameId, true, group);
      const arg = value.objectId ? { objectId: value.objectId } : { value: value.value };
      // Synchronous: while the target is paused, no promise would settle.
      const res = await this.#withoutPausing(() =>
        channel.send("Runtime.callFunctionOn", {
          functionDeclaration: "function (v) { return globalThis.__cdpk.richBundle(v); }",
          arguments: [arg],
          executionContextId: channel.contextId,
          returnByValue: true,
          silent: true,
        })
      );
      const text = (res.result as RemoteObject | undefined)?.value;
      const data: unknown = typeof text === "string" ? JSON.parse(text) : {};
      return { data: isRecord(data) ? data : {}, metadata: {} };
    } finally {
      this.#releaseObjectGroup(group);
    }
  }

  #source(args: CdpParams): CdpParams {
    const source = isRecord(args.source) ? args.source : {};
    const path = String(source.path ?? "");
    const cell = this.#cells.get(path);
    if (cell) return { content: cell.code };
    try {
      return { content: readFileSync(path, "utf8") };
    } catch {
      throw new Error("source unavailable");
    }
  }

  #writeCell(path: string, code: string): void {
    try {
      mkdirSync(this.prefix, { recursive: true, mode: 0o700 });
      // The path is predictable (the frontend computes it too), so another
      // user could have made the directory first and planted symlinks in it:
      // write only into a directory that is ours and closed to others (#339).
      if (!isOwnPrivateDir(this.prefix)) return;
      if (!this.#cleanupRegistered) {
        // The files only serve this kernel's frontend: remove them with it.
        process.once("exit", () => {
          try {
            rmSync(this.prefix, { recursive: true, force: true });
          } catch {
            // Best effort; exiting matters more.
          }
        });
        this.#cleanupRegistered = true;
      }
      writeFileSync(path, code);
    } catch {
      // The frontend has the cell itself; the file is a convenience.
    }
  }

  /** The kernel's own evaluation, unpaused by exceptions; while stopped, nothing more pauses anyway. */
  #withoutPausing<T>(call: () => Promise<T>): Promise<T> {
    const channel = this.#channel;
    return channel?.withoutPausing && !this.#stopped ? channel.withoutPausing(call) : call();
  }

  #event(event: string, body: CdpParams): void {
    const message = { type: "event", seq: ++this.#seq, event, body };
    trace("event", message);
    this.#emit(message);
  }
}
