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
  const singleQuoted = await handle({ op: "richInspectVariables", variableName: "items[2]" });
  assert.deepEqual(singleQuoted, { found: true, data: { "text/plain": "30" }, metadata: {} });

  // Accessors, Proxies, shadowed Map.get, and non-Map .get() calls never trigger side effects.
  const lazyRich = await handle({ op: "richInspectVariables", variableName: "lazy" });
  assert.equal(lazyRich.found, false);
  const proxyLeaf = await handle({ op: "richInspectVariables", variableName: "trapped" });
  assert.deepEqual(proxyLeaf, { found: true, data: { "text/plain": "Proxy" }, metadata: {} });
  const proxyTraverse = await handle({ op: "richInspectVariables", variableName: "trapped.secret" });
  assert.equal(proxyTraverse.found, false);
  let evilCalled = 0;
  scope.evil = { get: () => { evilCalled++; return 1; } };
  const evilRich = await handle({ op: "richInspectVariables", variableName: "evil.get(1)" });
  assert.equal(evilRich.found, false);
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
