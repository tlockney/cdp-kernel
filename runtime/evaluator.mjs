// The in-process evaluator behind the targets that don't use CDP: Bun (#7),
// over a pipe (bun-channel.mjs), and workerd (#8), inside a request
// (workerd-worker.mjs). Cells arrive as global code from
// src/transform.ts's transformCellForEval, whose value is a promise of the
// boxed result. Requests and replies mirror the CDP calls the kernel makes
// of the other targets.
//
// Imports only runtime modules with no imports of their own beyond each
// other, so this file loads in every target.

import { describeVariable, isProxy, sliceVariable } from "./variables.mjs";

/** Own and inherited property names, as Runtime.getProperties lists them. */
export function propertyNames(value) {
  if (value === null || value === undefined) return [];
  const names = new Set();
  for (let o = Object(value); o !== null; o = Object.getPrototypeOf(o)) {
    for (const name of Object.getOwnPropertyNames(o)) names.add(name);
  }
  return [...names];
}

/**
 * Answers the host's requests. `shim` is globalThis.__cdpk; `evaluate` runs
 * global code. Values the host refers to later (a result to display, an
 * error to describe) stay here under a handle, the stand-in for a CDP
 * objectId.
 */
export function createHandler(shim, evaluate = (code) => (0, eval)(code), scope = globalThis) {
  const inspector = createVariableInspector(shim, scope);
  const handles = new Map();
  let nextHandle = 0;
  const remote = (value) => {
    const objectId = `h${++nextHandle}`;
    handles.set(objectId, value);
    return { type: value === null ? "object" : typeof value, objectId };
  };
  const take = (objectId) => {
    const value = handles.get(objectId);
    handles.delete(objectId);
    return value;
  };

  return async function handle(request) {
    switch (request.op) {
      case "ping":
        return {};
      case "eval": {
        // The host uses a result's handle before its next cell.
        handles.clear();
        // What the runtime and the kernel defined, before any cell (#559).
        inspector.snapshot();
        shim.startCell?.();
        try {
          const box = await evaluate(request.code);
          return { result: box === undefined ? { type: "undefined" } : remote(box[0]) };
        } catch (err) {
          return {
            exceptionDetails: { text: "Uncaught", lineNumber: 0, columnNumber: 0, exception: remote(err) },
          };
        }
      }
      case "broadcast":
        await shim.broadcastResult(request.count, take(request.handle));
        return {};
      case "format":
        return { value: await shim.formatJson(request.handle === undefined ? undefined : take(request.handle)) };
      case "describe":
        return { value: shim.describeError(take(request.handle)) };
      case "comm":
        try {
          const handled = await shim.commDispatch(
            request.msgType,
            request.content,
            request.metadata,
            request.buffers,
            request.ownSignal === true,
          );
          return { handled: handled === true };
        } catch (err) {
          return { error: JSON.parse(shim.describeError(err)) };
        }
      case "props": {
        // Completion's expression is a dotted path; resolved by descriptor
        // where the shim can, so completing `obj.` never runs a getter (#10).
        if (typeof shim.resolvePath === "function") {
          const resolved = shim.resolvePath(request.expr);
          return { names: resolved.found && !resolved.accessor ? propertyNames(resolved.value) : [] };
        }
        let value;
        try {
          value = evaluate(`(${request.expr})`);
        } catch {
          return { names: [] };
        }
        return { names: propertyNames(value) };
      }
      case "inspect":
        return { text: shim.inspectPath(request.path, request.detail ?? 0) };
      case "barrier":
        return { value: shim.barrier() };
      // The Variables inspector, on targets without a debugger (#559).
      case "inspectVariables":
        return { body: inspector.inspectVariables() };
      case "variables":
        return { body: inspector.variables(request.args ?? {}) };
      case "richInspectVariables":
        return { body: await inspector.richInspectVariables(request.args ?? {}) };
      case "abort":
        // After an interrupt: jupyter.signal (#418).
        shim.abortSignal?.(request.cell !== false);
        return {};
      default:
        throw new Error(`unknown request ${JSON.stringify(request.op)}`);
    }
  };
}

/** Globals the kernel itself defines, which the inspector leaves out. */
const KERNEL_GLOBALS = new Set(["__cdpk", "__cdpk_send", "jupyter", "prompt", "confirm"]);

/**
 * Read-only variable inspection without a debugger (#559): the bodies of
 * the DAP requests inspectVariables, variables and richInspectVariables.
 * Cells' top-level declarations are properties of `scope` (globalThis; see
 * transformCellForEval), so the variables are its enumerable own data
 * properties that weren't there before the first cell. Values are read by
 * descriptor, so no getter runs. Expandable values are kept under a
 * variablesReference until the next inspectVariables.
 */
export function createVariableInspector(shim, scope = globalThis) {
  let baseline = null;
  const refs = new Map();
  let nextRef = 0;
  const snapshot = () => {
    baseline ??= new Set(Object.getOwnPropertyNames(scope));
  };
  const ref = (value, evaluateName) => {
    const id = ++nextRef;
    refs.set(id, { value, evaluateName });
    return id;
  };
  const variable = (name, value, evaluateName) => {
    const d = describeVariable(value);
    return {
      name,
      value: d.value,
      type: d.type,
      variablesReference: d.expandable ? ref(value, evaluateName) : 0,
      ...(d.indexedVariables !== undefined ? { indexedVariables: d.indexedVariables } : {}),
      ...(d.namedVariables !== undefined ? { namedVariables: d.namedVariables } : {}),
      evaluateName,
      collectionKind: d.collectionKind,
    };
  };

  return {
    snapshot,
    inspectVariables() {
      snapshot();
      refs.clear();
      const variables = [];
      for (const name of Object.keys(scope)) {
        if (baseline.has(name) || KERNEL_GLOBALS.has(name) || name.startsWith("__cdpk")) continue;
        const descriptor = Object.getOwnPropertyDescriptor(scope, name);
        if (descriptor === undefined || !("value" in descriptor)) continue;
        try {
          variables.push(variable(name, descriptor.value, name));
        } catch {
          // A value describeVariable can't read is left out.
        }
      }
      return { variables };
    },
    variables(args) {
      const entry = refs.get(Number(args.variablesReference));
      if (entry === undefined) return { variables: [] };
      const options = {};
      if (args.filter === "indexed" || args.filter === "named") options.filter = args.filter;
      if (typeof args.start === "number" && Number.isFinite(args.start)) options.start = args.start;
      if (typeof args.count === "number" && Number.isFinite(args.count)) options.count = args.count;
      if (typeof args.query === "string" && args.query.trim()) options.query = args.query;
      if (args.sortBy === "natural" || args.sortBy === "key" || args.sortBy === "value") options.sortBy = args.sortBy;
      if (args.sortDir === "asc" || args.sortDir === "desc") options.sortDir = args.sortDir;
      if (entry.evaluateName) options.evaluateName = entry.evaluateName;
      const { meta, refs: children } = sliceVariable(entry.value, options);
      const variables = meta.items.map((item) => ({
        name: item.name,
        value: item.value,
        type: item.type,
        variablesReference: item.expandable && typeof item.refIndex === "number" && item.refIndex >= 0
          ? ref(children[item.refIndex], item.evaluateName)
          : 0,
        ...(item.indexedVariables !== undefined ? { indexedVariables: item.indexedVariables } : {}),
        ...(item.namedVariables !== undefined ? { namedVariables: item.namedVariables } : {}),
        ...(item.evaluateName !== undefined ? { evaluateName: item.evaluateName } : {}),
        collectionKind: item.collectionKind,
        entryKind: item.entryKind,
      }));
      return { variables, total: meta.total, totalMatched: meta.totalMatched, ...(meta.truncated ? { truncated: true } : {}) };
    },
    async richInspectVariables(args) {
      const name = String(args.variableName ?? "");
      const resolved = resolveEvaluateName(name, scope);
      if (!resolved.found) throw new Error(`${name} is not a variable the inspector can read`);
      const text = typeof shim.formatJson === "function" ? await shim.formatJson(resolved.value) : undefined;
      let data = {};
      try {
        data = typeof text === "string" ? JSON.parse(text) : {};
      } catch {
        // Not a bundle: show nothing rather than fail.
      }
      return { data: data !== null && typeof data === "object" && !Array.isArray(data) ? data : {}, metadata: {} };
    },
  };
}

// The evaluateName forms runtime/variables.mjs gives children: `.name`,
// `["key"]`, `[0]` and, for a Map, `.get(<literal>)`.
const PATH_STEP =
  /^(?:\.get\((?<key>"(?:[^"\\]|\\.)*"|-?\d+n|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null|undefined)\)|\.(?<name>[A-Za-z_$][\w$]*)|\[(?<index>\d+|"(?:[^"\\]|\\.)*")\])/;
const mapGet = Map.prototype.get;
const mapHas = Map.prototype.has;

function mapKey(text) {
  if (text === "undefined") return undefined;
  if (text.endsWith("n")) return BigInt(text.slice(0, -1));
  return JSON.parse(text);
}

/** The steps of an evaluateName, or null for one the inspector can't follow. */
function parseEvaluateName(path) {
  const head = /^[A-Za-z_$][\w$]*/.exec(path);
  if (head === null) return null;
  const steps = [{ property: head[0] }];
  for (let rest = path.slice(head[0].length); rest !== "";) {
    const m = PATH_STEP.exec(rest);
    if (m === null) return null;
    const { key, name, index } = m.groups;
    if (key !== undefined) steps.push({ mapKey: mapKey(key) });
    else if (name !== undefined) steps.push({ property: name });
    else steps.push({ property: index.startsWith('"') ? JSON.parse(index) : index });
    rest = rest.slice(m[0].length);
  }
  return steps;
}

/** A value by an evaluateName, read by descriptor (and Map.prototype.get), so nothing of the user's runs. */
export function resolveEvaluateName(path, scope = globalThis) {
  const steps = parseEvaluateName(path);
  if (steps === null) return { found: false };
  let value = scope;
  for (const step of steps) {
    if (value === null || value === undefined) return { found: false };
    // A Proxy's traps are the user's code.
    if (isProxy(value)) return { found: false };
    if ("property" in step) {
      let descriptor;
      for (let o = Object(value); o !== null && descriptor === undefined; o = Object.getPrototypeOf(o)) {
        if (isProxy(o)) return { found: false };
        descriptor = Object.getOwnPropertyDescriptor(o, step.property);
      }
      if (descriptor === undefined || !("value" in descriptor)) return { found: false };
      value = descriptor.value;
    } else {
      try {
        // Throws unless `value` is a Map; a Proxy of one too.
        if (!mapHas.call(value, step.mapKey)) return { found: false };
      } catch {
        return { found: false };
      }
      value = mapGet.call(value, step.mapKey);
    }
  }
  return { found: true, value };
}
