// The browser target end to end: the kernel (src/browser/mod.ts) and its
// driver Worker, bundled by scripts/build-browser.mjs, in a headless
// browser, with a page standing in for the frontend. Skipped without
// Playwright. CDPK_BROWSER picks Playwright's engine: chromium (the
// default), webkit or firefox (#319).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../src/package.ts";

const ENGINES = ["chromium", "webkit", "firefox"] as const;
type Engine = typeof ENGINES[number];
type Playwright = Record<Engine, { launch(options?: object): Promise<Browser> }>;
type Browser = { newPage(): Promise<Page>; close(): Promise<void> };
type Page = {
  goto(url: string): Promise<unknown>;
  evaluate<T, A>(fn: (arg: A) => T | Promise<T>, arg: A): Promise<T>;
  waitForFunction(expression: string): Promise<unknown>;
};

let playwright: Playwright | null = null;
try {
  playwright = await import("playwright" as string) as Playwright;
} catch {
  // Not installed: skip.
}
const skip = playwright === null ? "needs the playwright package" : false;

const engine = (process.env.CDPK_BROWSER || "chromium") as Engine;
if (!ENGINES.includes(engine)) throw new Error(`CDPK_BROWSER must be one of ${ENGINES.join(", ")}, not ${engine}`);

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const PAGE = `<!doctype html><script type="module">
import { startBrowserKernel } from "./kernel.js";
const kernel = startBrowserKernel({
  createWorker: () => new Worker("./worker.js", { type: "module" }),
  cdn: location.origin + "/cdn/",
  // Specifiers the page serves itself, ahead of the CDN.
  modules: {
    "npm:vega@6": "./mapped-vega.mjs",
    // jupyter.sql's DuckDB files (SQL_MODULES), the eh pair only.
    "npm:@duckdb/duckdb-wasm@1.29.0": "./fake-duckdb.mjs",
    "npm:@duckdb/duckdb-wasm@1.29.0/dist/duckdb-eh.wasm": "./duckdb/eh.wasm",
    "npm:@duckdb/duckdb-wasm@1.29.0/dist/duckdb-browser-eh.worker.js": "./duckdb/eh.worker.js",
  },
  log: () => {},
  // A host page's own features (#384).
  preload: ["./broken.mjs", "./preload.mjs"],
  capabilities: { device: ["echo"] },
  // jupyter.params (#456).
  params: { counter: "2nd Ave" },
  host: async ({ method, params }, signal) => {
    if (method === "echo") return { echoed: params };
    if (method === "fail") throw Object.assign(new Error("nope"), { name: "DeviceError", code: "denied" });
    return new Promise((_, reject) => signal.addEventListener("abort", () => {
      globalThis.aborted = (globalThis.aborted ?? 0) + 1;
      reject(new Error("aborted"));
    }));
  },
});
globalThis.kernel = kernel;
const seen = [];
globalThis.seen = seen;
kernel.onMessage((channel, msg) => seen.push({ channel, msg }));
function header(msg_type) {
  return { msg_id: crypto.randomUUID(), msg_type, session: "page", username: "test", date: new Date().toISOString(), version: "5.3" };
}
// Sends a request; resolves with every message about it once the kernel is idle again.
globalThis.request = (channel, msgType, content) => {
  const h = header(msgType);
  kernel.send(channel, { header: h, parent_header: {}, metadata: {}, content });
  return new Promise((resolve) => {
    const poll = () => {
      const mine = seen.filter((m) => m.msg.parent_header.msg_id === h.msg_id);
      const idle = mine.some((m) => m.msg.header.msg_type === "status" && m.msg.content.execution_state === "idle");
      if (idle) resolve(mine.map((m) => ({ channel: m.channel, type: m.msg.header.msg_type, content: m.msg.content })));
      else setTimeout(poll, 10);
    };
    poll();
  });
};
globalThis.execute = (code) => request("shell", "execute_request", { code, silent: false, store_history: true, allow_stdin: false, stop_on_error: true });
globalThis.ready = true;
</script>`;

const PRELOAD = `export default function ({ host, jupyter }) {
  globalThis.device = {
    echo: (value) => host.request("echo", value),
    fail: () => host.request("fail", null),
    wait: (signal) => host.request("wait", null, { signal }),
    events: [],
    hasJupyter: typeof jupyter.display === "function",
  };
  host.onEvent((event, value) => globalThis.device.events.push([event, value]));
}`;

// The eh worker for the fake DuckDB; served only once a test adds it.
const DUCKDB_WORKER = { type: "text/javascript", body: "onmessage = (e) => postMessage({ id: e.data.id });" };

const FILES: Record<string, { type: string; body: string }> = {
  "/preload.mjs": { type: "text/javascript", body: PRELOAD },
  "/broken.mjs": { type: "text/javascript", body: "throw new Error('broken preload');" },
  "/local.mjs": { type: "text/javascript", body: "export const where = 'local';" },
  "/mapped-vega.mjs": { type: "text/javascript", body: "export const where = 'mapped';" },
  // Stops at selectBundle and reports what it was given; with
  // globalThis.duckdbWorker set, starts the page's eh worker, with an
  // AsyncDuckDB that, like duckdb-wasm's, drops its pending requests
  // unsettled when the worker reports an error.
  "/fake-duckdb.mjs": {
    type: "text/javascript",
    body: `export const getJsDelivrBundles = () => ({
  mvp: { mainModule: "https://cdn.example/mvp.wasm", mainWorker: "https://cdn.example/mvp.js" },
  eh: { mainModule: "https://cdn.example/eh.wasm", mainWorker: "https://cdn.example/eh.js" },
});
export const selectBundle = async (bundles) => {
  if (globalThis.duckdbWorker) return { ...bundles.eh, pthreadWorker: null };
  throw new Error("bundles " + JSON.stringify(bundles));
};
export class VoidLogger {}
export class AsyncDuckDB {
  constructor(logger, worker) {
    this.worker = worker;
    this.pending = new Map();
    this.next = 0;
    worker.addEventListener("message", (e) => this.pending.get(e.data.id)?.(e.data));
    worker.addEventListener("error", () => this.pending.clear());
  }
  call(type) {
    const id = this.next++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.worker.postMessage({ id, type });
    });
  }
  async instantiate() { await this.call("instantiate"); }
  async connect() {
    await this.call("connect");
    const batch = { schema: { fields: [{ name: "x", type: "Int32" }] }, numRows: 1, getChildAt: () => ({ get: () => 1 }) };
    return { send: async () => [batch], close: async () => {} };
  }
  async terminate() { this.worker.terminate(); }
}`,
  },
  "/cdn/left-pad@1": { type: "text/javascript", body: "export default (s, n) => String(s).padStart(n);" },
};

async function serve(dir: string): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const file = FILES[path];
    if (path === "/") {
      res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
    } else if (file) {
      res.writeHead(200, { "content-type": file.type }).end(file.body);
    } else if (/^\/(?:kernel|worker)\.js$/.test(path)) {
      res.writeHead(200, { "content-type": "text/javascript" }).end(readFileSync(join(dir, path)));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` };
}

type Reply = { channel: string; type: string; content: Record<string, unknown> };

async function open(t: { after(fn: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-browser-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(process.execPath, [join(ROOT, "scripts/build-browser.mjs"), dir], { cwd: ROOT, stdio: "pipe" });
  const { server, url } = await serve(dir);
  t.after(() => server.close());
  const browser = await playwright![engine].launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(url);
  await page.waitForFunction("globalThis.ready === true");
  const execute = (code: string) => page.evaluate((c) => (globalThis as unknown as { execute(c: string): Promise<Reply[]> }).execute(c), code);
  const request = (channel: string, type: string, content: object) =>
    page.evaluate(([ch, ty, co]) =>
      (globalThis as unknown as { request(a: unknown, b: unknown, c: unknown): Promise<Reply[]> }).request(ch, ty, co), [channel, type, content] as const);
  const evaluate = <T>(expression: string) => page.evaluate((e) => (0, eval)(e) as T, expression);
  return { execute, request, evaluate };
}

const of = (replies: Reply[], type: string) => replies.filter((r) => r.type === type).map((r) => r.content);
const text = (replies: Reply[], name: string) => of(replies, "stream").filter((c) => c.name === name).map((c) => c.text).join("");
const result = (replies: Reply[]) => (of(replies, "execute_result")[0]?.data as Record<string, string> | undefined)?.["text/plain"];

test("cells run in a browser Worker, with types stripped and state kept", { skip }, async (t) => {
  const { execute, request } = await open(t);

  const info = of(await request("shell", "kernel_info_request", {}), "kernel_info_reply")[0];
  assert.equal(info.implementation, "cdp-kernel");
  assert.equal((info.language_info as { name: string }).name, "typescript");
  assert.equal(info.debugger, false);
  assert.ok((info.supported_features as string[]).includes("variable_inspector"));

  const dbgInfo = of(await request("control", "debug_request", { type: "request", seq: 1, command: "debugInfo", arguments: {} }), "debug_reply")[0];
  assert.equal(dbgInfo.success, true);
  assert.equal((dbgInfo.body as Record<string, unknown>).supportsVariablePaging, true);
  assert.equal((dbgInfo.body as Record<string, unknown>).supportsPureEvaluate, false);

  const attach = of(await request("control", "debug_request", { type: "request", seq: 2, command: "attach", arguments: {} }), "debug_reply")[0];
  assert.equal(attach.success, false);

  let r = await execute("const x: number = 2;\nx * 21");
  assert.equal(of(r, "execute_reply")[0].status, "ok");
  assert.equal(result(r), "42");

  r = await execute("x + 1");
  assert.equal(result(r), "3");

  // The `params` option reaches the cell (#456).
  assert.equal(result(await execute("jupyter.params.counter")), "'2nd Ave'");
  // jupyter.version and jupyter.runtime (#531).
  assert.equal(result(await execute("jupyter.version")), `'${VERSION}'`);
  assert.equal(result(await execute("JSON.stringify(jupyter.runtime)")), `'{"name":"browser","version":""}'`);
  assert.equal(result(await execute("Object.isFrozen(jupyter.runtime)")), "true");
  assert.match(String(of(r, "execute_reply")[0].execution_count), /^2$/);

  r = await execute(`console.log("hi", { a: [1, "b"] }); console.error("oops")`);
  assert.equal(text(r, "stdout"), "hi { a: [ 1, 'b' ] }\n");
  assert.equal(text(r, "stderr"), "oops\n");

  r = await execute("await jupyter.display(jupyter.html`<b>bold</b>`)");
  assert.equal((of(r, "display_data")[0].data as Record<string, string>)["text/html"], "<b>bold</b>");

  r = await execute(`throw new TypeError("bad")`);
  const reply = of(r, "execute_reply")[0];
  assert.equal(reply.status, "error");
  assert.equal(reply.ename, "TypeError");
  assert.equal(of(r, "error")[0].evalue, "bad");

  r = await execute(`import pad from "npm:left-pad@1";\nimport { where } from "./local.mjs";\npad(where, 7)`);
  assert.equal(result(r), "'  local'");

  // A mapped specifier loads from the page, not the CDN; others still go to the CDN.
  r = await execute(`import { where as mapped } from "npm:vega@6";\nmapped`);
  assert.equal(result(r), "'mapped'");

  // jupyter.sql takes the DuckDB files the page maps; the rest stay on jsDelivr.
  r = await execute("await jupyter.sql`select 1`");
  const bundles = JSON.parse(String(of(r, "error")[0]?.evalue).replace(/^.*?bundles /, ""));
  assert.deepEqual(bundles.mvp, { mainModule: "https://cdn.example/mvp.wasm", mainWorker: "https://cdn.example/mvp.js" });
  assert.match(bundles.eh.mainModule, /^http:\/\/127\.0\.0\.1:\d+\/duckdb\/eh\.wasm$/);
  assert.match(bundles.eh.mainWorker, /^http:\/\/127\.0\.0\.1:\d+\/duckdb\/eh\.worker\.js$/);

  const completions = of(await request("shell", "complete_request", { code: "Mat", cursor_pos: 3 }), "complete_reply")[0];
  assert.ok((completions.matches as string[]).includes("Math"), String(completions.matches));

  // Variable inspector sees user declarations, excludes preload/kernel globals, slices containers, and renders rich bundles (#559).
  await execute("const bag = new Map([['card', jupyter.html`<em>ok</em>`], ['n', 3]]);");
  const inspected = of(await request("control", "debug_request", { type: "request", seq: 3, command: "inspectVariables", arguments: {} }), "debug_reply")[0];
  assert.equal(inspected.success, true);
  const vars = (inspected.body as { variables: Record<string, unknown>[] }).variables;
  assert.ok(vars.some((v) => v.name === "x" && v.value === "2"), JSON.stringify(vars));
  assert.ok(!vars.some((v) => v.name === "device"), "preload global excluded from inspectVariables");
  const bagVar = vars.find((v) => v.name === "bag");
  assert.ok(bagVar && Number(bagVar.variablesReference) > 0);
  const bagPage = of(
    await request("control", "debug_request", {
      type: "request",
      seq: 4,
      command: "variables",
      arguments: { variablesReference: bagVar.variablesReference, query: "n" },
    }),
    "debug_reply",
  )[0];
  assert.equal(bagPage.success, true);
  assert.equal((bagPage.body as { totalMatched: number }).totalMatched, 1);
  const richCard = of(
    await request("control", "debug_request", {
      type: "request",
      seq: 5,
      command: "richInspectVariables",
      arguments: { variableName: 'bag.get("card")' },
    }),
    "debug_reply",
  )[0];
  assert.equal(richCard.success, true);
  assert.equal(((richCard.body as { data: Record<string, unknown> }).data)["text/html"], "<em>ok</em>");
});

test("jupyter.sql fails when DuckDB's worker can't load, and retries on the next call (#539)", { skip }, async (t) => {
  const { execute } = await open(t);
  t.after(() => delete FILES["/duckdb/eh.worker.js"]);
  await execute("globalThis.duckdbWorker = true");

  // The worker script is a 404: the cell ends with the load error.
  let r = await execute("await jupyter.sql`select 1 as x`");
  assert.equal(of(r, "execute_reply")[0].status, "error");
  assert.match(String(of(r, "error")[0].evalue), /DuckDB's worker failed to load/);

  // Once it's reachable, the same kernel opens a new engine.
  FILES["/duckdb/eh.worker.js"] = DUCKDB_WORKER;
  r = await execute("(await jupyter.sql`select 1 as x`).rows[0].x");
  assert.equal(of(r, "execute_reply")[0].status, "ok");
  assert.equal(result(r), "1");
});

test("a timer's output after a comm message or a silent request shows under its cell (tlockney/ganymede#1266)", { skip }, async (t) => {
  const { execute, request, evaluate } = await open(t);
  const between = {
    comm: () => request("shell", "comm_msg", { comm_id: "nobody", data: {} }),
    silent: () => request("shell", "execute_request", { code: "2", silent: true, store_history: false }),
  };
  for (const [name, send] of Object.entries(between)) {
    await execute(`setTimeout(() => console.log("late ${name}"), 500)`);
    await send();
    const late = `seen.find((m) => m.msg.header.msg_type === "stream" && m.msg.content.text.includes("late ${name}"))`;
    // Not yet printed, so it comes after the message in between.
    assert.equal(await evaluate<boolean>(`${late} !== undefined`), false, name);
    for (let i = 0; i < 200 && !(await evaluate<boolean>(`${late} !== undefined`)); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const code = await evaluate<string>(
      `seen.find((m) => m.msg.header.msg_type === "execute_input" && m.msg.parent_header.msg_id === ${late}.msg.parent_header.msg_id)?.msg.content.code`,
    );
    assert.match(code ?? "", new RegExp(`late ${name}`), name);
  }
});

test("interrupting a busy cell restarts the Worker", { skip }, async (t) => {
  const { execute, request } = await open(t);
  await execute("var kept = 1");
  const busy = execute("while (true) {}");
  await new Promise((r) => setTimeout(r, 300));
  const interrupt = await request("control", "interrupt_request", {});
  assert.equal(of(interrupt, "interrupt_reply")[0].status, "ok");
  const r = await busy;
  assert.equal(of(r, "execute_reply")[0].status, "error");
  assert.equal(of(r, "execute_reply")[0].ename, "Interrupted");
  assert.match(text(r, "stderr"), /Worker was stopped/);

  // A new Worker, without the old one's state.
  assert.equal(result(await execute("typeof kept")), "'undefined'");
  assert.equal(result(await execute("1 + 1")), "2");
});

test("interrupting a waiting cell keeps the Worker's state", { skip }, async (t) => {
  const { execute, request } = await open(t);
  await execute("var kept = 'yes'");
  const waiting = execute("await new Promise(() => {})");
  await new Promise((r) => setTimeout(r, 300));
  await request("control", "interrupt_request", {});
  assert.equal(of(await waiting, "execute_reply")[0].ename, "Interrupted");
  assert.equal(result(await execute("kept")), "'yes'");
});

test("an interrupt aborts jupyter.signal, so a cell awaiting a comm reply ends (#418)", { skip }, async (t) => {
  const { execute, request } = await open(t);
  await execute("var log = [], first = jupyter.signal");
  const waiting = execute(`
    const comm = jupyter.comm.open("ask", {});
    const signal = jupyter.signal;
    try {
      await new Promise((resolve, reject) => {
        comm.onMsg((m) => resolve(m.data));
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    } catch (err) {
      log.push(err.name);
      comm.close();
    } finally {
      log.push("ended");
    }`);
  await new Promise((r) => setTimeout(r, 300));
  await request("control", "interrupt_request", {});
  assert.equal(of(await waiting, "execute_reply")[0].ename, "Interrupted");
  assert.equal(result(await execute("log.join()")), "'AbortError,ended'");
  // Only the interrupted cell's signal (#421).
  assert.equal(result(await execute("first.aborted || jupyter.signal.aborted")), "false");
});

test("preload modules reach the host page, before the first cell and after a restart (#384)", { skip }, async (t) => {
  const { execute, request, evaluate } = await open(t);

  const info = of(await request("shell", "kernel_info_request", {}), "kernel_info_reply")[0];
  assert.deepEqual(info.capabilities, { device: ["echo"] });

  // The broken module before it didn't stop it.
  assert.equal(result(await execute("device.hasJupyter")), "true");
  assert.equal(result(await execute("(await device.echo({ n: 1, bytes: new Uint8Array([7]) })).echoed.bytes[0]")), "7");

  let r = await execute("await device.fail().catch((e) => `${e.name} ${e.message} ${e.code}`)");
  assert.equal(result(r), "'DeviceError nope denied'");

  // Aborting a call cancels it on the page.
  r = await execute("const c = new AbortController(); const p = device.wait(c.signal); c.abort(); await p.catch((e) => e.name)");
  assert.equal(result(r), "'AbortError'");
  assert.equal(await evaluate<number>("globalThis.aborted"), 1);

  await evaluate("kernel.notifyHost('appearance', 'dark')");
  assert.equal(result(await execute("JSON.stringify(device.events)")), `'[["appearance","dark"]]'`);

  // Interrupting a cell that waits on a call cancels it on the page, and the call rejects (#388).
  const waiting = execute("globalThis.w = device.wait().catch((e) => e.name); await w");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await request("control", "interrupt_request", {});
  assert.equal(of(await waiting, "execute_reply")[0].ename, "Interrupted");
  assert.equal(await evaluate<number>("globalThis.aborted"), 2);
  assert.equal(result(await execute("await w")), "'AbortError'");

  // An interrupted call is cancelled with its Worker, and the new Worker preloads again.
  const busy = execute("device.wait(); while (true) {}");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await request("control", "interrupt_request", {});
  await busy;
  assert.equal(await evaluate<number>("globalThis.aborted"), 3);
  assert.equal(result(await execute("typeof device.echo")), "'function'");
});
