// Non-CDP variable inspection end to end (#559): KernelCore + BrowserTarget +
// runtime/evaluator.mjs + runtime/variables.mjs + runtime/display.mjs over an
// in-process WorkerLike executing cells in an isolated VM context.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createContext, runInContext } from "node:vm";
import { inspect } from "node:util";
import { KernelCore } from "../src/kernel-core.ts";
import { BrowserTarget, type WorkerLike } from "../src/browser/target.ts";
import { createHandler, type EvaluatorRequest, type EvaluatorShim } from "../runtime/evaluator.mjs";
import { createJupyter } from "../runtime/display.mjs";
import { inspectPath, resolvePath } from "../runtime/introspect.mjs";
import { FakeChannels } from "./fake-channels.ts";

type MessageListener = (event: { data: unknown }) => void;
type ErrorListener = (event: { message?: string }) => void;

/**
 * In-memory Worker running `runtime/evaluator.mjs` against a fresh `vm`
 * context so each target launch has isolated `globalThis` state.
 */
class EvaluatorWorker implements WorkerLike {
  #message: MessageListener[] = [];
  #error: ErrorListener[] = [];
  #handle: ReturnType<typeof createHandler> | null = null;
  #terminated = false;
  /** When true, ignores ping and holds eval/inspector ops (simulating a busy sync cell). */
  busy = false;
  /** Holds replies for the named op until released manually (for in-flight exit race tests). */
  holdOp: string | null = null;
  readonly heldReplies: (() => void)[] = [];
  readonly context: Record<string, unknown>;

  constructor(preloadGlobals: Record<string, unknown> = {}) {
    this.context = createContext({
      ...preloadGlobals,
      Map,
      Set,
      Uint8Array,
      Int32Array,
      Date,
      RegExp,
      Error,
      TypeError,
      Proxy,
      Symbol,
      Object,
      Array,
      JSON,
    });
    this.context.globalThis = this.context;
  }

  addEventListener(type: "message", listener: MessageListener): void;
  addEventListener(type: "error", listener: ErrorListener): void;
  addEventListener(type: "message" | "error", listener: MessageListener | ErrorListener): void {
    if (type === "message") this.#message.push(listener as MessageListener);
    else this.#error.push(listener as ErrorListener);
  }

  postMessage(message: unknown): void {
    if (this.#terminated) return;
    const req = message as EvaluatorRequest & { id: number };
    if (this.busy && req.op !== "info") return;
    queueMicrotask(async () => {
      try {
        if (req.op === "info") {
          const jupyter = createJupyter({
            inspect: (v) => inspect(v, { colors: false, depth: 4 }),
            base64: (b) => Buffer.from(b).toString("base64"),
            readFile: () => {
              throw new Error("no fs");
            },
            send: () => {},
            input: () => null,
          });
          const shim: EvaluatorShim = {
            broadcastResult: jupyter.broadcastResult,
            describeError: (v) => JSON.stringify({ name: "Error", message: String(v), stack: "" }),
            commDispatch: () => Promise.resolve(false),
            barrier: () => 0,
            inspectPath: (p, d) => inspectPath(p, { inspect: (v) => inspect(v, { depth: 2 }), detail: d, root: this.context }),
            resolvePath: (p) => resolvePath(p, this.context),
            richBundle(value: unknown) {
              const bundle = jupyter.formatNow(value);
              return JSON.stringify(
                typeof (bundle as { then?: unknown })?.then === "function"
                  ? { "text/plain": inspect(value, { colors: false, depth: 2 }) }
                  : bundle,
              );
            },
          };
          this.context.jupyter = jupyter.namespace;
          this.#handle = createHandler(shim, (code) => runInContext(code, this.context), {
            scope: this.context,
          });
          this.#emit({ kind: "reply", id: req.id, userAgent: "Chrome/141" });
          return;
        }
        if (!this.#handle) throw new Error("not initialized");
        const reply = await this.#handle(req);
        const send = () => this.#emit({ kind: "reply", id: req.id, ...reply });
        if (this.holdOp === req.op) this.heldReplies.push(send);
        else send();
      } catch (err) {
        this.#emit({ kind: "reply", id: req.id, failure: String((err as Error)?.stack ?? err) });
      }
    });
  }

  crash(): void {
    for (const listener of this.#error) listener({ message: "worker crashed" });
  }

  terminate(): void {
    this.#terminated = true;
  }

  #emit(data: unknown): void {
    if (this.#terminated) return;
    for (const listener of this.#message) listener({ data });
  }
}

function createKernel(
  options: { variableInspector?: boolean; preloadGlobals?: Record<string, unknown>; deferLaunch?: Promise<void> } = {},
) {
  const channels = new FakeChannels();
  let launches = 0;
  let currentWorker: EvaluatorWorker | null = null;
  const core = new KernelCore({
    runtime: "browser",
    version: "0.0.0-test",
    channels,
    typeStrip: "esbuild",
    variableInspector: options.variableInspector ?? true,
    launchTarget: async (events) => {
      if (options.deferLaunch) await options.deferLaunch;
      launches++;
      currentWorker = new EvaluatorWorker(options.preloadGlobals);
      return await BrowserTarget.launch(events, { createWorker: () => currentWorker!, base: "https://app.test/" });
    },
    log: () => {},
    exit: () => {},
  });
  void core.run();

  let dapSeq = 0;
  const debug = async (command: string, args: Record<string, unknown> = {}) => {
    const id = channels.push("control", "debug_request", {
      type: "request",
      seq: ++dapSeq,
      command,
      arguments: args,
    });
    return (await channels.replyOf("debug_reply", id)).content as Record<string, unknown>;
  };
  const execute = async (code: string) => {
    const id = channels.push("shell", "execute_request", {
      code,
      silent: false,
      store_history: true,
      allow_stdin: false,
      stop_on_error: true,
    });
    return (await channels.replyOf("execute_reply", id)).content as Record<string, unknown>;
  };
  const kernelInfo = async () => {
    const id = channels.push("shell", "kernel_info_request");
    return (await channels.replyOf("kernel_info_reply", id)).content as Record<string, unknown>;
  };
  return {
    channels,
    core,
    debug,
    execute,
    kernelInfo,
    get launches() {
      return launches;
    },
    get worker() {
      return currentWorker;
    },
  };
}

test("non-CDP KernelCore advertises variable_inspector with debugger:false and answers before target starts (#559)", async () => {
  let releaseLaunch!: () => void;
  const deferLaunch = new Promise<void>((resolve) => (releaseLaunch = resolve));
  const k = createKernel({ preloadGlobals: { preloadedGlobal: "hidden" }, deferLaunch });

  const info = await k.kernelInfo();
  assert.equal(info.debugger, false);
  assert.ok(Array.isArray(info.supported_features));
  assert.ok((info.supported_features as string[]).includes("variable_inspector"));
  assert.ok(!(info.supported_features as string[]).includes("debugger"));
  assert.equal(k.launches, 0, "kernel_info answers before target finishes launching");

  const dbgInfo = await k.debug("debugInfo");
  assert.equal(dbgInfo.success, true);
  const body = dbgInfo.body as Record<string, unknown>;
  assert.equal(body.isStarted, false);
  assert.equal(body.richRendering, true);
  assert.equal(body.supportsVariablePaging, true);
  assert.equal(body.supportsVariableFilter, true);
  assert.equal(body.supportsVariableSort, true);
  assert.equal(body.supportsPureEvaluate, false);
  assert.equal(k.launches, 0, "debugInfo answers before target finishes launching");

  const emptyVars = await k.debug("inspectVariables");
  assert.equal(emptyVars.success, true);
  assert.deepEqual((emptyVars.body as { variables: unknown[] }).variables, []);
  assert.equal(k.launches, 0, "inspectVariables before target is ready returns empty without blocking");

  for (const cmd of ["initialize", "attach", "setBreakpoints", "evaluate", "continue", "next", "pause", "stackTrace", "scopes"]) {
    const res = await k.debug(cmd, cmd === "evaluate" ? { expression: "1 + 1" } : {});
    assert.equal(res.success, false, `${cmd} must fail on non-CDP target`);
  }
  releaseLaunch();
});

test("KernelCore inspects user globals, pages/filters/sorts children, and formats rich bundles without side effects (#559)", async () => {
  const k = createKernel({ preloadGlobals: { devicePreload: { ok: true } } });

  const exec = await k.execute(`
    const score = 99;
    const rows = [
      { id: 1, name: "Ganymede" },
      { id: 2, name: "Europa" },
      { id: 3, name: "Io" },
    ];
    const index = new Map([["moon", { label: "Callisto", badge: jupyter.html\`<b>Callisto</b>\` }]]);
    const tbl = jupyter.table(rows);
    let sideEffects = 0;
    Object.defineProperty(globalThis, "secretGetter", {
      enumerable: true,
      configurable: true,
      get() { sideEffects++; return "boom"; },
    });
  `);
  assert.equal(exec.status, "ok");

  const listed = await k.debug("inspectVariables");
  assert.equal(listed.success, true);
  assert.equal("kind" in (listed.body as Record<string, unknown>), false, "transport kind stripped");
  assert.equal("id" in (listed.body as Record<string, unknown>), false, "transport id stripped");
  const vars = (listed.body as { variables: Record<string, unknown>[] }).variables;
  const byName = new Map(vars.map((v) => [String(v.name), v]));
  assert.ok(!byName.has("devicePreload"), "preload global excluded from user variables");
  assert.ok(!byName.has("jupyter"), "kernel global excluded");
  assert.equal(byName.get("score")?.value, "99");
  assert.equal(byName.get("rows")?.collectionKind, "array");
  assert.equal(byName.get("rows")?.indexedVariables, 3);
  assert.equal(byName.get("index")?.collectionKind, "map");
  assert.equal(byName.get("secretGetter")?.type, "getter");
  assert.equal(byName.get("secretGetter")?.variablesReference, 0);

  // Page + filter + sort on `rows`.
  const rowsRef = Number(byName.get("rows")?.variablesReference);
  assert.ok(rowsRef > 0);
  const filtered = await k.debug("variables", {
    variablesReference: rowsRef,
    query: "Io",
    start: 0,
    count: 10,
  });
  assert.equal(filtered.success, true);
  assert.equal("kind" in (filtered.body as Record<string, unknown>), false, "transport kind stripped");
  assert.equal("id" in (filtered.body as Record<string, unknown>), false, "transport id stripped");
  assert.equal((filtered.body as { total: number }).total, 3);
  assert.equal((filtered.body as { totalMatched: number }).totalMatched, 1);
  assert.equal(((filtered.body as { variables: { name: string }[] }).variables)[0].name, "2");

  // Drill into Map entry and verify richInspectVariables resolves `.get("moon").badge` and `tbl`.
  const mapHtml = await k.debug("richInspectVariables", { variableName: 'index.get("moon").badge' });
  assert.equal(mapHtml.success, true);
  assert.equal("kind" in (mapHtml.body as Record<string, unknown>), false, "transport kind stripped");
  assert.equal("id" in (mapHtml.body as Record<string, unknown>), false, "transport id stripped");
  assert.equal(((mapHtml.body as { data: Record<string, unknown> }).data)["text/html"], "<b>Callisto</b>");

  const tblRich = await k.debug("richInspectVariables", { variableName: "tbl" });
  assert.equal(tblRich.success, true);
  const tblData = (tblRich.body as { data: Record<string, unknown> }).data;
  assert.ok("application/vnd.dataresource+json" in tblData, "jupyter.table renders as DataResource");

  const getterRich = await k.debug("richInspectVariables", { variableName: "secretGetter" });
  assert.equal(getterRich.success, false);

  // Truncated flag propagates cleanly through createVariableInspector and KernelCore.
  await k.execute("const huge = new Array(200_005);");
  const withHuge = await k.debug("inspectVariables");
  const hugeRef = Number(
    (withHuge.body as { variables: { name: string; variablesReference: number }[] }).variables.find(
      (v) => v.name === "huge",
    )?.variablesReference,
  );
  const hugePage = await k.debug("variables", { variablesReference: hugeRef, query: "nope" });
  assert.equal(hugePage.success, true);
  assert.equal((hugePage.body as { truncated?: boolean }).truncated, true);

  // Confirm getter was never invoked across inspectVariables + richInspectVariables.
  const after = await k.debug("inspectVariables");
  const afterVars = (after.body as { variables: Record<string, unknown>[] }).variables;
  assert.equal(afterVars.find((v) => v.name === "sideEffects")?.value, "0");
});

test("variable references survive 3 sidebar refreshes and are invalidated on target restart (#559)", async () => {
  const k = createKernel();
  await k.execute("const bag = { a: 1, b: 2 };");

  const first = await k.debug("inspectVariables");
  const bagRef = Number((first.body as { variables: { name: string; variablesReference: number }[] }).variables.find((v) => v.name === "bag")?.variablesReference);
  assert.ok(bagRef > 0);

  // Survives 3 sidebar refreshes (total 4 snapshots in ring).
  await k.debug("inspectVariables");
  await k.debug("inspectVariables");
  await k.debug("inspectVariables");
  const stillAlive = await k.debug("variables", { variablesReference: bagRef });
  assert.equal(stillAlive.success, true);
  assert.equal(((stillAlive.body as { variables: unknown[] }).variables).length, 2);

  // Crash the worker and launch a fresh target with a different first variable.
  k.worker!.crash();
  await k.execute("const different = { z: 99 };");
  const fresh = await k.debug("inspectVariables");
  const freshRef = Number((fresh.body as { variables: { name: string; variablesReference: number }[] }).variables.find((v) => v.name === "different")?.variablesReference);
  assert.ok(freshRef > 0 && freshRef !== bagRef, "restarted target uses a distinct ref epoch");

  // Old ref from the dead target returns empty instead of colliding with the new target's ref 1.
  const stale = await k.debug("variables", { variablesReference: bagRef });
  assert.equal(stale.success, true);
  assert.deepEqual((stale.body as { variables: unknown[] }).variables, []);

  // New ref works normally.
  const live = await k.debug("variables", { variablesReference: freshRef });
  assert.equal(live.success, true);
  assert.equal(((live.body as { variables: { name: string }[] }).variables)[0].name, "z");
});

test("debug_request on a busy non-CDP target does not deadlock interrupt_request (#559)", async () => {
  const k = createKernel();
  await k.execute("const x = 1;");

  // Start a busy synchronous cell in flight so `#running > 0` and the worker stops answering ping/inspector ops.
  k.worker!.busy = true;
  const busyCellId = k.channels.push("shell", "execute_request", {
    code: "while (true) {}",
    silent: false,
    store_history: true,
    allow_stdin: false,
    stop_on_error: true,
  });
  while (!k.channels.published.some((m) => m.parentHeader.msg_id === busyCellId && m.header.msg_type === "execute_input")) {
    await new Promise((r) => setTimeout(r, 5));
  }

  const dbgMsgId = k.channels.push("control", "debug_request", {
    type: "request",
    seq: 1,
    command: "inspectVariables",
    arguments: {},
  });
  const intMsgId = k.channels.push("control", "interrupt_request");

  // interrupt_request must complete without waiting behind the stuck debug_request.
  const intReply = await Promise.race([
    k.channels.replyOf("interrupt_reply", intMsgId),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("interrupt_request deadlocked")), 2000)),
  ]);
  assert.equal((intReply.content as { status: string }).status, "ok");

  // Both the busy cell and the abandoned debug_request settle cleanly once interrupt terminates the worker.
  const dbgReply = await k.channels.replyOf("debug_reply", dbgMsgId);
  assert.equal((dbgReply.content as { success: boolean }).success, false);
  const execReply = await k.channels.replyOf("execute_reply", busyCellId);
  assert.equal((execReply.content as { status: string }).status, "error");
});

test("in-flight inspectVariables and variables replies resolved after target exit are dropped (#559)", async () => {
  const channels = new FakeChannels();
  let resolveInspect!: (value: Record<string, unknown>) => void;
  let resolveVariables!: (value: Record<string, unknown>) => void;
  let exitTarget!: (code: number | null) => void;
  const core = new KernelCore({
    runtime: "browser",
    version: "0.0.0-test",
    channels,
    typeStrip: "esbuild",
    variableInspector: true,
    launchTarget: async (events) => {
      exitTarget = (code) => events.exit(code);
      return {
        runtime: "browser",
        versions: { runtime: "", engine: "" },
        transform: (code) => code,
        evaluate: async () => ({ result: { type: "undefined" } }),
        interrupt: async () => {},
        flush: async () => {},
        broadcastResult: async () => {},
        format: async () => ({}),
        dispatchComm: async () => ({ handled: false }),
        describeError: async () => ({ name: "Error", message: "", stack: "" }),
        propertyNames: async () => [],
        lexicalNames: async () => [],
        inspect: async () => null,
        replyInput: () => {},
        kill: () => {},
        inspector: {
          inspectVariables: () => new Promise((resolve) => (resolveInspect = resolve)),
          variables: () => new Promise((resolve) => (resolveVariables = resolve)),
          richInspectVariables: async () => ({ data: {}, metadata: {} }),
        },
      };
    },
    log: () => {},
    exit: () => {},
  });
  void core.run();
  // Ensure target has launched.
  const execId = channels.push("shell", "execute_request", { code: "1", silent: false });
  await channels.replyOf("execute_reply", execId);

  const inspId = channels.push("control", "debug_request", {
    type: "request",
    seq: 1,
    command: "inspectVariables",
    arguments: {},
  });
  const varsId = channels.push("control", "debug_request", {
    type: "request",
    seq: 2,
    command: "variables",
    arguments: { variablesReference: 1 },
  });
  // Wait for both inspector promises to be in flight, then exit the target before resolving them.
  while (!resolveInspect || !resolveVariables) await new Promise((r) => setTimeout(r, 5));
  exitTarget(null);
  resolveInspect({ variables: [{ name: "stale", value: "1", type: "number", variablesReference: 1 }] });
  resolveVariables({ variables: [{ name: "child", value: "2", type: "number", variablesReference: 2 }], total: 1 });

  const inspReply = (await channels.replyOf("debug_reply", inspId)).content as { success: boolean; body: { variables: unknown[] } };
  const varsReply = (await channels.replyOf("debug_reply", varsId)).content as { success: boolean; body: { variables: unknown[] } };
  assert.equal(inspReply.success, true);
  assert.deepEqual(inspReply.body.variables, []);
  assert.equal(varsReply.success, true);
  assert.deepEqual(varsReply.body.variables, []);
});

test("KernelCore without variableInspector or debugger does not advertise variable_inspector", async () => {
  const k = createKernel({ variableInspector: false });
  const info = await k.kernelInfo();
  assert.equal(info.debugger, false);
  assert.ok(!(info.supported_features as string[]).includes("variable_inspector"));
  const dbgInfo = await k.debug("debugInfo");
  assert.equal(dbgInfo.success, false);
});
