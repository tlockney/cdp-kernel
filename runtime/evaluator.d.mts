/** The parts of globalThis.__cdpk the evaluator calls. */
export interface EvaluatorShim {
  broadcastResult(executionCount: number, value: unknown): void | Promise<void>;
  describeError(value: unknown): string;
  commDispatch(msgType: string, content: object, metadata: object, buffers64: string[], ownSignal?: boolean): Promise<unknown>;
  barrier(): number;
  /** inspect_request's text for a dotted path, or null (#10). */
  inspectPath(path: string, detail: number): string | null;
  /** Resolves a dotted path without running getters; see introspect.mjs. */
  resolvePath?(path: string): import("./introspect.mjs").Resolved;
  /** A new jupyter.signal, as a cell starts (#421). */
  startCell?(): void;
  /** Aborts the running cell's and comm handlers' jupyter.signal, after an interrupt (#418). */
  abortSignal?(cellRunning?: boolean): void;
  /** Synchronously formats a value's rich MIME bundle as JSON (#559). */
  richBundle?(value: unknown): string;
}

export interface EvaluatorOptions {
  /** Global object to inspect for user variables; defaults to globalThis. */
  scope?: Record<string, unknown>;
  /** Initial global names hidden from inspectVariables; defaults to Object.keys(scope). */
  baselineGlobals?: Iterable<string>;
}

/** A request from the host: an `op` plus its parameters. */
export interface EvaluatorRequest {
  op: string;
  [key: string]: unknown;
}

export type Handler = (request: EvaluatorRequest) => Promise<{ [key: string]: unknown }>;

export function propertyNames(value: unknown): string[];
export function createHandler(
  shim: EvaluatorShim,
  evaluate?: (code: string) => unknown,
  options?: EvaluatorOptions,
): Handler;
