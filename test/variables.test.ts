import { test } from "node:test";
import assert from "node:assert/strict";
import { describeVariable, previewValue, sliceVariable } from "../runtime/variables.mjs";

test("describes primitives, special numbers, symbols and long strings", () => {
  assert.deepEqual(describeVariable(null), { value: "null", type: "null", collectionKind: "primitive", expandable: false });
  assert.deepEqual(describeVariable(undefined), { value: "undefined", type: "undefined", collectionKind: "primitive", expandable: false });
  assert.deepEqual(describeVariable(true), { value: "true", type: "boolean", collectionKind: "primitive", expandable: false });
  assert.deepEqual(describeVariable(-0), { value: "-0", type: "number", collectionKind: "primitive", expandable: false });
  assert.deepEqual(describeVariable(42n), { value: "42n", type: "bigint", collectionKind: "primitive", expandable: false });
  assert.deepEqual(describeVariable(Symbol("id")), { value: "Symbol(id)", type: "symbol", collectionKind: "primitive", expandable: false });
  assert.deepEqual(describeVariable("2223"), { value: '"2223"', type: "string", collectionKind: "primitive", expandable: false });

  const long = "a".repeat(300);
  const desc = describeVariable(long);
  assert.equal(desc.type, "string");
  assert.ok(desc.value.endsWith('…"'));
  assert.ok(desc.value.length <= 205);
});

test("arrays omit length, support sparse slots, index getters, named extras and paging", () => {
  const pilotIds = ["2223", "4351", "3076", "3839", "2498"];
  const desc = describeVariable(pilotIds);
  assert.equal(desc.type, "Array");
  assert.equal(desc.collectionKind, "array");
  assert.equal(desc.indexedVariables, 5);
  assert.equal(desc.expandable, true);
  assert.equal(desc.value, '["2223", "4351", "3076", "3839", …]');

  const sliced = sliceVariable(pilotIds, { evaluateName: "pilotIds" });
  assert.equal(sliced.meta.total, 5);
  assert.deepEqual(sliced.meta.items.map((i) => i.name), ["0", "1", "2", "3", "4"]);
  assert.ok(!sliced.meta.items.some((i) => i.name === "length"), "length is omitted");
  assert.equal(sliced.meta.items[0].evaluateName, "pilotIds[0]");
  assert.equal(sliced.refs.length, 0);

  // Empty array has no dead expand chevron.
  assert.equal(describeVariable([]).expandable, false);

  // Sparse array + getter on index never invokes getter.
  let getterCalls = 0;
  const weird: unknown[] = new Array(3);
  weird[0] = "ok";
  Object.defineProperty(weird, 2, {
    enumerable: true,
    get() {
      getterCalls++;
      return "boom";
    },
  });
  (weird as unknown as Record<string, unknown>).label = "extra";
  assert.match(previewValue(weird), /\["ok", <empty>, \(\.\.\.\)\]/);
  const res = sliceVariable(weird);
  assert.equal(getterCalls, 0);
  assert.equal(res.meta.total, 4);
  assert.equal(res.meta.items[1].value, "<empty>");
  assert.equal(res.meta.items[2].type, "getter");
  assert.equal(res.meta.items[3].name, "label");

  // DAP filter="indexed" vs filter="named", count=0 returns default page, and start/count across indexed->named boundary.
  assert.equal(sliceVariable(weird, { filter: "indexed" }).meta.total, 3);
  assert.deepEqual(sliceVariable(weird, { filter: "named" }).meta.items.map((i) => i.name), ["label"]);
  assert.equal(sliceVariable(weird, { count: 0 }).meta.items.length, 4);
  const boundary = sliceVariable(weird, { start: 2, count: 2, evaluateName: "weird" });
  assert.equal(boundary.meta.total, 4);
  assert.deepEqual(boundary.meta.items.map((i) => [i.name, i.entryKind, i.evaluateName]), [
    ["2", "getter", "weird[2]"],
    ["label", "property", "weird.label"],
  ]);

  // Arrays larger than MAX_EXTRA_PROP_SCAN (10,000) skip scanning extra named keys by default,
  // keeping describeVariable and fastSlice O(start + count), while filter: "named" still scans them.
  const large = Array.from({ length: 10_005 }, (_, i) => i);
  (large as unknown as Record<string, unknown>).tag = "extra";
  const largeDesc = describeVariable(large);
  assert.equal(largeDesc.indexedVariables, 10_005);
  assert.equal(largeDesc.namedVariables, undefined);
  const largePage = sliceVariable(large, { start: 0, count: 5 });
  assert.equal(largePage.meta.total, 10_005);
  assert.deepEqual(largePage.meta.items.map((i) => i.name), ["0", "1", "2", "3", "4"]);
  const largeNamed = sliceVariable(large, { filter: "named" });
  assert.deepEqual(largeNamed.meta.items.map((i) => [i.name, i.value]), [["tag", '"extra"']]);
});

test("Map supports primitive keys, object keys, 50k paging, and ignores overridden iterators", () => {
  assert.equal(describeVariable(new Map()).expandable, false);

  const objKey = { id: 7 };
  const mixed = new Map<unknown, unknown>([
    ["1", { a: 1 }],
    [1, "numeric-one"],
    [objKey, { nested: true }],
  ]);
  // Override instance entries/iterator to verify brand-safe Map.prototype.entries is used.
  (mixed as unknown as Record<string, unknown>).entries = () => {
    throw new Error("should not run");
  };
  (mixed as unknown as Record<symbol, unknown>)[Symbol.iterator] = () => {
    throw new Error("should not run");
  };

  const desc = describeVariable(mixed);
  assert.equal(desc.type, "Map");
  assert.equal(desc.collectionKind, "map");
  assert.equal(desc.indexedVariables, 3);
  assert.equal(desc.expandable, true);

  const page = sliceVariable(mixed, { evaluateName: "mixed" });
  assert.equal(page.meta.total, 3);
  assert.equal(page.meta.items[0].name, '"1"');
  assert.equal(page.meta.items[0].entryKind, "map-entry");
  assert.equal(page.meta.items[0].evaluateName, 'mixed.get("1")');
  assert.equal(page.meta.items[0].refIndex, 0);
  assert.deepEqual(page.refs[0], { a: 1 });

  assert.equal(page.meta.items[1].name, "1");
  assert.equal(page.meta.items[1].evaluateName, "mixed.get(1)");
  assert.equal(page.meta.items[1].value, '"numeric-one"');

  // Object-key entry expands to { key, value }.
  assert.equal(page.meta.items[2].entryKind, "map-entry-object-key");
  const wrapperRefIdx = page.meta.items[2].refIndex;
  assert.equal(typeof wrapperRefIdx, "number");
  const entryChildren = sliceVariable(page.refs[wrapperRefIdx!]);
  assert.deepEqual(entryChildren.meta.items.map((i) => i.name), ["key", "value"]);
  assert.equal(entryChildren.refs[0], objKey);
  assert.deepEqual(entryChildren.refs[1], { nested: true });

  // 50,000-entry Map slices quickly and allocates refs only for the page.
  const huge = new Map<string, { n: number }>();
  for (let i = 0; i < 50_000; i++) huge.set(`k${i}`, { n: i });
  const t0 = performance.now();
  const slice = sliceVariable(huge, { start: 1000, count: 50, evaluateName: "huge" });
  const elapsed = performance.now() - t0;
  assert.equal(slice.meta.total, 50_000);
  assert.equal(slice.meta.items.length, 50);
  assert.equal(slice.refs.length, 50);
  assert.equal(slice.meta.items[0].name, '"k1000"');
  assert.equal(slice.meta.items[49].name, '"k1049"');
  assert.ok(elapsed < 500, `expected fast slice, took ${elapsed.toFixed(1)} ms`);
});

test("Set and TypedArray page cleanly", () => {
  const s = new Set(["SEA", "SFO", "LAX", "PDX"]);
  assert.equal(describeVariable(s).indexedVariables, 4);
  assert.equal(describeVariable(new Set()).expandable, false);
  const sPage = sliceVariable(s, { start: 1, count: 2 });
  assert.deepEqual(sPage.meta.items.map((i) => [i.name, i.value]), [["1", '"SFO"'], ["2", '"LAX"']]);

  const ta = new Float64Array([1.5, 2.5, 3.5, 4.5]);
  const taDesc = describeVariable(ta);
  assert.equal(taDesc.type, "Float64Array");
  assert.equal(taDesc.collectionKind, "typedarray");
  assert.equal(taDesc.indexedVariables, 4);
  const taPage = sliceVariable(ta, { start: 2, count: 2, evaluateName: "ta" });
  assert.deepEqual(taPage.meta.items.map((i) => [i.name, i.value, i.evaluateName]), [
    ["2", "3.5", "ta[2]"],
    ["3", "4.5", "ta[3]"],
  ]);
});

test("objects, getters, circulars, Dates, RegExps, Errors, Functions and Proxies trigger zero traps or getters", () => {
  let calls = 0;
  const obj: Record<string, unknown> = { a: 1 };
  Object.defineProperty(obj, "danger", {
    enumerable: true,
    get() {
      calls++;
      return 999;
    },
  });
  Object.defineProperty(obj, Symbol.toStringTag, {
    get() {
      calls++;
      return "Map";
    },
  });
  Object.defineProperty(obj, "schema", {
    enumerable: false,
    get() {
      calls++;
      return { fields: [] };
    },
  });
  Object.defineProperty(obj, "columnNames", {
    enumerable: false,
    get() {
      calls++;
      return () => [];
    },
  });
  obj.self = obj; // circular
  const desc = describeVariable(obj);
  assert.equal(calls, 0, "describeVariable must not invoke Symbol.toStringTag, schema, columnNames, or own getters");
  assert.match(desc.value, /danger: \(\.\.\.\)/);
  assert.match(desc.value, /self: \[Circular\]/);
  const kids = sliceVariable(obj, { evaluateName: "obj" });
  assert.equal(calls, 0, "sliceVariable must not invoke getters");
  assert.equal(kids.meta.items.find((i) => i.name === "danger")?.type, "getter");
  assert.equal(kids.meta.items.find((i) => i.name === "a")?.evaluateName, "obj.a");

  // RegExp with overridden source/flags getters never triggers getters.
  const re = /abc/gi;
  Object.defineProperty(re, "source", { get() { calls++; return "bad"; } });
  Object.defineProperty(re, "flags", { get() { calls++; return "bad"; } });
  assert.equal(describeVariable(re).value, "/abc/gi");
  assert.equal(describeVariable(re).expandable, false);
  assert.equal(calls, 0);

  // Function with own name/length getters never triggers getters.
  const fnWithGetter = function base(x: number) { return x; };
  Object.defineProperty(fnWithGetter, "name", { get() { calls++; return "bad"; } });
  Object.defineProperty(fnWithGetter, "length", { get() { calls++; return 99; } });
  assert.match(describeVariable(fnWithGetter).value, /ƒ /);
  assert.equal(calls, 0);

  assert.equal(describeVariable({}).expandable, false);
  assert.equal(describeVariable(new Date("2026-01-02T03:04:05.000Z")).expandable, false);
  assert.equal(describeVariable(new Date("2026-01-02T03:04:05.000Z")).value, "2026-01-02T03:04:05.000Z");

  const err = new TypeError("bad input");
  const errDesc = describeVariable(err);
  assert.equal(errDesc.expandable, true);
  assert.match(errDesc.value, /TypeError: bad input/);
  const errKids = sliceVariable(err);
  assert.ok(errKids.meta.items.some((i) => i.name === "message"));

  function plainFn(x: number) {
    return x + 1;
  }
  assert.equal(describeVariable(plainFn).expandable, false);
  assert.match(describeVariable(plainFn).value, /plainFn\(x\)/);

  const taggedFn = Object.assign((x: number) => x, { version: 2 });
  assert.equal(describeVariable(taggedFn).expandable, true);
  assert.deepEqual(sliceVariable(taggedFn).meta.items.map((i) => i.name), ["version"]);

  // Live object and function Proxies fire ZERO traps.
  let proxyTraps = 0;
  const handler = new Proxy({}, {
    get(_t, trap) {
      return (...args: unknown[]) => {
        proxyTraps++;
        return (Reflect as unknown as Record<string, (...a: unknown[]) => unknown>)[String(trap)](...args);
      };
    },
  });
  const liveObjProxy = new Proxy({ a: 1 }, handler);
  const liveFnProxy = new Proxy(() => 1, handler);
  assert.equal(describeVariable(liveObjProxy).type, "Proxy");
  assert.equal(describeVariable(liveObjProxy).expandable, false);
  assert.equal(sliceVariable(liveObjProxy).meta.total, 0);
  assert.equal(describeVariable(liveFnProxy).type, "Proxy");
  assert.equal(previewValue(liveFnProxy), "Proxy(function)");
  assert.equal(proxyTraps, 0, "live Proxy inspection must trigger zero traps");

  // Revoked object and function Proxies (direct and nested inside Map) never throw.
  const revObj = Proxy.revocable({ a: 1 }, {});
  revObj.revoke();
  assert.equal(describeVariable(revObj.proxy).expandable, false);
  assert.equal(sliceVariable(revObj.proxy).meta.total, 0);

  const revFn = Proxy.revocable(() => {}, {});
  revFn.revoke();
  assert.equal(describeVariable(revFn.proxy).expandable, false);
  const mapWithRevoked = new Map<string, unknown>([["ok", 1], ["fn", revFn.proxy]]);
  const mapSlice = sliceVariable(mapWithRevoked);
  assert.equal(mapSlice.meta.total, 2);
  assert.equal(mapSlice.meta.items.length, 2);
});

test("table-like DataFrames (Polars, Arrow, DuckDB) summarize dimensions and expand to schema columns", () => {
  const polarsLike = {
    height: 122_675,
    schema: {
      timestamp: { toJSON: () => "Datetime" },
      airport: { toJSON: () => "Utf8" },
      delay: { toJSON: () => "Float64" },
    },
    head() {
      return this;
    },
    toRecords() {
      throw new Error("should not materialize rows");
    },
  };
  const desc = describeVariable(polarsLike);
  assert.equal(desc.collectionKind, "table");
  assert.equal(desc.namedVariables, 3);
  assert.match(desc.value, /122,675×3/);
  const cols = sliceVariable(polarsLike);
  assert.deepEqual(
    cols.meta.items.map((c) => [c.name, c.value, c.entryKind]),
    [
      ["timestamp", "Datetime", "column"],
      ["airport", "Utf8", "column"],
      ["delay", "Float64", "column"],
    ],
  );

  // Apache Arrow-like Table.
  const arrowLike = {
    numRows: 4200,
    schema: {
      fields: [
        { name: "id", type: "Int32" },
        { name: "city", type: "Utf8" },
      ],
    },
    getChild() {
      throw new Error("should not materialize column data");
    },
  };
  const arrowDesc = describeVariable(arrowLike);
  assert.equal(arrowDesc.collectionKind, "table");
  assert.equal(arrowDesc.namedVariables, 2);
  assert.match(arrowDesc.value, /4,200×2/);
  assert.deepEqual(
    sliceVariable(arrowLike).meta.items.map((c) => [c.name, c.value]),
    [["id", "Int32"], ["city", "Utf8"]],
  );

  // DuckDB node-api result reader.
  const duckLike = {
    done: true,
    currentRowCount: 850,
    columnNames: () => ["route", "flights"],
    columnTypes: () => ["VARCHAR", "BIGINT"],
    getRowObjectsJS() {
      throw new Error("should not materialize rows");
    },
    getRowsJS() {
      throw new Error("should not materialize rows");
    },
  };
  const duckDesc = describeVariable(duckLike);
  assert.equal(duckDesc.collectionKind, "table");
  assert.equal(duckDesc.type, "DuckDBResult");
  assert.equal(duckDesc.namedVariables, 2);
  assert.match(duckDesc.value, /850×2/);
  assert.deepEqual(
    sliceVariable(duckLike).meta.items.map((c) => [c.name, c.value]),
    [["route", "VARCHAR"], ["flights", "BIGINT"]],
  );
});

test("query filtering, key/value sorting, null/NaN-last ordering, Infinity keys, and maxScan truncation", () => {
  const m = new Map<string, number | null>([
    ["SEA→SFO", 12],
    ["PDX→LAX", 4],
    ["SFO→JFK", null],
    ["BOS→SEA", 30],
    ["LAX→ORD", 8],
  ]);

  const filtered = sliceVariable(m, { query: "sea" });
  assert.equal(filtered.meta.total, 5);
  assert.equal(filtered.meta.totalMatched, 2);
  assert.deepEqual(filtered.meta.items.map((i) => i.name), ['"SEA→SFO"', '"BOS→SEA"']);

  const keyAsc = sliceVariable(m, { sortBy: "key", sortDir: "asc" });
  assert.deepEqual(keyAsc.meta.items.map((i) => i.name), ['"BOS→SEA"', '"LAX→ORD"', '"PDX→LAX"', '"SEA→SFO"', '"SFO→JFK"']);

  // Value sort keeps nulls last in both ascending and descending order.
  const valAsc = sliceVariable(m, { sortBy: "value", sortDir: "asc" });
  assert.deepEqual(valAsc.meta.items.map((i) => i.value), ["4", "8", "12", "30", "null"]);
  const valDesc = sliceVariable(m, { sortBy: "value", sortDir: "desc" });
  assert.deepEqual(valDesc.meta.items.map((i) => i.value), ["30", "12", "8", "4", "null"]);

  // Mixed-type array with NaN and ±Infinity keeps NaN last in both directions.
  const mixed = [Number.NaN, "a", 1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  const mixedDesc = sliceVariable(mixed, { sortBy: "value", sortDir: "desc" });
  assert.equal(mixedDesc.meta.items.at(-1)?.value, "NaN");
  const mixedAsc = sliceVariable(mixed, { sortBy: "value", sortDir: "asc" });
  assert.equal(mixedAsc.meta.items.at(-1)?.value, "NaN");

  // Numeric Map keys with NaN and ±Infinity keep NaN last in both directions.
  const numKeyMap = new Map<number, string>([
    [Number.NaN, "nan"],
    [Number.POSITIVE_INFINITY, "posInf"],
    [Number.NEGATIVE_INFINITY, "negInf"],
    [2, "two"],
  ]);
  const numKeysAsc = sliceVariable(numKeyMap, { sortBy: "key", sortDir: "asc" });
  assert.deepEqual(numKeysAsc.meta.items.map((i) => i.name), ["-Infinity", "2", "Infinity", "NaN"]);
  const numKeysDesc = sliceVariable(numKeyMap, { sortBy: "key", sortDir: "desc" });
  assert.deepEqual(numKeysDesc.meta.items.map((i) => i.name), ["Infinity", "2", "-Infinity", "NaN"]);

  // Truncation when maxScan is exceeded.
  const arr = Array.from({ length: 100 }, (_, i) => i);
  const trunc = sliceVariable(arr, { query: "9", maxScan: 20 });
  assert.equal(trunc.meta.total, 100);
  assert.equal(trunc.meta.truncated, true);
  assert.deepEqual(trunc.meta.items.map((i) => i.value), ["9", "19"]);
});
