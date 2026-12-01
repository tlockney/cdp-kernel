// @ts-self-types="./variables.d.mts"
// Side-effect-free variable inspection, previews, paging, filtering and
// sorting for the debugger and Variables inspector. Runs inside the target
// runtime (Node, Deno, Bun, browser, workerd) so CDP and future non-CDP
// targets share the same inspection engine.
//
// No external imports: only sibling runtime modules that load in every target.

import { signatureOf } from "./introspect.mjs";
import { isArrowTable, isDuckDBResult, isPolarsFrame, polarsDeclared } from "./table.mjs";

export const DEFAULT_PAGE = 500;
export const MAX_PAGE = 1000;
export const MAX_SCAN = 200_000;

const MAX_STRING_CHARS = 200;
const MAX_PREVIEW_CHARS = 100;
const MAX_PREVIEW_ITEMS = 4;
const MAX_EXTRA_PROP_SCAN = 10_000;
const FUNCTION_INTERNALS = new Set(["length", "name", "prototype", "arguments", "caller"]);
const ERROR_PROPS = ["name", "message", "cause", "stack"];
const mapEntryWrappers = new WeakSet();
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

// Native V8/runtime Proxy and Error checks when available (Node 22.3+, Deno,
// Bun), configurable from runtime/bootstrap.mjs without adding node:* imports
// so this module still loads unchanged in browser and workerd targets.
const builtinUtilTypes = (() => {
  try {
    return globalThis.process?.getBuiltinModule?.("node:util")?.types ?? null;
  } catch {
    return null;
  }
})();
let detectProxy = typeof builtinUtilTypes?.isProxy === "function" ? builtinUtilTypes.isProxy : null;
let detectNativeError = typeof Error.isError === "function"
  ? Error.isError
  : typeof builtinUtilTypes?.isNativeError === "function"
  ? builtinUtilTypes.isNativeError
  : null;

/** Injects runtime-provided Proxy/Error detectors from bootstrap.mjs. */
export function configureVariableInspector(options = {}) {
  if (typeof options.isProxy === "function") detectProxy = options.isProxy;
  if (typeof options.isNativeError === "function" && typeof Error.isError !== "function") {
    detectNativeError = options.isNativeError;
  }
}

// Prototype internal-slot getters and iterators captured at bootstrap time so a
// user object shadowing `.entries`, `.size`, `[Symbol.toStringTag]`, or
// `[Symbol.iterator]` cannot trigger side effects or crash inspection.
const mapSizeGet = Object.getOwnPropertyDescriptor(Map.prototype, "size")?.get;
const setSizeGet = Object.getOwnPropertyDescriptor(Set.prototype, "size")?.get;
const mapEntries = Map.prototype.entries;
const mapHas = Map.prototype.has;
const mapGet = Map.prototype.get;
const setValues = Set.prototype.values;
const dateGetTime = Date.prototype.getTime;
const dateToISOString = Date.prototype.toISOString;
const regExpSourceGet = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")?.get;
const REGEXP_FLAG_GETTERS = [
  ["d", Object.getOwnPropertyDescriptor(RegExp.prototype, "hasIndices")?.get],
  ["g", Object.getOwnPropertyDescriptor(RegExp.prototype, "global")?.get],
  ["i", Object.getOwnPropertyDescriptor(RegExp.prototype, "ignoreCase")?.get],
  ["m", Object.getOwnPropertyDescriptor(RegExp.prototype, "multiline")?.get],
  ["s", Object.getOwnPropertyDescriptor(RegExp.prototype, "dotAll")?.get],
  ["u", Object.getOwnPropertyDescriptor(RegExp.prototype, "unicode")?.get],
  ["v", Object.getOwnPropertyDescriptor(RegExp.prototype, "unicodeSets")?.get],
  ["y", Object.getOwnPropertyDescriptor(RegExp.prototype, "sticky")?.get],
].filter(([, fn]) => typeof fn === "function");
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayLengthGet = Object.getOwnPropertyDescriptor(typedArrayProto, "length")?.get;
const arrayBufferByteLengthGet = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get;
const dataViewByteLengthGet = Object.getOwnPropertyDescriptor(DataView.prototype, "byteLength")?.get;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function isObjectLike(value) {
  return value !== null && (typeof value === "object" || typeof value === "function");
}

function isProxy(value) {
  if (!isObjectLike(value) || !detectProxy) return false;
  try {
    return detectProxy(value);
  } catch {
    return false;
  }
}

function isArray(value) {
  if (typeof value !== "object" || value === null || isProxy(value)) return false;
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isMap(value) {
  if (typeof value !== "object" || value === null || isProxy(value) || !mapSizeGet) return false;
  try {
    mapSizeGet.call(value);
    return true;
  } catch {
    return false;
  }
}

function isSet(value) {
  if (typeof value !== "object" || value === null || isProxy(value) || !setSizeGet) return false;
  try {
    setSizeGet.call(value);
    return true;
  } catch {
    return false;
  }
}

function isTypedArray(value) {
  if (typeof value !== "object" || value === null || isProxy(value) || !typedArrayLengthGet) return false;
  try {
    typedArrayLengthGet.call(value);
    return true;
  } catch {
    return false;
  }
}

function isDate(value) {
  if (typeof value !== "object" || value === null || isProxy(value)) return false;
  try {
    dateGetTime.call(value);
    return true;
  } catch {
    return false;
  }
}

function isRegExp(value) {
  if (typeof value !== "object" || value === null || value === RegExp.prototype || isProxy(value) || !regExpSourceGet) {
    return false;
  }
  try {
    regExpSourceGet.call(value);
    return true;
  } catch {
    return false;
  }
}

function formatRegExp(value) {
  const src = regExpSourceGet.call(value);
  let flags = "";
  for (const [ch, getter] of REGEXP_FLAG_GETTERS) {
    if (getter.call(value)) flags += ch;
  }
  return clipPreview(`/${src}/${flags}`);
}

function isArrayBuffer(value) {
  if (typeof value !== "object" || value === null || isProxy(value) || !arrayBufferByteLengthGet) return false;
  try {
    arrayBufferByteLengthGet.call(value);
    return true;
  } catch {
    return false;
  }
}

function isDataView(value) {
  if (typeof value !== "object" || value === null || isProxy(value) || !dataViewByteLengthGet) return false;
  try {
    dataViewByteLengthGet.call(value);
    return true;
  } catch {
    return false;
  }
}

function isError(value) {
  if (typeof value !== "object" || value === null || isProxy(value)) return false;
  if (detectNativeError) {
    try {
      if (detectNativeError(value)) return true;
    } catch {
      // Fall through to prototype chain check.
    }
  }
  try {
    for (let proto = Object.getPrototypeOf(value); proto !== null; proto = Object.getPrototypeOf(proto)) {
      if (isProxy(proto)) return false;
      if (proto === Error.prototype) return true;
    }
  } catch {
    // Hostile prototype chain.
  }
  return false;
}

function makeMapEntry(key, value) {
  const wrapper = { key, value };
  mapEntryWrappers.add(wrapper);
  return wrapper;
}

function isMapEntryWrapper(value) {
  return typeof value === "object" && value !== null && mapEntryWrappers.has(value);
}

function safeDescriptor(obj, key) {
  if (isProxy(obj)) return undefined;
  try {
    return Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    return undefined;
  }
}

function lookupDataProp(obj, key) {
  try {
    for (let cur = obj; cur !== null && cur !== undefined; cur = Object.getPrototypeOf(cur)) {
      if (isProxy(cur)) return undefined;
      const desc = Object.getOwnPropertyDescriptor(cur, key);
      if (desc !== undefined) return "value" in desc ? desc.value : undefined;
    }
  } catch {
    // Hostile prototype chain.
  }
  return undefined;
}

function safeOwnKeys(obj) {
  if (isProxy(obj)) return [];
  try {
    return Object.keys(obj);
  } catch {
    return [];
  }
}

function ctorNameOf(obj) {
  if (isProxy(obj)) return "Proxy";
  try {
    const proto = Object.getPrototypeOf(obj);
    if (!proto || isProxy(proto)) return "Object";
    const desc = safeDescriptor(proto, "constructor");
    const ctor = desc && "value" in desc ? desc.value : undefined;
    if (typeof ctor === "function" && !isProxy(ctor)) {
      const nameDesc = safeDescriptor(ctor, "name");
      if (nameDesc && "value" in nameDesc && typeof nameDesc.value === "string" && nameDesc.value) {
        return nameDesc.value;
      }
    }
  } catch {
    // Hostile or revoked proxy.
  }
  return "Object";
}

function isArrayIndex(key, length) {
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < length && String(n) === key;
}

function namedKeysOf(value, forceArrayScan = false) {
  if (isProxy(value)) return [];
  if (isArray(value)) {
    const len = value.length;
    if (!forceArrayScan && len > MAX_EXTRA_PROP_SCAN) return [];
    return safeOwnKeys(value).filter((k) => !isArrayIndex(k, len));
  }
  if (typeof value === "function") {
    return safeOwnKeys(value).filter((k) => !FUNCTION_INTERNALS.has(k));
  }
  if (isError(value)) {
    const keys = [];
    const seen = new Set();
    for (const k of ERROR_PROPS) {
      if (safeDescriptor(value, k) !== undefined) {
        keys.push(k);
        seen.add(k);
      }
    }
    for (const k of safeOwnKeys(value)) {
      if (!seen.has(k)) keys.push(k);
    }
    return keys;
  }
  return safeOwnKeys(value);
}

/** O(columns) schema summary for Arrow, Polars and DuckDB results without scanning rows or invoking getters on plain objects. */
function tableInfo(value) {
  if (typeof value !== "object" || value === null || isProxy(value)) return null;
  try {
    // Verify data-property method descriptors first so ordinary objects with
    // `get schema()` or `get columnNames()` never have getters invoked.
    if (typeof lookupDataProp(value, "getChild") === "function" && isArrowTable(value)) {
      const columns = value.schema.fields.map((f) => ({ name: String(f.name), type: String(f.type ?? "unknown") }));
      return { rows: value.numRows, columns, typeName: ctorNameOf(value) || "Table" };
    }
    if (
      typeof lookupDataProp(value, "head") === "function" &&
      typeof lookupDataProp(value, "toRecords") === "function" &&
      isPolarsFrame(value)
    ) {
      const columns = Object.entries(value.schema).map(([name, dtype]) => ({
        name,
        type: polarsDeclared(dtype) ?? String(dtype ?? "unknown"),
      }));
      const rows = Number.isInteger(value.height) ? value.height : undefined;
      return { rows, columns, typeName: ctorNameOf(value) || "DataFrame" };
    }
    if (
      typeof lookupDataProp(value, "columnNames") === "function" &&
      typeof lookupDataProp(value, "columnTypes") === "function" &&
      typeof lookupDataProp(value, "getRowObjectsJS") === "function" &&
      typeof lookupDataProp(value, "getRowsJS") === "function" &&
      isDuckDBResult(value)
    ) {
      const names = value.columnNames();
      const types = value.columnTypes();
      const columns = names.map((name, i) => ({ name: String(name), type: String(types[i] ?? "unknown") }));
      return { rows: value.currentRowCount, columns, typeName: "DuckDBResult" };
    }
  } catch {
    // Treat as a regular object if probing fails.
  }
  return null;
}

// --- Formatting & inline previews -------------------------------------------

function formatString(str, maxChars = MAX_STRING_CHARS) {
  const clipped = str.length > maxChars ? `${str.slice(0, maxChars - 1)}…` : str;
  return JSON.stringify(clipped);
}

function formatNumber(n) {
  return Object.is(n, -0) ? "-0" : String(n);
}

function formatPrimitiveKey(key) {
  if (typeof key === "string") return formatString(key, 60);
  if (typeof key === "number") return formatNumber(key);
  if (typeof key === "bigint") return `${key}n`;
  if (typeof key === "symbol") return Symbol.prototype.toString.call(key);
  return String(key);
}

function clipPreview(text, maxChars = MAX_PREVIEW_CHARS) {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/** Concise inline value preview, bounded in depth, item count and length. */
export function previewValue(value, depth = 0, seen = new Set()) {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  const t = typeof value;
  if (t === "string") return formatString(value, depth === 0 ? MAX_STRING_CHARS : 32);
  if (t === "number") return formatNumber(value);
  if (t === "boolean") return String(value);
  if (t === "bigint") return `${value}n`;
  if (t === "symbol") return Symbol.prototype.toString.call(value);
  if (isProxy(value)) return t === "function" ? "Proxy(function)" : "Proxy";
  if (t === "function") return `ƒ ${signatureOf(value)}`;

  if (seen.has(value)) return "[Circular]";

  if (isMapEntryWrapper(value)) {
    return clipPreview(`${previewValue(value.key, 1, seen)} → ${previewValue(value.value, 1, seen)}`);
  }

  if (isDate(value)) {
    const ms = dateGetTime.call(value);
    return Number.isNaN(ms) ? "Invalid Date" : dateToISOString.call(value);
  }
  if (isRegExp(value)) return formatRegExp(value);

  if (isError(value)) {
    const nameDesc = safeDescriptor(value, "name");
    const msgDesc = safeDescriptor(value, "message");
    const name = nameDesc && "value" in nameDesc && typeof nameDesc.value === "string"
      ? nameDesc.value
      : ctorNameOf(value);
    const msg = msgDesc && "value" in msgDesc && typeof msgDesc.value === "string" ? msgDesc.value : "";
    return clipPreview(msg ? `${name}: ${msg}` : name);
  }

  if (isArrayBuffer(value)) {
    return `ArrayBuffer(${arrayBufferByteLengthGet.call(value).toLocaleString("en-US")})`;
  }
  if (isDataView(value)) {
    return `DataView(${dataViewByteLengthGet.call(value).toLocaleString("en-US")})`;
  }

  if (depth > 0) {
    if (isArray(value)) return value.length === 0 ? "[]" : `[…${value.length}]`;
    if (isTypedArray(value)) return `${ctorNameOf(value)}(${typedArrayLengthGet.call(value)})`;
    if (isMap(value)) return `Map(${mapSizeGet.call(value).toLocaleString("en-US")})`;
    if (isSet(value)) return `Set(${setSizeGet.call(value).toLocaleString("en-US")})`;
    const table = tableInfo(value);
    if (table) {
      const rowText = typeof table.rows === "number" ? table.rows.toLocaleString("en-US") : "?";
      return `${table.typeName} · ${rowText}×${table.columns.length}`;
    }
    const keys = safeOwnKeys(value);
    if (keys.length === 0) return "{}";
    const head = keys.slice(0, 2).join(", ");
    return `{${head}${keys.length > 2 ? ", …" : ""}}`;
  }

  seen.add(value);
  try {
    if (isArray(value)) {
      const len = value.length;
      if (len === 0) return "[]";
      const parts = [];
      const limit = Math.min(len, MAX_PREVIEW_ITEMS);
      for (let i = 0; i < limit; i++) {
        const desc = safeDescriptor(value, i);
        parts.push(!desc ? "<empty>" : "value" in desc ? previewValue(desc.value, 1, seen) : "(...)");
      }
      if (len > limit) parts.push("…");
      return clipPreview(`[${parts.join(", ")}]`);
    }

    if (isTypedArray(value)) {
      const len = typedArrayLengthGet.call(value);
      if (len === 0) return "[]";
      const parts = [];
      const limit = Math.min(len, MAX_PREVIEW_ITEMS);
      for (let i = 0; i < limit; i++) parts.push(previewValue(value[i], 1, seen));
      if (len > limit) parts.push("…");
      return clipPreview(`[${parts.join(", ")}]`);
    }

    if (isMap(value)) {
      const size = mapSizeGet.call(value);
      if (size === 0) return "Map(0) {}";
      const parts = [];
      let i = 0;
      for (const [k, v] of mapEntries.call(value)) {
        if (i++ >= 2) break;
        parts.push(`${previewValue(k, 1, seen)} → ${previewValue(v, 1, seen)}`);
      }
      if (size > 2) parts.push("…");
      return clipPreview(`{${parts.join(", ")}}`);
    }

    if (isSet(value)) {
      const size = setSizeGet.call(value);
      if (size === 0) return "Set(0) {}";
      const parts = [];
      let i = 0;
      for (const v of setValues.call(value)) {
        if (i++ >= 3) break;
        parts.push(previewValue(v, 1, seen));
      }
      if (size > 3) parts.push("…");
      return clipPreview(`{${parts.join(", ")}}`);
    }

    const table = tableInfo(value);
    if (table) {
      const rowText = typeof table.rows === "number" ? table.rows.toLocaleString("en-US") : "?";
      return `${table.typeName} · ${rowText}×${table.columns.length}`;
    }

    const keys = safeOwnKeys(value);
    if (keys.length === 0) return "{}";
    const parts = [];
    const limit = Math.min(keys.length, 3);
    for (let i = 0; i < limit; i++) {
      const k = keys[i];
      const desc = safeDescriptor(value, k);
      if (!desc) continue;
      const vText = "value" in desc ? previewValue(desc.value, 1, seen) : "(...)";
      parts.push(`${k}: ${vText}`);
    }
    if (keys.length > limit) parts.push("…");
    return clipPreview(`{${parts.join(", ")}}`);
  } finally {
    seen.delete(value);
  }
}

/**
 * Full metadata summary for a single JS value, without invoking getters,
 * Proxy traps, or user iterators. Shared by inspectVariables, variables, and evaluate.
 */
export function describeVariable(value) {
  if (value === null) return { value: "null", type: "null", collectionKind: "primitive", expandable: false };
  if (value === undefined) return { value: "undefined", type: "undefined", collectionKind: "primitive", expandable: false };

  const t = typeof value;
  if (t !== "object" && t !== "function") {
    return { value: previewValue(value), type: t, collectionKind: "primitive", expandable: false };
  }

  if (isProxy(value)) {
    return {
      value: t === "function" ? "Proxy(function)" : "Proxy",
      type: "Proxy",
      collectionKind: "object",
      expandable: false,
    };
  }

  if (isMapEntryWrapper(value)) {
    return {
      value: previewValue(value),
      type: "MapEntry",
      collectionKind: "map-entry",
      namedVariables: 2,
      expandable: true,
    };
  }

  if (t === "function") {
    const own = namedKeysOf(value);
    return {
      value: previewValue(value),
      type: "function",
      collectionKind: "function",
      ...(own.length > 0 ? { namedVariables: own.length } : {}),
      expandable: own.length > 0,
    };
  }

  if (isDate(value)) {
    const own = safeOwnKeys(value);
    return {
      value: previewValue(value),
      type: "Date",
      collectionKind: "date",
      ...(own.length > 0 ? { namedVariables: own.length } : {}),
      expandable: own.length > 0,
    };
  }

  if (isRegExp(value)) {
    const own = safeOwnKeys(value);
    return {
      value: previewValue(value),
      type: "RegExp",
      collectionKind: "regexp",
      ...(own.length > 0 ? { namedVariables: own.length } : {}),
      expandable: own.length > 0,
    };
  }

  if (isArray(value)) {
    const len = value.length;
    const named = namedKeysOf(value).length;
    return {
      value: previewValue(value),
      type: "Array",
      collectionKind: "array",
      indexedVariables: len,
      ...(named > 0 ? { namedVariables: named } : {}),
      expandable: len > 0 || named > 0,
    };
  }

  if (isTypedArray(value)) {
    const len = typedArrayLengthGet.call(value);
    return {
      value: previewValue(value),
      type: ctorNameOf(value),
      collectionKind: "typedarray",
      indexedVariables: len,
      expandable: len > 0,
    };
  }

  if (isMap(value)) {
    const size = mapSizeGet.call(value);
    return {
      value: previewValue(value),
      type: "Map",
      collectionKind: "map",
      indexedVariables: size,
      expandable: size > 0,
    };
  }

  if (isSet(value)) {
    const size = setSizeGet.call(value);
    return {
      value: previewValue(value),
      type: "Set",
      collectionKind: "set",
      indexedVariables: size,
      expandable: size > 0,
    };
  }

  if (isArrayBuffer(value) || isDataView(value)) {
    return {
      value: previewValue(value),
      type: ctorNameOf(value),
      collectionKind: "object",
      expandable: false,
    };
  }

  if (!isError(value)) {
    const table = tableInfo(value);
    if (table) {
      return {
        value: previewValue(value),
        type: table.typeName,
        collectionKind: "table",
        namedVariables: table.columns.length,
        expandable: table.columns.length > 0,
      };
    }
  }

  const keys = namedKeysOf(value);
  return {
    value: previewValue(value),
    type: ctorNameOf(value),
    collectionKind: "object",
    namedVariables: keys.length,
    expandable: keys.length > 0,
  };
}

// --- Child evaluation expressions -------------------------------------------

function propEvaluateName(parentExpr, key) {
  if (!parentExpr) return undefined;
  return IDENTIFIER.test(key) ? `${parentExpr}.${key}` : `${parentExpr}[${JSON.stringify(key)}]`;
}

function mapKeyEvaluateName(parentExpr, key) {
  if (!parentExpr) return undefined;
  if (typeof key === "string") return `${parentExpr}.get(${JSON.stringify(key)})`;
  if (typeof key === "number" && Number.isFinite(key)) return `${parentExpr}.get(${formatNumber(key)})`;
  if (typeof key === "boolean" || key === null || key === undefined) return `${parentExpr}.get(${String(key)})`;
  if (typeof key === "bigint") return `${parentExpr}.get(${key}n)`;
  return undefined;
}

// --- Child entry extraction, filtering, sorting and slicing -----------------

function clampStart(start) {
  return typeof start === "number" && Number.isFinite(start) && start > 0 ? Math.floor(start) : 0;
}

function clampCount(count) {
  // Per DAP VariablesArguments.count, missing or 0 returns all (capped to DEFAULT_PAGE here).
  if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return DEFAULT_PAGE;
  return Math.min(Math.floor(count), MAX_PAGE);
}

function buildEntry(name, value, entryKind, evaluateName, refs, opts = {}) {
  if (opts.accessor) {
    return {
      name,
      value: "(...)",
      type: "getter",
      collectionKind: "primitive",
      entryKind: "getter",
      expandable: false,
      ...(evaluateName ? { evaluateName } : {}),
    };
  }
  if (opts.empty) {
    return {
      name,
      value: "<empty>",
      type: "empty",
      collectionKind: "primitive",
      entryKind: "index",
      expandable: false,
    };
  }
  const desc = describeVariable(value);
  let refIndex = -1;
  if (desc.expandable) {
    refIndex = refs.length;
    refs.push(value);
  }
  return {
    name,
    ...desc,
    entryKind,
    ...(evaluateName ? { evaluateName } : {}),
    ...(refIndex >= 0 ? { refIndex } : {}),
  };
}

function makeRawEntries(container, filter, parentExpr, limit) {
  const entries = [];
  let total = 0;
  let truncated = false;

  if (isMapEntryWrapper(container)) {
    total = 2;
    if (filter !== "indexed") {
      entries.push({ name: "key", sortKey: "key", raw: container.key, entryKind: "property" });
      entries.push({ name: "value", sortKey: "value", raw: container.value, entryKind: "property" });
    }
    return { entries, total: filter === "indexed" ? 0 : total, truncated };
  }

  if (isArray(container)) {
    const len = container.length;
    const named = filter === "indexed" ? [] : namedKeysOf(container, filter === "named");
    const indexedTotal = filter === "named" ? 0 : len;
    total = indexedTotal + named.length;
    const capIndexed = Math.min(indexedTotal, limit);
    if (indexedTotal > capIndexed) truncated = true;
    for (let i = 0; i < capIndexed; i++) {
      const desc = safeDescriptor(container, i);
      entries.push({
        name: String(i),
        sortKey: i,
        raw: desc && "value" in desc ? desc.value : undefined,
        empty: !desc,
        accessor: !!desc && !("value" in desc),
        entryKind: "index",
        evaluateName: parentExpr ? `${parentExpr}[${i}]` : undefined,
      });
    }
    const remaining = limit - entries.length;
    if (named.length > remaining) truncated = true;
    for (let i = 0; i < Math.min(named.length, remaining); i++) {
      const k = named[i];
      const desc = safeDescriptor(container, k);
      if (!desc) continue;
      entries.push({
        name: k,
        sortKey: k,
        raw: "value" in desc ? desc.value : undefined,
        accessor: !("value" in desc),
        entryKind: "property",
        evaluateName: propEvaluateName(parentExpr, k),
      });
    }
    return { entries, total, truncated };
  }

  if (isTypedArray(container)) {
    if (filter === "named") return { entries, total: 0, truncated };
    total = typedArrayLengthGet.call(container);
    const cap = Math.min(total, limit);
    truncated = total > cap;
    for (let i = 0; i < cap; i++) {
      entries.push({
        name: String(i),
        sortKey: i,
        raw: container[i],
        entryKind: "index",
        evaluateName: parentExpr ? `${parentExpr}[${i}]` : undefined,
      });
    }
    return { entries, total, truncated };
  }

  if (isMap(container)) {
    if (filter === "named") return { entries, total: 0, truncated };
    total = mapSizeGet.call(container);
    truncated = total > limit;
    let i = 0;
    for (const [k, v] of mapEntries.call(container)) {
      if (i >= limit) break;
      if (isObjectLike(k)) {
        const wrapper = makeMapEntry(k, v);
        entries.push({
          name: `[${i}]`,
          sortKey: i,
          raw: wrapper,
          entryKind: "map-entry-object-key",
        });
      } else {
        const formattedKey = formatPrimitiveKey(k);
        entries.push({
          name: formattedKey,
          sortKey: typeof k === "number" ? k : formattedKey,
          raw: v,
          entryKind: "map-entry",
          evaluateName: mapKeyEvaluateName(parentExpr, k),
        });
      }
      i++;
    }
    return { entries, total, truncated };
  }

  if (isSet(container)) {
    if (filter === "named") return { entries, total: 0, truncated };
    total = setSizeGet.call(container);
    truncated = total > limit;
    let i = 0;
    for (const v of setValues.call(container)) {
      if (i >= limit) break;
      entries.push({
        name: String(i),
        sortKey: i,
        raw: v,
        entryKind: "index",
      });
      i++;
    }
    return { entries, total, truncated };
  }

  const table = isError(container) ? null : tableInfo(container);
  if (table) {
    if (filter === "indexed") return { entries, total: 0, truncated };
    total = table.columns.length;
    const cap = Math.min(total, limit);
    truncated = total > cap;
    for (let i = 0; i < cap; i++) {
      const col = table.columns[i];
      entries.push({ name: col.name, sortKey: col.name, raw: col.type, entryKind: "column", column: true });
    }
    return { entries, total, truncated };
  }

  // Plain Object, class instance, Error, Date/RegExp/Function with own props.
  if (filter === "indexed") return { entries, total: 0, truncated };
  const keys = namedKeysOf(container);
  total = keys.length;
  const cap = Math.min(total, limit);
  truncated = total > cap;
  for (let i = 0; i < cap; i++) {
    const k = keys[i];
    const desc = safeDescriptor(container, k);
    if (!desc) continue;
    entries.push({
      name: k,
      sortKey: k,
      raw: "value" in desc ? desc.value : undefined,
      accessor: !("value" in desc),
      entryKind: "property",
      evaluateName: propEvaluateName(parentExpr, k),
    });
  }
  return { entries, total, truncated };
}

/** O(start + count) direct slice when no filter query or sort is active. */
function fastSlice(container, filter, start, count, parentExpr) {
  const refs = [];
  const items = [];
  const end = start + count;

  if (isMapEntryWrapper(container)) {
    if (filter === "indexed") return { total: 0, totalMatched: 0, truncated: false, items, refs };
    const all = [
      ["key", container.key],
      ["value", container.value],
    ];
    for (let i = start; i < Math.min(end, all.length); i++) {
      items.push(buildEntry(all[i][0], all[i][1], "property", undefined, refs));
    }
    return { total: 2, totalMatched: 2, truncated: false, items, refs };
  }

  if (isArray(container)) {
    const len = container.length;
    const named = filter === "indexed" ? [] : namedKeysOf(container, filter === "named");
    const indexedTotal = filter === "named" ? 0 : len;
    const total = indexedTotal + named.length;
    for (let i = start; i < Math.min(end, indexedTotal); i++) {
      const desc = safeDescriptor(container, i);
      items.push(
        buildEntry(
          String(i),
          desc && "value" in desc ? desc.value : undefined,
          "index",
          parentExpr ? `${parentExpr}[${i}]` : undefined,
          refs,
          { empty: !desc, accessor: !!desc && !("value" in desc) },
        ),
      );
    }
    const namedStart = Math.max(0, start - indexedTotal);
    const namedEnd = Math.min(named.length, end - indexedTotal);
    for (let i = namedStart; i < namedEnd; i++) {
      const k = named[i];
      const desc = safeDescriptor(container, k);
      if (!desc) continue;
      items.push(
        buildEntry(k, "value" in desc ? desc.value : undefined, "property", propEvaluateName(parentExpr, k), refs, {
          accessor: !("value" in desc),
        }),
      );
    }
    return { total, totalMatched: total, truncated: false, items, refs };
  }

  if (isTypedArray(container)) {
    if (filter === "named") return { total: 0, totalMatched: 0, truncated: false, items, refs };
    const total = typedArrayLengthGet.call(container);
    for (let i = start; i < Math.min(end, total); i++) {
      items.push(
        buildEntry(String(i), container[i], "index", parentExpr ? `${parentExpr}[${i}]` : undefined, refs),
      );
    }
    return { total, totalMatched: total, truncated: false, items, refs };
  }

  if (isMap(container)) {
    if (filter === "named") return { total: 0, totalMatched: 0, truncated: false, items, refs };
    const total = mapSizeGet.call(container);
    let i = 0;
    for (const [k, v] of mapEntries.call(container)) {
      if (i >= end) break;
      if (i >= start) {
        if (isObjectLike(k)) {
          const wrapper = makeMapEntry(k, v);
          items.push(buildEntry(`[${i}]`, wrapper, "map-entry-object-key", undefined, refs));
        } else {
          items.push(buildEntry(formatPrimitiveKey(k), v, "map-entry", mapKeyEvaluateName(parentExpr, k), refs));
        }
      }
      i++;
    }
    return { total, totalMatched: total, truncated: false, items, refs };
  }

  if (isSet(container)) {
    if (filter === "named") return { total: 0, totalMatched: 0, truncated: false, items, refs };
    const total = setSizeGet.call(container);
    let i = 0;
    for (const v of setValues.call(container)) {
      if (i >= end) break;
      if (i >= start) items.push(buildEntry(String(i), v, "index", undefined, refs));
      i++;
    }
    return { total, totalMatched: total, truncated: false, items, refs };
  }

  const table = isError(container) ? null : tableInfo(container);
  if (table) {
    if (filter === "indexed") return { total: 0, totalMatched: 0, truncated: false, items, refs };
    const total = table.columns.length;
    for (let i = start; i < Math.min(end, total); i++) {
      const col = table.columns[i];
      items.push({
        name: col.name,
        value: col.type,
        type: "column",
        collectionKind: "primitive",
        entryKind: "column",
        expandable: false,
      });
    }
    return { total, totalMatched: total, truncated: false, items, refs };
  }

  if (filter === "indexed") return { total: 0, totalMatched: 0, truncated: false, items, refs };
  const keys = namedKeysOf(container);
  const total = keys.length;
  for (let i = start; i < Math.min(end, total); i++) {
    const k = keys[i];
    const desc = safeDescriptor(container, k);
    if (!desc) continue;
    items.push(
      buildEntry(k, "value" in desc ? desc.value : undefined, "property", propEvaluateName(parentExpr, k), refs, {
        accessor: !("value" in desc),
      }),
    );
  }
  return { total, totalMatched: total, truncated: false, items, refs };
}

function compareSortKeys(a, b, sortDir) {
  const aNan = typeof a === "number" && Number.isNaN(a);
  const bNan = typeof b === "number" && Number.isNaN(b);
  if (aNan || bNan) return aNan === bNan ? 0 : aNan ? 1 : -1;
  if (typeof a === "number" && typeof b === "number") return sortDir * (a < b ? -1 : a > b ? 1 : 0);
  return sortDir * collator.compare(String(a), String(b));
}

function compareSortValues(a, b, sortDir) {
  if (a.empty || b.empty) return a.empty === b.empty ? 0 : a.empty ? 1 : -1;
  if (a.accessor || b.accessor) return a.accessor === b.accessor ? 0 : a.accessor ? 1 : -1;
  const av = a.raw;
  const bv = b.raw;
  const aNil = av === null || av === undefined || (typeof av === "number" && Number.isNaN(av));
  const bNil = bv === null || bv === undefined || (typeof bv === "number" && Number.isNaN(bv));
  if (aNil || bNil) return aNil === bNil ? 0 : aNil ? 1 : -1;
  if (typeof av === "number" && typeof bv === "number") return sortDir * (av < bv ? -1 : av > bv ? 1 : 0);
  if (typeof av === "bigint" && typeof bv === "bigint") return sortDir * (av < bv ? -1 : av > bv ? 1 : 0);
  if (typeof av === "boolean" && typeof bv === "boolean") return sortDir * (Number(av) - Number(bv));
  a.preview ??= previewValue(av);
  b.preview ??= previewValue(bv);
  return sortDir * collator.compare(a.preview, b.preview);
}

/**
 * Slices, optionally filters and sorts a container's children.
 * Returns `{ meta, refs }` where `refs` holds only the expandable JS values
 * on the requested page so CDP callers allocate remote handles only for
 * visible expandable rows.
 */
export function sliceVariable(container, options = {}) {
  const filter = options.filter === "indexed" || options.filter === "named" ? options.filter : undefined;
  const start = clampStart(options.start);
  const count = clampCount(options.count);
  const query = typeof options.query === "string" ? options.query.trim().toLowerCase() : "";
  const sortBy = options.sortBy === "key" || options.sortBy === "value" ? options.sortBy : "natural";
  const sortDir = options.sortDir === "desc" ? -1 : 1;
  const parentExpr = typeof options.evaluateName === "string" && options.evaluateName ? options.evaluateName : undefined;
  const maxScan = typeof options.maxScan === "number" && options.maxScan > 0 ? Math.floor(options.maxScan) : MAX_SCAN;

  if (!isObjectLike(container) || isProxy(container)) {
    return { meta: { total: 0, totalMatched: 0, truncated: false, items: [] }, refs: [] };
  }

  if (!query && sortBy === "natural") {
    const { total, totalMatched, truncated, items, refs } = fastSlice(container, filter, start, count, parentExpr);
    return { meta: { total, totalMatched, truncated, items }, refs };
  }

  const { entries, total, truncated } = makeRawEntries(container, filter, parentExpr, maxScan);
  let matched = entries;

  if (query) {
    matched = entries.filter((e) => {
      if (e.name.toLowerCase().includes(query)) return true;
      if (e.column) return String(e.raw).toLowerCase().includes(query);
      if (e.accessor) return "getter".includes(query) || "(...)".includes(query);
      if (e.empty) return "empty".includes(query);
      const preview = previewValue(e.raw);
      e.preview = preview;
      if (preview.toLowerCase().includes(query)) return true;
      const type = isObjectLike(e.raw) ? ctorNameOf(e.raw) : typeof e.raw;
      return type.toLowerCase().includes(query);
    });
  }

  if (sortBy === "key") {
    matched = [...matched].sort((a, b) => compareSortKeys(a.sortKey, b.sortKey, sortDir));
  } else if (sortBy === "value") {
    matched = [...matched].sort((a, b) => compareSortValues(a, b, sortDir));
  }

  const totalMatched = matched.length;
  const page = matched.slice(start, start + count);
  const refs = [];
  const items = page.map((e) => {
    if (e.column) {
      return {
        name: e.name,
        value: String(e.raw),
        type: "column",
        collectionKind: "primitive",
        entryKind: "column",
        expandable: false,
      };
    }
    return buildEntry(e.name, e.raw, e.entryKind, e.evaluateName, refs, {
      accessor: e.accessor,
      empty: e.empty,
    });
  });

  return { meta: { total, totalMatched, truncated, items }, refs };
}

/** Convenience wrapper for CDP Runtime.callFunctionOn: returns JSON metadata + live refs array. */
export function sliceVariableForCdp(container, options = {}) {
  const { meta, refs } = sliceVariable(container, options);
  return { metaJson: JSON.stringify(meta), refs };
}

/** Convenience wrapper for CDP Runtime.callFunctionOn: returns JSON description for one value. */
export function describeVariableForCdp(value) {
  return JSON.stringify(describeVariable(value));
}

/** True when `value` is a Proxy according to the configured runtime detector. */
export function isProxyValue(value) {
  return isProxy(value);
}

function lookupInspectProperty(target, key) {
  if (target === null || target === undefined) return { found: false, reason: "missing", name: key };
  if (isProxy(target)) return { found: false, reason: "proxy", name: key };
  let cur;
  try {
    cur = Object(target);
  } catch {
    return { found: false, reason: "missing", name: key };
  }
  while (cur !== null) {
    if (isProxy(cur)) return { found: false, reason: "proxy", name: key };
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(cur, key);
    } catch {
      return { found: false, reason: "missing", name: key };
    }
    if (desc !== undefined) {
      if (!("value" in desc)) return { found: false, reason: "accessor", name: key };
      return { found: true, value: desc.value };
    }
    try {
      cur = Object.getPrototypeOf(cur);
    } catch {
      return { found: false, reason: "missing", name: key };
    }
  }
  return { found: false, reason: "missing", name: key };
}

function parseQuotedString(text, start) {
  const quote = text[start];
  if (quote !== '"' && quote !== "'") return null;
  let i = start + 1;
  if (quote === '"') {
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        try {
          return { value: JSON.parse(text.slice(start, i + 1)), end: i + 1 };
        } catch {
          return null;
        }
      }
      i++;
    }
    return null;
  }
  let out = "";
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      if (i + 1 >= text.length) return null;
      const next = text[i + 1];
      if (next === "'" || next === '"' || next === "\\") {
        out += next;
        i += 2;
      } else if (next === "n") {
        out += "\n";
        i += 2;
      } else if (next === "r") {
        out += "\r";
        i += 2;
      } else if (next === "t") {
        out += "\t";
        i += 2;
      } else if (next === "b") {
        out += "\b";
        i += 2;
      } else if (next === "f") {
        out += "\f";
        i += 2;
      } else if (next === "v") {
        out += "\v";
        i += 2;
      } else if (next === "0") {
        out += "\0";
        i += 2;
      } else if (next === "x") {
        const hex = text.slice(i + 2, i + 4);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else if (next === "u") {
        if (text[i + 2] === "{") {
          const close = text.indexOf("}", i + 3);
          if (close === -1) return null;
          const hex = text.slice(i + 3, close);
          if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
          const cp = parseInt(hex, 16);
          if (cp > 0x10ffff) return null;
          out += String.fromCodePoint(cp);
          i = close + 1;
        } else {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
        }
      } else {
        out += next;
        i += 2;
      }
      continue;
    }
    if (ch === "'") return { value: out, end: i + 1 };
    out += ch;
    i++;
  }
  return null;
}

function parseMapPrimitiveArg(text, start) {
  let i = start;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (i >= text.length) return null;
  if (text[i] === '"' || text[i] === "'") return parseQuotedString(text, i);
  const tail = text.slice(i);
  const kw = /^(true|false|null|undefined)(?=[\s)])/.exec(tail);
  if (kw) {
    const val = kw[1] === "true" ? true : kw[1] === "false" ? false : kw[1] === "null" ? null : undefined;
    return { value: val, end: i + kw[1].length };
  }
  const big = /^(-?\d+)n(?=[\s)])/.exec(tail);
  if (big) {
    try {
      return { value: BigInt(big[1]), end: i + big[0].length };
    } catch {
      return null;
    }
  }
  const num = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?(?=[\s)])/.exec(tail);
  if (num) {
    const n = Number(num[0]);
    if (!Number.isFinite(n)) return null;
    return { value: n, end: i + num[0].length };
  }
  return null;
}

/**
 * Resolves a variable inspect path (`foo`, `a.b[0]["k"].get("m")`) from `root`
 * without executing code, invoking getters, or firing Proxy traps.
 */
export function resolveInspectPath(expr, root = globalThis) {
  if (typeof expr !== "string") return { found: false, reason: "invalid" };
  const s = expr.trim();
  if (!s) return { found: false, reason: "invalid" };
  const rootMatch = /^[A-Za-z_$][\w$]*/.exec(s);
  if (!rootMatch) return { found: false, reason: "invalid" };
  const rootName = rootMatch[0];
  let pos = rootName.length;
  let cur;
  if (rootName === "globalThis" && safeDescriptor(root, "globalThis") === undefined) {
    cur = root;
  } else {
    const first = lookupInspectProperty(root, rootName);
    if (!first.found) return first;
    cur = first.value;
  }

  while (pos < s.length) {
    const ch = s[pos];
    if (ch === ".") {
      pos++;
      const identMatch = /^[A-Za-z_$][\w$]*/.exec(s.slice(pos));
      if (!identMatch) return { found: false, reason: "invalid" };
      const ident = identMatch[0];
      pos += ident.length;
      if (ident === "get" && s[pos] === "(") {
        pos++;
        const arg = parseMapPrimitiveArg(s, pos);
        if (!arg) return { found: false, reason: "invalid" };
        pos = arg.end;
        while (pos < s.length && /\s/.test(s[pos])) pos++;
        if (s[pos] !== ")") return { found: false, reason: "invalid" };
        pos++;
        if (isProxy(cur)) return { found: false, reason: "proxy", name: "get" };
        if (!isMap(cur)) return { found: false, reason: "invalid" };
        if (!mapHas.call(cur, arg.value)) return { found: false, reason: "missing" };
        cur = mapGet.call(cur, arg.value);
        continue;
      }
      if (pos < s.length && s[pos] !== "." && s[pos] !== "[") {
        return { found: false, reason: "invalid" };
      }
      const step = lookupInspectProperty(cur, ident);
      if (!step.found) return step;
      cur = step.value;
    } else if (ch === "[") {
      pos++;
      while (pos < s.length && /\s/.test(s[pos])) pos++;
      let key;
      if (s[pos] === '"' || s[pos] === "'") {
        const parsed = parseQuotedString(s, pos);
        if (!parsed) return { found: false, reason: "invalid" };
        key = parsed.value;
        pos = parsed.end;
      } else {
        const idxMatch = /^(?:0|[1-9]\d*)/.exec(s.slice(pos));
        if (!idxMatch) return { found: false, reason: "invalid" };
        key = idxMatch[0];
        pos += key.length;
      }
      while (pos < s.length && /\s/.test(s[pos])) pos++;
      if (s[pos] !== "]") return { found: false, reason: "invalid" };
      pos++;
      const step = lookupInspectProperty(cur, key);
      if (!step.found) return step;
      cur = step.value;
    } else {
      return { found: false, reason: "invalid" };
    }
  }
  return { found: true, value: cur };
}
