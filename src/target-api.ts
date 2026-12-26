// What the kernel needs from a target runtime, and what a target sends
// back: the part of src/target.ts with no Node imports, so the kernel's
// message handling (src/kernel-core.ts) also loads in a browser.

import { type CdpParams, type EvaluateResult, isRecord, type RemoteObject } from "./cdp.ts";
import type { DebugChannel } from "./debugger.ts";
import type { CellTransformOptions } from "./transform.ts";

/** Targets driven over CDP. */
export type CdpRuntime = "node" | "deno";
/** Bun and workerd have their own backends: src/bun-target.ts, src/workerd-target.ts. */
export type RuntimeName = CdpRuntime | "bun" | "workerd";

export function isRuntime(value: unknown): value is RuntimeName {
  return value === "node" || value === "deno" || value === "bun" || value === "workerd";
}

/**
 * What asking for celld gets, from the CLI and the library (#584). A
 * cdp-celld kernelspec that runs this code prints it to the server log.
 */
export const CELLD_REMOVED =
  "the celld runtime was removed in 0.21.0 (celld is archived); use workerd: " +
  "cdp-kernel install --runtime workerd, and cdp-kernel uninstall cdp-celld to clear the old kernel";

/** Why a runtime that isn't a `RuntimeName` is refused. */
export function runtimeError(runtime: unknown): string {
  return runtime === "celld" ? CELLD_REMOVED : `unknown runtime ${String(runtime)}; expected node, deno, bun or workerd`;
}

/** Every target: the runtimes a kernelspec names, and the browser's Worker (src/browser/). */
export type TargetRuntime = RuntimeName | "browser";

/** Read-only variable inspection on targets without CDP (#559). */
export interface VariableInspectorChannel {
  inspectVariables(): Promise<CdpParams>;
  variables(args: CdpParams): Promise<CdpParams>;
  richInspectVariables(variableName: string): Promise<CdpParams>;
}

/**
 * Wraps a non-CDP target's `#request` method in a `VariableInspectorChannel`,
 * stripping transport envelope fields (`kind`, `id`) from evaluator replies (#559).
 */
export function createVariableInspector(
  request: (op: string, params?: CdpParams) => Promise<CdpParams>,
): VariableInspectorChannel {
  return {
    async inspectVariables(): Promise<CdpParams> {
      const reply = await request("inspectVariables");
      return { variables: Array.isArray(reply.variables) ? reply.variables : [] };
    },
    async variables(args: CdpParams): Promise<CdpParams> {
      const reply = await request("variables", { args });
      const body: CdpParams = { variables: Array.isArray(reply.variables) ? reply.variables : [] };
      if (typeof reply.total === "number") body.total = reply.total;
      if (typeof reply.totalMatched === "number") body.totalMatched = reply.totalMatched;
      if (reply.truncated === true) body.truncated = true;
      return body;
    },
    async richInspectVariables(variableName: string): Promise<CdpParams> {
      const reply = await request("richInspectVariables", { variableName });
      if (reply.found === false) {
        throw new Error(typeof reply.message === "string" ? reply.message : `cannot inspect ${variableName}`);
      }
      return {
        data: isRecord(reply.data) ? reply.data : {},
        metadata: isRecord(reply.metadata) ? reply.metadata : {},
      };
    },
  };
}

/** What the kernel needs from a target runtime. */
export interface KernelTarget {
  readonly runtime: TargetRuntime;
  readonly versions: { runtime: string; engine: string };
  /** Shown once, in the first cell: e.g. which project's bindings loaded. */
  readonly notice?: string;
  /** Turns a cell into the script evaluate() takes. */
  transform(code: string, options: CellTransformOptions): string;
  /** Runs a transformed cell. Rejects with Interrupted after interrupt(). */
  evaluate(script: string): Promise<EvaluateResult>;
  interrupt(): Promise<void>;
  /** Resolves once all output and messages sent so far have been delivered. */
  flush(): Promise<void>;
  broadcastResult(executionCount: number, result: RemoteObject): Promise<void>;
  /** A value's MIME bundle, as a cell's result would show it: for user_expressions (#340). */
  format(value: RemoteObject): Promise<CdpParams>;
  dispatchComm(
    msgType: string,
    content: CdpParams,
    metadata: CdpParams,
    buffers: Uint8Array[],
  ): Promise<{ handled: boolean } | { error: { name: string; message: string; stack: string } }>;
  describeError(exception: RemoteObject): Promise<{ name: string; message: string; stack: string }>;
  propertyNames(expression: string): Promise<string[]>;
  lexicalNames(): Promise<string[]>;
  /** inspect_request (#10): text describing a dotted path's value, without running anything. */
  inspect(path: string, detail: number): Promise<string | null>;
  /** The Debugger domain, on targets driven over CDP (#18). */
  readonly debug?: DebugChannel;
  /** Read-only variable inspection, on non-CDP targets (#559). */
  readonly inspector?: VariableInspectorChannel;
  /** Answers the target's pending prompt; `interrupted` makes it throw instead (#121). */
  replyInput(value: string | null, interrupted?: boolean): void;
  /** What the host waits on, for a kernel that has stopped answering (#237). */
  diagnose?(): Promise<CdpParams>;
  /** Lets go of the last cell's result and error, once they are shown (#286). */
  releaseResults?(): Promise<void>;
  /** The target process's memory and CPU time, for usage_request (#409). */
  usage?(): Promise<TargetUsage>;
  kill(): void;
}

/** What a target measured of its own process; a field it can't measure is left out (#409). */
export interface TargetUsage {
  /** Resident memory, in bytes. */
  memory?: number;
  /** CPU time used since it started, in µs. */
  cpuTime?: number;
  /** When it started (ms since the epoch), the start of its first CPU interval. */
  startedAt?: number;
}

/** Messages the bootstrap sends: message records on stdout, or Bun's channel. */
export type TargetMessage =
  | { kind: "iopub"; msg_type: string; content: CdpParams; metadata: CdpParams; buffers: string[]; barrier: number }
  | { kind: "input_request"; prompt: string; password: boolean; barrier: number };

/** A MIME bundle the target sent as JSON text; empty if it isn't one. */
export function parseBundle(text: unknown): CdpParams {
  const bundle = typeof text === "string" ? parseJson(text) : undefined;
  return typeof bundle === "object" && bundle !== null && !Array.isArray(bundle) ? bundle as CdpParams : {};
}

/** How long a target may take from launch to a usable session. */
export const START_TIMEOUT_MS = 60_000;

/**
 * `start`, or a rejection once `ms` pass without it settling. The caller
 * stops whatever was starting: a runtime that never becomes ready would
 * otherwise wedge the first cell (#52, #336).
 */
export async function withStartTimeout<T>(start: Promise<T>, what: string, ms: number = START_TIMEOUT_MS): Promise<T> {
  // Its own rejection, once the deadline has passed, is the caller's to ignore.
  start.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not start within ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([start, stalled]);
  } finally {
    clearTimeout(timer);
  }
}

/** The parsed value, or undefined for text that isn't JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function isTargetMessage(value: unknown): value is TargetMessage {
  if (typeof value !== "object" || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  return (kind === "iopub" || kind === "input_request") &&
    typeof (value as { barrier?: unknown }).barrier === "number";
}

/** Why a target ended: stopped by an interrupt it couldn't take in place, or anything else. */
export type ExitReason = "interrupt" | "exit";

export interface TargetEvents {
  stream(name: "stdout" | "stderr", text: string): void;
  message(msg: TargetMessage): void;
  /**
   * `note` says why, when the target was stopped on purpose. `reason` is
   * `"interrupt"` when an interrupt stopped a busy target, and `"exit"`
   * (the default) for any other end.
   */
  exit(code: number | null, note?: string, reason?: ExitReason): void;
}

export class Interrupted extends Error {
  override name = "Interrupted";
}
