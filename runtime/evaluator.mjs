// The in-process evaluator behind the targets that don't use CDP: Bun (#7),
// over a pipe (bun-channel.mjs), workerd/celld (#8, #25), inside a request
// (workerd-worker.mjs), and browser (browser-worker.mjs). Cells arrive as
// global code from src/transform.ts's transformCellForEval, whose value is a
// promise of the boxed result. Requests and replies mirror the CDP calls the
// kernel makes of the other targets.
//
// Only sibling runtime modules: this file must load in every target.

import { describeVariable, isProxyValue, resolveInspectPath, sliceVariable } from "./variables.mjs";

/** Bindings the kernel itself installs, hidden from the variable views. */
const KERNEL_GLOBALS = new Set(["__cdpk", "__cdpk_send", "jupyter", "prompt", "confirm"]);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
/**
 * Bounded snapshot ring for variable references: keeps open modals alive
 * across several sidebar `inspectVariables` refreshes without `pureEvaluate`,
 * while bounding retained object graphs (#559).
 */
const MAX_SNAPSHOTS = 4;

/** Own and inherited property names, as Runtime.getProperties lists them. */
export function propertyNames(value) {
  if (value === null || value === undefined) return [];
  const names = new Set();
  for (let o = Object(value); o !== null; o = Object.getPrototypeOf(o)) {
    for (const name of Object.getOwnPropertyNames(o)) names.add(name);
  }
  return [...names];
}

function safeDescribe(value) {
  try {
    return describeVariable(value);
  } catch {
    return { value: "[Uninspectable]", type: "object", collectionKind: "object", expandable: false };
  }
}

/**
 * Answers the host's requests. `shim` is globalThis.__cdpk; `evaluate` runs
 * global code. Values the host refers to later (a result to display, an
 * error to describe) stay here under a handle, the stand-in for a CDP
 * objectId.
 */
export function createHandler(shim, evaluate = (code) => (0, eval)(code), options = {}) {
  const scope = options.scope ?? globalThis;
  const baseline = new Set(options.baselineGlobals ?? Object.keys(scope));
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

  // Variable inspector reference ring: each `inspectVariables` creates a
  // snapshot generation; child refs allocated via `variables` belong to their
  // parent's snapshot so evicting old snapshots releases the entire subtree.
  const snapshots = [];
  const varRefs = new Map();
  let nextVarRef = 1;
  let nextSnapshotId = 0;

  function allocateRef(snapshot, value, evaluateName) {
    const ref = nextVarRef++;
    varRefs.set(ref, { value, evaluateName, snapshotId: snapshot.id });
    snapshot.refs.add(ref);
    return ref;
  }

  function newSnapshot() {
    const snapshot = { id: ++nextSnapshotId, refs: new Set() };
    snapshots.push(snapshot);
    while (snapshots.length > MAX_SNAPSHOTS) {
      const evicted = snapshots.shift();
      for (const ref of evicted.refs) varRefs.delete(ref);
    }
    return snapshot;
  }

  function inspectVariables() {
    const snapshot = newSnapshot();
    const variables = [];
    for (const name of Object.keys(scope)) {
      if (baseline.has(name) || KERNEL_GLOBALS.has(name) || name.startsWith("__cdpk")) continue;
      let desc;
      try {
        desc = Object.getOwnPropertyDescriptor(scope, name);
      } catch {
        continue;
      }
      if (!desc) continue;
      const evaluateName = IDENTIFIER.test(name) ? name : `globalThis[${JSON.stringify(name)}]`;
      if (!("value" in desc)) {
        variables.push({
          name,
          value: "(...)",
          type: "getter",
          variablesReference: 0,
          collectionKind: "primitive",
          entryKind: "getter",
          evaluateName,
        });
        continue;
      }
      const summary = safeDescribe(desc.value);
      const variablesReference = summary.expandable ? allocateRef(snapshot, desc.value, evaluateName) : 0;
      variables.push({
        name,
        value: summary.value,
        type: summary.type,
        variablesReference,
        ...(summary.indexedVariables !== undefined ? { indexedVariables: summary.indexedVariables } : {}),
        ...(summary.namedVariables !== undefined ? { namedVariables: summary.namedVariables } : {}),
        evaluateName,
        ...(summary.collectionKind !== undefined ? { collectionKind: summary.collectionKind } : {}),
      });
    }
    return { variables };
  }

  function listVariables(args = {}) {
    const ref = Number(args.variablesReference);
    const entry = varRefs.get(ref);
    if (!entry) return { variables: [] };
    const snapshot = snapshots.find((s) => s.id === entry.snapshotId);
    if (!snapshot) return { variables: [] };

    const opts = {};
    if (args.filter === "indexed" || args.filter === "named") opts.filter = args.filter;
    if (typeof args.start === "number" && Number.isFinite(args.start)) opts.start = args.start;
    if (typeof args.count === "number" && Number.isFinite(args.count)) opts.count = args.count;
    if (typeof args.query === "string" && args.query.trim()) opts.query = args.query;
    if (args.sortBy === "natural" || args.sortBy === "key" || args.sortBy === "value") opts.sortBy = args.sortBy;
    if (args.sortDir === "asc" || args.sortDir === "desc") opts.sortDir = args.sortDir;
    if (entry.evaluateName) opts.evaluateName = entry.evaluateName;

    const { meta, refs } = sliceVariable(entry.value, opts);
    const variables = meta.items.map((item) => {
      const hasChildRef = item.expandable && typeof item.refIndex === "number" && item.refIndex >= 0 && item.refIndex < refs.length;
      const variablesReference = hasChildRef ? allocateRef(snapshot, refs[item.refIndex], item.evaluateName) : 0;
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
  }

  function richInspectVariables(variableName) {
    const resolved = resolveInspectPath(variableName, scope);
    if (!resolved.found) {
      const message = resolved.reason === "accessor"
        ? `cannot inspect accessor property ${resolved.name ?? variableName} without side effects`
        : resolved.reason === "proxy"
        ? `cannot traverse Proxy ${resolved.name ?? variableName} without side effects`
        : resolved.reason === "missing"
        ? `variable not found: ${variableName}`
        : `unsupported variable path: ${variableName}`;
      return { found: false, message };
    }
    if (isProxyValue(resolved.value)) {
      return { found: true, data: { "text/plain": safeDescribe(resolved.value).value }, metadata: {} };
    }
    if (typeof shim.richBundle === "function") {
      try {
        const parsed = JSON.parse(shim.richBundle(resolved.value));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          return { found: true, data: parsed, metadata: {} };
        }
      } catch {
        // Fall back to safe plain-text summary if formatting threw.
      }
    }
    return { found: true, data: { "text/plain": safeDescribe(resolved.value).value }, metadata: {} };
  }

  return async function handle(request) {
    switch (request.op) {
      case "ping":
        return {};
      case "eval": {
        // The host uses a result's handle before its next cell.
        handles.clear();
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
      case "inspectVariables":
        return inspectVariables();
      case "variables":
        return listVariables(request.args && typeof request.args === "object" ? request.args : request);
      case "richInspectVariables":
        return richInspectVariables(typeof request.variableName === "string" ? request.variableName : "");
      case "barrier":
        return { value: shim.barrier() };
      case "abort":
        // After an interrupt: jupyter.signal (#418).
        shim.abortSignal?.(request.cell !== false);
        return {};
      default:
        throw new Error(`unknown request ${JSON.stringify(request.op)}`);
    }
  };
}
