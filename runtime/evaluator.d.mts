/** The parts of globalThis.__cdpk the evaluator calls. */
export interface EvaluatorShim {
  broadcastResult(executionCount: number, value: unknown): void | Promise<void>;
  describeError(value: unknown): string;
  commDispatch(msgType: string, content: object, metadata: object, buffers64: string[], ownSignal?: boolean): Promise<unknown>;
  barrier(): number;
  /** A value's MIME bundle as JSON text, as a cell's result would show it (#340); richInspectVariables uses it too (#559). */
  formatJson?(value: unknown): Promise<string>;
  /** inspect_request's text for a dotted path, or null (#10). */
  inspectPath(path: string, detail: number): string | null;
  /** Resolves a dotted path without running getters; see introspect.mjs. */
  resolvePath?(path: string): import("./introspect.mjs").Resolved;
  /** A new jupyter.signal, as a cell starts (#421). */
  startCell?(): void;
  /** Aborts the running cell's and comm handlers' jupyter.signal, after an interrupt (#418). */
  abortSignal?(cellRunning?: boolean): void;
}

/** A request from the host: an `op` plus its parameters. */
export interface EvaluatorRequest {
  op: string;
  [key: string]: unknown;
}

export type Handler = (request: EvaluatorRequest) => Promise<{ [key: string]: unknown }>;

export function propertyNames(value: unknown): string[];
export function createHandler(shim: EvaluatorShim, evaluate?: (code: string) => unknown, scope?: object): Handler;

/** The bodies of the DAP variable requests, on targets without a debugger (#559). */
export interface VariableInspector {
  /** Records the globals that aren't the user's: called before the first cell runs. */
  snapshot(): void;
  inspectVariables(): { variables: Array<{ [key: string]: unknown }> };
  variables(args: { [key: string]: unknown }): { variables: Array<{ [key: string]: unknown }>; [key: string]: unknown };
  richInspectVariables(args: { [key: string]: unknown }): Promise<{ data: { [key: string]: unknown }; metadata: { [key: string]: unknown } }>;
}

export function createVariableInspector(shim: EvaluatorShim, scope?: object): VariableInspector;
/** A value by an evaluateName (`a.b`, `a[0]`, `a["k"]`, `m.get("k")`), without running getters or Proxy traps. */
export function resolveEvaluateName(path: string, scope?: object): { found: false } | { found: true; value: unknown };
