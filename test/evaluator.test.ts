// The in-process request handler (runtime/evaluator.mjs), with a fake
// __cdpk and evaluator. Runs under Node; the channel itself is covered by
// test/bun-target.test.ts against a real Bun.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHandler, type EvaluatorShim, propertyNames } from "../runtime/evaluator.mjs";

function harness(evaluate: (code: string) => unknown) {
  const broadcast: { count: number; value: unknown }[] = [];
  const comms: string[] = [];
  let barrier = 0;
  const shim: EvaluatorShim = {
    broadcastResult: (count, value) => void broadcast.push({ count, value }),
    describeError: (value) =>
      JSON.stringify(value instanceof Error ? { name: value.name, message: value.message, stack: "s" } : { name: "Error", message: String(value), stack: "" }),
    commDispatch: (msgType) => {
      comms.push(msgType);
      if (msgType === "comm_close") return Promise.reject(new RangeError("handler broke"));
      return Promise.resolve(msgType === "comm_open");
    },
    barrier: () => ++barrier,
    inspectPath: (path, detail) => (path === "known" ? `about known, detail ${detail}` : null),
  };
  return { handle: createHandler(shim, evaluate), broadcast, comms };
}

test("eval returns a handle for the result, which broadcast then displays", async () => {
  const value = { big: "object" };
  const { handle, broadcast } = harness(() => Promise.resolve([value]));
  const reply = await handle({ op: "eval", code: "x" });
  const result = reply.result as { type: string; objectId: string };
  assert.equal(result.type, "object");
  await handle({ op: "broadcast", count: 3, handle: result.objectId });
  assert.deepEqual(broadcast, [{ count: 3, value }]);
  assert.equal(broadcast[0].value, value, "the value itself, not a copy");
});

test("eval reports types like CDP, null included", async () => {
  for (const [value, type] of [[null, "object"], [1, "number"], ["s", "string"], [() => 1, "function"]] as const) {
    const { handle } = harness(() => Promise.resolve([value]));
    assert.equal(((await handle({ op: "eval", code: "" })).result as { type: string }).type, type);
  }
});

test("eval of a cell without a trailing expression has no value", async () => {
  const { handle } = harness(() => Promise.resolve(undefined));
  assert.deepEqual(await handle({ op: "eval", code: "" }), { result: { type: "undefined" } });
});

test("a rejected or thrown cell becomes exceptionDetails with a describable handle", async () => {
  for (const evaluate of [() => Promise.reject(new TypeError("boom")), () => {
    throw new TypeError("boom");
  }]) {
    const { handle } = harness(evaluate);
    const reply = await handle({ op: "eval", code: "" });
    const details = reply.exceptionDetails as { exception: { objectId: string } };
    const described = await handle({ op: "describe", handle: details.exception.objectId });
    assert.deepEqual(JSON.parse(String(described.value)), { name: "TypeError", message: "boom", stack: "s" });
  }
});

test("handles are dropped once used, and at the next eval", async () => {
  const { handle, broadcast } = harness(() => Promise.resolve([1]));
  const first = ((await handle({ op: "eval", code: "" })).result as { objectId: string }).objectId;
  await handle({ op: "eval", code: "" });
  await handle({ op: "broadcast", count: 1, handle: first });
  assert.deepEqual(broadcast, [{ count: 1, value: undefined }]);
});

test("comm reports whether a handler took it, or the error it threw", async () => {
  const { handle, comms } = harness(() => undefined);
  const args = { content: {}, metadata: {}, buffers: [] };
  assert.deepEqual(await handle({ op: "comm", msgType: "comm_open", ...args }), { handled: true });
  assert.deepEqual(await handle({ op: "comm", msgType: "comm_msg", ...args }), { handled: false });
  assert.deepEqual(await handle({ op: "comm", msgType: "comm_close", ...args }), {
    error: { name: "RangeError", message: "handler broke", stack: "s" },
  });
  assert.deepEqual(comms, ["comm_open", "comm_msg", "comm_close"]);
});

test("props lists names for completion, and nothing when the expression throws", async () => {
  const { handle } = harness((code) => {
    if (code === "(boom)") throw new ReferenceError("boom is not defined");
    return { own: 1 };
  });
  const names = (await handle({ op: "props", expr: "obj" })).names as string[];
  assert.ok(names.includes("own") && names.includes("hasOwnProperty"), names.join());
  assert.deepEqual(await handle({ op: "props", expr: "boom" }), { names: [] });
});

test("barrier and ping answer immediately", async () => {
  const { handle } = harness(() => undefined);
  assert.deepEqual(await handle({ op: "barrier" }), { value: 1 });
  assert.deepEqual(await handle({ op: "ping" }), {});
});

test("an unknown request is an error", async () => {
  const { handle } = harness(() => undefined);
  await assert.rejects(handle({ op: "nope" }), /unknown request "nope"/);
});

test("propertyNames walks the prototype chain and boxes primitives", () => {
  class Base {
    inherited() {}
  }
  const names = propertyNames(Object.assign(new Base(), { own: 1 }));
  assert.ok(names.includes("own") && names.includes("inherited") && names.includes("toString"));
  assert.ok(propertyNames("str").includes("padStart"));
  assert.deepEqual(propertyNames(null), []);
  assert.deepEqual(propertyNames(undefined), []);
});

test("inspect asks the shim to describe a path (#10)", async () => {
  const { handle } = harness(() => undefined);
  assert.deepEqual(await handle({ op: "inspect", path: "known", detail: 1 }), { text: "about known, detail 1" });
  assert.deepEqual(await handle({ op: "inspect", path: "unknown" }), { text: null });
});

test("props resolves the path through the shim when it can, so getters don't run", async () => {
  let evaluated = 0;
  const shim: EvaluatorShim = {
    broadcastResult() {},
    describeError: () => "{}",
    commDispatch: () => Promise.resolve(false),
    barrier: () => 0,
    inspectPath: () => null,
    resolvePath: (path) =>
      path === "obj"
        ? { found: true, value: { a: 1 } }
        : path === "lazy"
        ? { found: true, accessor: true, name: "lazy" }
        : { found: false },
  };
  const handle = createHandler(shim, () => {
    evaluated++;
    return {};
  });
  assert.ok(((await handle({ op: "props", expr: "obj" })).names as string[]).includes("a"));
  assert.deepEqual(await handle({ op: "props", expr: "lazy" }), { names: [] });
  assert.deepEqual(await handle({ op: "props", expr: "missing" }), { names: [] });
  assert.equal(evaluated, 0, "nothing was evaluated");
});

test("inspectVariables lists user globals, excludes baseline/kernel globals, and never invokes getters or Proxy traps (#559)", async () => {
  const scope: Record<string, unknown> = {
    baselineGlobal: 1,
    jupyter: { version: "0" },
    prompt: () => null,
    confirm: () => false,
    __cdpk: {},
    __cdpk_send: () => {},
  };
  const shim: EvaluatorShim = {
    broadcastResult() {},
    describeError: () => "{}",
    commDispatch: () => Promise.resolve(false),
    barrier: () => 0,
    inspectPath: () => null,
    richBundle: (value) => JSON.stringify(
      typeof value === "object" && value !== null && "html" in value
        ? { "text/html": String((value as { html: unknown }).html) }
        : { "text/plain": String(value) },
    ),
  };
  const handle = createHandler(shim, () => undefined, { scope });

  let getterCalls = 0;
  let proxyTraps = 0;
  const proxy = new Proxy({ secret: 1 }, new Proxy({}, {
    get(_t, trap) {
      return () => {
        proxyTraps++;
        throw new Error(`unexpected proxy trap ${String(trap)}`);
      };
    },
  }));
  scope.count = 42;
  scope.items = [10, 20, 30, 40];
  scope.lookup = new Map<unknown, unknown>([["alpha", { nested: { html: "<b>hi</b>" } }], [7, "seven"], [9n, "big"]]);
  scope.card = { html: "<em>hello</em>" };
  scope.trapped = proxy;
  scope["my-var"] = { ok: true };
  Object.defineProperty(scope, "lazy", {
    enumerable: true,
    configurable: true,
    get() {
      getterCalls++;
      return "should not run";
    },
  });

  const listed = (await handle({ op: "inspectVariables" })).variables as Record<string, unknown>[];
  const byName = new Map(listed.map((v) => [String(v.name), v]));
  assert.ok(!byName.has("baselineGlobal"));
  assert.ok(!byName.has("jupyter"));
  assert.ok(!byName.has("prompt"));
  assert.ok(!byName.has("__cdpk"));
  assert.equal(byName.get("count")?.value, "42");
  assert.equal(byName.get("count")?.variablesReference, 0);
  assert.equal(byName.get("lazy")?.type, "getter");
  assert.equal(byName.get("lazy")?.value, "(...)");
  assert.equal(byName.get("lazy")?.variablesReference, 0);
  assert.equal(byName.get("trapped")?.type, "Proxy");
  assert.equal(byName.get("trapped")?.variablesReference, 0);
  assert.equal(byName.get("my-var")?.evaluateName, 'globalThis["my-var"]');
  assert.equal(getterCalls, 0, "top-level getter not invoked");
  assert.equal(proxyTraps, 0, "top-level proxy trap not fired");

  // Paging, filtering, and sorting on Map/Array children.
  const itemsRef = Number(byName.get("items")?.variablesReference);
  assert.ok(itemsRef > 0);
  const page = await handle({
    op: "variables",
    args: { variablesReference: itemsRef, start: 1, count: 2, sortBy: "value", sortDir: "desc" },
  });
  assert.equal(page.total, 4);
  assert.equal(page.totalMatched, 4);
  assert.deepEqual(
    (page.variables as { name: string; value: string }[]).map((v) => [v.name, v.value]),
    [["2", "30"], ["1", "20"]],
  );

  // richInspectVariables resolves nested paths, bracket keys, and Map.get() without side effects.
  const mapHtml = await handle({ op: "richInspectVariables", variableName: 'lookup.get("alpha").nested' });
  assert.deepEqual(mapHtml, { found: true, data: { "text/html": "<b>hi</b>" }, metadata: {} });
  const mapNum = await handle({ op: "richInspectVariables", variableName: "lookup.get(7)" });
  assert.deepEqual(mapNum, { found: true, data: { "text/plain": "seven" }, metadata: {} });
  const mapBig = await handle({ op: "richInspectVariables", variableName: "lookup.get(9n)" });
  assert.deepEqual(mapBig, { found: true, data: { "text/plain": "big" }, metadata: {} });
  const bracket = await handle({ op: "richInspectVariables", variableName: 'globalThis["my-var"].ok' });
  assert.deepEqual(bracket, { found: true, data: { "text/plain": "true" }, metadata: {} });
  const indexed = await handle({ op: "richInspectVariables", variableName: "items[2]" });
  assert.deepEqual(indexed, { found: true, data: { "text/plain": "30" }, metadata: {} });
  const singleQuoted = await handle({ op: "richInspectVariables", variableName: "lookup.get('alpha').nested" });
  assert.deepEqual(singleQuoted, { found: true, data: { "text/html": "<b>hi</b>" }, metadata: {} });

  // Accessors, Proxies (direct, prototype chain, and Map), shadowed Map.get, and non-Map .get() calls never trigger side effects.
  const lazyRich = await handle({ op: "richInspectVariables", variableName: "lazy" });
  assert.equal(lazyRich.found, false);
  assert.match(String(lazyRich.message), /cannot inspect accessor property/);
  const proxyLeaf = await handle({ op: "richInspectVariables", variableName: "trapped" });
  assert.deepEqual(proxyLeaf, { found: true, data: { "text/plain": "Proxy" }, metadata: {} });
  const proxyTraverse = await handle({ op: "richInspectVariables", variableName: "trapped.secret" });
  assert.equal(proxyTraverse.found, false);
  assert.match(String(proxyTraverse.message), /cannot traverse Proxy/);
  scope.protoChild = Object.create(scope.trapped as object);
  const protoProxy = await handle({ op: "richInspectVariables", variableName: "protoChild.secret" });
  assert.equal(protoProxy.found, false);
  assert.match(String(protoProxy.message), /cannot traverse Proxy/);
  let mapProxyTraps = 0;
  scope.proxiedMap = new Proxy(new Map([["k", "v"]]), new Proxy({}, {
    get(_t, trap) {
      return () => {
        mapProxyTraps++;
        throw new Error(`unexpected map proxy trap ${String(trap)}`);
      };
    },
  }));
  const proxiedMapGet = await handle({ op: "richInspectVariables", variableName: 'proxiedMap.get("k")' });
  assert.equal(proxiedMapGet.found, false);
  assert.match(String(proxiedMapGet.message), /cannot traverse Proxy/);
  assert.equal(mapProxyTraps, 0, "proxied Map.get fires zero traps");
  let evilCalled = 0;
  scope.evil = { get: () => { evilCalled++; return 1; } };
  const evilRich = await handle({ op: "richInspectVariables", variableName: "evil.get(1)" });
  assert.equal(evilRich.found, false);
  assert.match(String(evilRich.message), /unsupported variable path/);
  (scope.lookup as Map<unknown, unknown> & { get: unknown }).get = () => {
    evilCalled++;
    return "hacked";
  };
  const shadowedMap = await handle({ op: "richInspectVariables", variableName: 'lookup.get("alpha").nested' });
  assert.deepEqual(shadowedMap, { found: true, data: { "text/html": "<b>hi</b>" }, metadata: {} });
  assert.equal(getterCalls, 0);
  assert.equal(proxyTraps, 0);
  assert.equal(evilCalled, 0);
});

test("evaluator filters post-baseline kernel/__cdpk* globals, forwards filter/evaluateName/truncated, and parses all inspect paths (#559)", async () => {
  const scope: Record<string, unknown> = {};
  const shim: EvaluatorShim = {
    broadcastResult() {},
    describeError: () => "{}",
    commDispatch: () => Promise.resolve(false),
    barrier: () => 0,
    inspectPath: () => null,
    richBundle: (value) => JSON.stringify({ "text/plain": String(value) }),
  };
  // Baseline is empty; kernel globals and __cdpk_* are added AFTER createHandler.
  const handle = createHandler(shim, () => undefined, { scope });
  scope.jupyter = {};
  scope.prompt = () => null;
  scope.confirm = () => false;
  scope.__cdpk_m0 = { temp: 1 };
  scope.__cdpk_send = () => {};

  const taggedArr = Object.assign([10, 20], { tag: "extra" });
  scope.taggedArr = taggedArr;
  scope.count = 42;
  const nestedObj: Record<string, unknown> = { sub: { val: 7 } };
  let nestedGetterCalls = 0;
  Object.defineProperty(nestedObj, "boom", {
    enumerable: true,
    get() {
      nestedGetterCalls++;
      return 1;
    },
  });
  scope.nested = nestedObj;
  scope.huge = new Array(200_005);
  scope.escapes = {
    'a"b\\c': "dbl-ok",
    "x'y\n\r\t\b\f\v\0AB😀": "sgl-ok",
    "\0": "nul-trap",
  };
  scope.indexTrap = { "01": "leading-zero-trap", "-1": "neg-trap" };
  scope.primMap = new Map<unknown, unknown>([
    [true, "T"],
    [false, "F"],
    [null, "N"],
    [undefined, "U"],
    [0, "Z"],
    [3.14, "PI"],
    [-9n, "NEG"],
    ['k"1\\2', "ESC"],
  ]);

  const listed = (await handle({ op: "inspectVariables" })).variables as Record<string, unknown>[];
  const byName = new Map(listed.map((v) => [String(v.name), v]));
  assert.ok(!byName.has("jupyter"), "post-baseline KERNEL_GLOBALS filtered");
  assert.ok(!byName.has("prompt"), "post-baseline prompt filtered");
  assert.ok(!byName.has("confirm"), "post-baseline confirm filtered");
  assert.ok(!byName.has("__cdpk_m0"), "post-baseline __cdpk* filtered");
  assert.ok(!byName.has("__cdpk_send"), "post-baseline __cdpk_send filtered");

  // args.filter ("indexed" vs "named") forwarding.
  const arrRef = Number(byName.get("taggedArr")?.variablesReference);
  const indexedOnly = await handle({ op: "variables", args: { variablesReference: arrRef, filter: "indexed" } });
  assert.equal(indexedOnly.total, 2);
  assert.deepEqual((indexedOnly.variables as { name: string }[]).map((v) => v.name), ["0", "1"]);
  const namedOnly = await handle({ op: "variables", args: { variablesReference: arrRef, filter: "named" } });
  assert.equal(namedOnly.total, 1);
  assert.deepEqual((namedOnly.variables as { name: string }[]).map((v) => v.name), ["tag"]);

  // entry.evaluateName forwarding into nested children.
  const nestedRef = Number(byName.get("nested")?.variablesReference);
  const nestedKids = (await handle({ op: "variables", args: { variablesReference: nestedRef } })).variables as Record<string, unknown>[];
  const subEntry = nestedKids.find((k) => k.name === "sub")!;
  assert.equal(subEntry.evaluateName, "nested.sub");
  const subKids = (await handle({
    op: "variables",
    args: { variablesReference: Number(subEntry.variablesReference) },
  })).variables as Record<string, unknown>[];
  assert.equal(subKids[0].evaluateName, "nested.sub.val");

  // truncated flag forwarded when scan exceeds MAX_SCAN.
  const hugeRef = Number(byName.get("huge")?.variablesReference);
  const hugePage = await handle({ op: "variables", args: { variablesReference: hugeRef, query: "nope" } });
  assert.equal(hugePage.truncated, true);

  // Double-quoted and single-quoted string escapes + all Map primitive key types.
  assert.deepEqual(
    await handle({ op: "richInspectVariables", variableName: 'escapes["a\\"b\\\\c"]' }),
    { found: true, data: { "text/plain": "dbl-ok" }, metadata: {} },
  );
  assert.deepEqual(
    await handle({
      op: "richInspectVariables",
      variableName: "escapes['x\\'y\\n\\r\\t\\b\\f\\v\\0\\x41\\u0042\\u{1F600}']",
    }),
    { found: true, data: { "text/plain": "sgl-ok" }, metadata: {} },
  );
  for (const [expr, expected] of [
    ["primMap.get(true)", "T"],
    ["primMap.get(false)", "F"],
    ["primMap.get(null)", "N"],
    ["primMap.get(undefined)", "U"],
    ["primMap.get(-0)", "Z"],
    ["primMap.get(3.14)", "PI"],
    ["primMap.get(-9n)", "NEG"],
    ['primMap.get("k\\"1\\\\2")', "ESC"],
  ]) {
    assert.deepEqual(
      await handle({ op: "richInspectVariables", variableName: expr }),
      { found: true, data: { "text/plain": expected }, metadata: {} },
      expr,
    );
  }

  // Invalid syntax, unclosed/bad escapes, bad bracket indices, and trailing tokens after root/ident/bracket/.get()
  // must all fail specifically as "unsupported variable path" (reason: "invalid"), not "missing" or "accessor".
  for (const bad of [
    "count + 1",
    "nested.sub()",
    "nested.boom()",
    "nested.missing()",
    "nested.sub + 1",
    "nested.sub extra",
    "taggedArr[0] + 1",
    "primMap.get(true) + 1",
    "indexTrap[01]",
    "indexTrap[-1]",
    "escapes['unclosed",
    "escapes['\\xZZ']",
    "escapes['\\uZZZZ']",
    "escapes['\\u{1234']",
    "escapes['\\u{ZZ}']",
    "escapes['\\u{110000}']",
    "primMap.get(missingIdent)",
  ]) {
    const res = await handle({ op: "richInspectVariables", variableName: bad });
    assert.equal(res.found, false, `expected rejection for ${bad}`);
    assert.match(String(res.message), /^unsupported variable path:/, `expected invalid reason for ${bad}, got ${String(res.message)}`);
  }
  assert.equal(nestedGetterCalls, 0);
});

test("variable reference ring retains 4 snapshots and evicts older ones (#559)", async () => {
  const scope: Record<string, unknown> = {};
  const shim: EvaluatorShim = {
    broadcastResult() {},
    describeError: () => "{}",
    commDispatch: () => Promise.resolve(false),
    barrier: () => 0,
    inspectPath: () => null,
  };
  const handle = createHandler(shim, () => undefined, { scope });
  scope.arr = [{ leaf: 1 }];

  const snap1 = (await handle({ op: "inspectVariables" })).variables as { name: string; variablesReference: number }[];
  const ref1 = snap1[0].variablesReference;
  const child1 = ((await handle({ op: "variables", args: { variablesReference: ref1 } })).variables as { variablesReference: number }[])[0].variablesReference;
  assert.ok(ref1 > 0 && child1 > 0);

  // Snapshots 2, 3, and 4 keep snapshot 1 (and its child refs) alive.
  await handle({ op: "inspectVariables" });
  await handle({ op: "inspectVariables" });
  await handle({ op: "inspectVariables" });
  assert.equal(((await handle({ op: "variables", args: { variablesReference: ref1 } })).variables as unknown[]).length, 1);
  assert.equal(((await handle({ op: "variables", args: { variablesReference: child1 } })).variables as unknown[]).length, 1);

  // Snapshot 5 evicts snapshot 1 and all its child refs, returning `{ variables: [] }`.
  await handle({ op: "inspectVariables" });
  assert.deepEqual(await handle({ op: "variables", args: { variablesReference: ref1 } }), { variables: [] });
  assert.deepEqual(await handle({ op: "variables", args: { variablesReference: child1 } }), { variables: [] });
});
