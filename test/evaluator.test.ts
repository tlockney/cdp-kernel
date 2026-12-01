// The in-process request handler (runtime/evaluator.mjs), with a fake
// __cdpk and evaluator. Runs under Node; the channel itself is covered by
// test/bun-target.test.ts against a real Bun.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHandler, type EvaluatorShim, propertyNames, resolveEvaluateName } from "../runtime/evaluator.mjs";

function harness(evaluate: (code: string) => unknown, scope?: object) {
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
    formatJson: (value) => Promise.resolve(JSON.stringify({ "text/plain": `shown ${JSON.stringify(value)}` })),
  };
  return { handle: createHandler(shim, evaluate, scope), broadcast, comms };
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

// --- Variable inspection without a debugger (#559) ---------------------------

type Variable = { name: string; value: string; type: string; variablesReference: number; evaluateName?: string; indexedVariables?: number };
const variablesOf = (reply: { [key: string]: unknown }) => (reply.body as { variables: Variable[] }).variables;

/** A stand-in for globalThis: `builtin` is there before the first cell. */
async function inspected() {
  const scope: Record<string, unknown> = { builtin: 1 };
  const { handle } = harness(() => Promise.resolve(undefined), scope);
  await handle({ op: "eval", code: "" });
  return { scope, handle };
}

test("inspectVariables lists what cells added, and no getter runs (#559)", async () => {
  const { scope, handle } = await inspected();
  scope.n = 42;
  scope.list = [1, [2, 3], 3];
  scope.jupyter = {};
  scope.__cdpk_extra = 1;
  Object.defineProperty(scope, "hidden", { value: 1, enumerable: false });
  let ran = false;
  Object.defineProperty(scope, "lazy", {
    get() {
      ran = true;
      return 1;
    },
    enumerable: true,
  });
  const variables = variablesOf(await handle({ op: "inspectVariables" }));
  assert.deepEqual(variables.map((v) => v.name), ["n", "list"]);
  assert.equal(ran, false, "a getter ran");
  assert.deepEqual(variables[0], { name: "n", value: "42", type: "number", variablesReference: 0, evaluateName: "n", collectionKind: "primitive" });
  assert.equal(variables[1].type, "Array");
  assert.equal(variables[1].indexedVariables, 3);
  assert.ok(variables[1].variablesReference > 0);
});

test("the globals before the first cell are the baseline, even when inspected first (#559)", async () => {
  const scope: Record<string, unknown> = { builtin: 1 };
  const { handle } = harness(() => Promise.resolve(undefined), scope);
  assert.deepEqual(variablesOf(await handle({ op: "inspectVariables" })), []);
  scope.mine = "x";
  await handle({ op: "eval", code: "" });
  assert.deepEqual(variablesOf(await handle({ op: "inspectVariables" })).map((v) => v.name), ["mine"]);
});

test("variables pages, filters, searches and sorts a value's children, and expands them in turn (#559)", async () => {
  const { scope, handle } = await inspected();
  scope.list = [1, [2, 3], 3];
  scope.m = new Map([["k", { deep: 1 }]]);
  scope.nums = [5, 1, 3];
  const [list, m, nums] = variablesOf(await handle({ op: "inspectVariables" }));

  const page = await handle({ op: "variables", args: { variablesReference: list.variablesReference, filter: "indexed", start: 1, count: 1 } });
  const body = page.body as { variables: Variable[]; total: number; totalMatched: number };
  assert.equal(body.total, 3);
  assert.deepEqual(body.variables.map((v) => [v.name, v.evaluateName]), [["1", "list[1]"]]);
  const inner = variablesOf(await handle({ op: "variables", args: { variablesReference: body.variables[0].variablesReference } }));
  assert.deepEqual(inner.map((v) => v.value), ["2", "3"]);

  const sorted = variablesOf(await handle({ op: "variables", args: { variablesReference: nums.variablesReference, filter: "indexed", sortBy: "value", sortDir: "desc" } }));
  assert.deepEqual(sorted.map((v) => v.name), ["0", "2", "1"]);
  const found = await handle({ op: "variables", args: { variablesReference: list.variablesReference, query: "[2" } });
  assert.deepEqual(variablesOf(found).map((v) => v.name), ["1"]);

  const entries = variablesOf(await handle({ op: "variables", args: { variablesReference: m.variablesReference } }));
  assert.deepEqual(entries.map((v) => [v.name, v.evaluateName]), [['"k"', 'm.get("k")']]);
});

test("references last until the next inspectVariables, and an unknown one has no children (#559)", async () => {
  const { scope, handle } = await inspected();
  scope.list = [1, 2];
  const [first] = variablesOf(await handle({ op: "inspectVariables" }));
  const [second] = variablesOf(await handle({ op: "inspectVariables" }));
  assert.notEqual(first.variablesReference, second.variablesReference);
  assert.deepEqual(await handle({ op: "variables", args: { variablesReference: first.variablesReference } }), { body: { variables: [] } });
  assert.equal(variablesOf(await handle({ op: "variables", args: { variablesReference: second.variablesReference } })).length, 2);
});

test("richInspectVariables shows a value as a cell would, by its evaluateName (#559)", async () => {
  const { scope, handle } = await inspected();
  scope.list = [1, [2, 3]];
  scope.m = new Map([["k", { deep: 1 }]]);
  assert.deepEqual(await handle({ op: "richInspectVariables", args: { variableName: "list[1]" } }), {
    body: { data: { "text/plain": "shown [2,3]" }, metadata: {} },
  });
  assert.deepEqual(await handle({ op: "richInspectVariables", args: { variableName: 'm.get("k").deep' } }), {
    body: { data: { "text/plain": "shown 1" }, metadata: {} },
  });
  await assert.rejects(handle({ op: "richInspectVariables", args: { variableName: "missing" } }), /missing is not a variable/);
});

test("resolveEvaluateName follows properties, indexes and Map keys, but not getters or calls (#559)", () => {
  let ran = false;
  const scope = {
    a: { b: [10, { "odd key": 5 }] },
    m: new Map<unknown, unknown>([[1, "one"], ["s", "ess"], [2n, "big"]]),
    get g() {
      ran = true;
      return 1;
    },
    f: () => 1,
  };
  assert.deepEqual(resolveEvaluateName("a.b[0]", scope), { found: true, value: 10 });
  assert.deepEqual(resolveEvaluateName('a.b[1]["odd key"]', scope), { found: true, value: 5 });
  assert.deepEqual(resolveEvaluateName("m.get(1)", scope), { found: true, value: "one" });
  assert.deepEqual(resolveEvaluateName('m.get("s")', scope), { found: true, value: "ess" });
  assert.deepEqual(resolveEvaluateName("m.get(2n)", scope), { found: true, value: "big" });
  assert.deepEqual(resolveEvaluateName("m.get(3)", scope), { found: false });
  assert.deepEqual(resolveEvaluateName("a.get(1)", scope), { found: false });
  assert.deepEqual(resolveEvaluateName("g", scope), { found: false });
  assert.deepEqual(resolveEvaluateName("f()", scope), { found: false });
  assert.deepEqual(resolveEvaluateName("a.b + 1", scope), { found: false });
  assert.equal(ran, false);
  const trapped = new Proxy({}, {
    getOwnPropertyDescriptor() {
      ran = true;
      return undefined;
    },
  });
  assert.deepEqual(resolveEvaluateName("p.x", { p: trapped }), { found: false });
  // Nor one met while looking up an inherited property.
  assert.deepEqual(resolveEvaluateName("c.x", { c: Object.create(trapped) }), { found: false });
  assert.equal(ran, false, "a Proxy trap ran");
});
