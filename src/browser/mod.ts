// cdp-kernel in a browser page: the kernel's message handling
// (src/kernel-core.ts) on the page, and cells in a Web Worker
// (runtime/browser-worker.mjs, via src/browser/target.ts).
//
//   import { startBrowserKernel } from "@tlockney/cdp-kernel/browser";
//   const kernel = startBrowserKernel({
//     createWorker: () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
//   });
//   kernel.onMessage((channel, msg) => console.log(channel, msg.header.msg_type));
//   kernel.send("shell", executeRequest);

import { KernelCore } from "../kernel-core.ts";
import type { JsonObject } from "../message.ts";
import type { TypeStripper, TypeStripperName } from "../transform.ts";
// The browser build (scripts/build-browser.mjs) swaps package.ts, which
// imports Node, for its VERSION alone.
import { VERSION } from "../package.ts";
import { LanguageClient, type WorkerHandle, type WorkerResponse } from "../language-client.ts";
import type { LanguageInit } from "./language-worker.ts";
import { type Channel, type JupyterMessage, type MessageListener, PageChannels } from "./channels.ts";
import { BrowserTarget, type BrowserTargetOptions, type WorkerLike } from "./target.ts";

export type { Channel, JupyterMessage, MessageListener } from "./channels.ts";
export type { LanguageInit } from "./language-worker.ts";
export { BrowserTarget, type BrowserTargetOptions, type HostHandler, type HostRequest, type WorkerLike } from "./target.ts";

/**
 * The packages `jupyter.chart` imports, as it writes them: map them in
 * `modules` to copies the page serves, and charts draw offline. The page
 * serves ES modules that export what the packages do. Same as
 * runtime/chart.mjs's VEGA, VEGA_LITE and LINKEDOM.
 */
export const CHART_MODULES = {
  vega: "npm:vega@6",
  vegaLite: "npm:vega-lite@6",
  linkedom: "npm:linkedom@0.18",
} as const;

/**
 * What `jupyter.sql` loads, as it writes them: map them in `modules` to
 * copies the page serves, and SQL runs offline. `duckdb` is an ES module
 * that exports what @duckdb/duckdb-wasm does; the others are that
 * package's own dist files, served as they are. A page may map only the
 * `eh` pair (every current browser runs it); a variant left unmapped
 * loads from jsDelivr. Same as runtime/sql.mjs's DUCKDB_WASM and
 * DUCKDB_FILES.
 */
export const SQL_MODULES = {
  duckdb: "npm:@duckdb/duckdb-wasm@1.29.0",
  ehWasm: "npm:@duckdb/duckdb-wasm@1.29.0/dist/duckdb-eh.wasm",
  ehWorker: "npm:@duckdb/duckdb-wasm@1.29.0/dist/duckdb-browser-eh.worker.js",
  mvpWasm: "npm:@duckdb/duckdb-wasm@1.29.0/dist/duckdb-mvp.wasm",
  mvpWorker: "npm:@duckdb/duckdb-wasm@1.29.0/dist/duckdb-browser-mvp.worker.js",
} as const;

/**
 * Typed completion, inspection, type errors and the language comm in a
 * page (#524). TypeScript's language service runs in a Web Worker of its
 * own, started on the first request, from files the page serves: the
 * kernel has no TypeScript of its own to load (it is 9 MB).
 */
export interface BrowserTypeScriptOptions {
  /** Makes the language service's Worker: a module Worker of `dist/browser/language-worker.js`. */
  createWorker(): WorkerLike;
  /** URL of TypeScript 6's `lib/typescript.js`, resolved against `base`. The Worker fetches and runs it. */
  module: string;
  /**
   * URL of a directory (resolved against `base`) that serves TypeScript's
   * `lib.*.d.ts` files, as `lib/` in the package does. The Worker fetches
   * `lib.esnext.d.ts` and the files it references.
   */
  libs: string;
  /**
   * URL of a directory (resolved against `base`) that serves the kernel
   * package's `runtime/*.d.mts` files, which type `jupyter`. Without
   * it `jupyter` is `any`.
   */
  runtimeTypes?: string;
  /** What `base` is for these URLs; the target's `base` by default. */
  base?: string;
  /** How long a request waits for the Worker, in milliseconds; 500 by default. */
  budgetMs?: number;
}

export interface BrowserKernelOptions extends BrowserTargetOptions {
  /**
   * Opt in to the language service: typed completion and tooltips,
   * `cdp-kernel.diagnostics.v1` and `cdp-kernel.language.v1`. Without
   * it the kernel answers from the runtime, and those comms close.
   */
  typescript?: BrowserTypeScriptOptions;
  /** What strips cells' types; sucrase by default, since esbuild's native binary can't run in a page. */
  typeStrip?: TypeStripperName | TypeStripper;
  /** Where the kernel's own log lines go; console.debug by default. */
  log?(text: string): void;
  /** Returned as `capabilities` in kernel_info_reply: what this page offers cells (#384). */
  capabilities?: JsonObject;
}

export interface BrowserKernel {
  /** A message from the frontend, on shell, control or stdin. */
  send(channel: Exclude<Channel, "iopub">, msg: JupyterMessage): void;
  /** Every message the kernel sends, with its channel. Returns a function that stops listening. */
  onMessage(listener: MessageListener): () => void;
  /** Settles once a shutdown_request has been answered. */
  readonly closed: Promise<void>;
  /** An event for the Worker's `host.onEvent` listeners; dropped while no Worker runs (#384). */
  notifyHost(event: string, value?: unknown): void;
}

export function startBrowserKernel(options: BrowserKernelOptions): BrowserKernel {
  const channels = new PageChannels();
  const log = options.log ?? ((text: string) => console.debug(`[cdp-kernel] ${text}`));
  let closed!: () => void;
  const closedPromise = new Promise<void>((resolve) => (closed = resolve));
  let target: BrowserTarget | null = null;
  const types = options.typescript === undefined ? null : languageClient(options, log);
  const core = new KernelCore({
    runtime: "browser",
    version: VERSION,
    channels,
    launchTarget: async (events) => (target = await BrowserTarget.launch(events, options)),
    typeStrip: options.typeStrip ?? "sucrase",
    capabilities: options.capabilities,
    // The Worker's evaluator reads variables (#559).
    variableInspector: true,
    types,
    get languageVersion() {
      return types?.typescriptVersion;
    },
    log,
    exit: () => {
      // The language service's Worker would otherwise run until it idles out.
      types?.close();
      closed();
    },
  });
  core.run().catch((err) => log(`kernel stopped: ${err instanceof Error ? err.stack : err}`));
  return {
    send: (channel, msg) => channels.deliver(channel, msg),
    onMessage: (listener) => channels.onMessage(listener),
    closed: closedPromise,
    notifyHost: (event, value) => target?.notifyHost(event, value),
  };
}

/** The language service, with its Worker started lazily by the first request. */
function languageClient(options: BrowserKernelOptions, log: (text: string) => void): LanguageClient {
  const typescript = options.typescript!;
  const { module, libs, runtimeTypes, budgetMs } = typescript;
  const targetBase = new URL(options.base ?? globalThis.location?.href ?? "file:///").href;
  const base = typescript.base ?? targetBase;
  const url = (u: string) => new URL(u, base).href;
  const cdn = options.cdn === undefined ? undefined : new URL(options.cdn, targetBase).href;
  const modules = options.modules === undefined ? undefined : { ...options.modules };
  return new LanguageClient({
    budgetMs,
    log,
    start(): WorkerHandle {
      const worker = typescript.createWorker();
      worker.postMessage({
        type: "init",
        module: url(module),
        libs: url(libs),
        runtimeTypes: runtimeTypes === undefined ? undefined : url(runtimeTypes),
        base: targetBase,
        cdn,
        modules,
      } satisfies LanguageInit);
      return {
        postMessage: (message) => worker.postMessage(message),
        onMessage: (listener) => worker.addEventListener("message", (event: { data: unknown }) => listener(event.data as WorkerResponse)),
        onError: (listener) => worker.addEventListener("error", (event: { message?: string }) => listener(event.message ?? "unknown")),
        // A Web Worker has no exit event: one that dies (the page's
        // terminate(), a crash that raises no error event) is noticed only
        // when a request finds no answer in its budget, so it is no worse
        // than a slow one. An "error" event, which a failed load raises,
        // does mark the service unavailable.
        onExit: () => {},
        terminate: () => worker.terminate(),
      };
    },
  });
}
