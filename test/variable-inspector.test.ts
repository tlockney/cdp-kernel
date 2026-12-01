// The Variables inspector on targets without a debugger (#559): KernelCore
// answers debug_request's variable commands from the target's inspector,
// advertising "variable_inspector" but not "debugger". The evaluator's side
// is in test/evaluator.test.ts; here a fake target, and a real Bun.
import { test } from "node:test";
import assert from "node:assert/strict";
import { KernelCore } from "../src/kernel-core.ts";
import { BunTarget } from "../src/bun-target.ts";
import type { KernelTarget, TargetEvents, VariableInspector } from "../src/target-api.ts";
import type { JsonObject } from "../src/message.ts";
import { FakeChannels } from "./fake-channels.ts";
import { hasBun } from "./bun.ts";

function kernel(launch: (events: TargetEvents) => Promise<KernelTarget>, variableInspector = true) {
  const channels = new FakeChannels();
  let target: KernelTarget | null = null;
  const core = new KernelCore({
    runtime: "test",
    version: "0",
    channels,
    launchTarget: async (events) => (target = await launch(events)),
    variableInspector,
    log: () => {},
    exit: () => {},
  });
  void core.run();
  const debug = async (command: string, args: JsonObject = {}) => {
    const id = channels.push("control", "debug_request", { type: "request", seq: 7, command, arguments: args });
    return (await channels.replyOf("debug_reply", id)).content as JsonObject & { success: boolean; body: JsonObject };
  };
  const execute = async (code: string) => {
    const id = channels.push("shell", "execute_request", { code });
    return (await channels.replyOf("execute_reply", id)).content;
  };
  return {
    channels,
    debug,
    execute,
    stop: () => (core.stopping(), target?.kill()),
  };
}

async function features(channels: FakeChannels) {
  const id = channels.push("shell", "kernel_info_request");
  const info = (await channels.replyOf("kernel_info_reply", id)).content;
  return { debugger: info.debugger, features: info.supported_features as string[] };
}

/** A target that runs nothing; its inspector answers with `answer`. */
function fakeTarget(answer: VariableInspector["request"]): KernelTarget {
  return {
    runtime: "browser",
    versions: { runtime: "", engine: "" },
    transform: (code) => code,
    evaluate: () => Promise.resolve({ result: { type: "undefined" } }),
    interrupt: () => Promise.resolve(),
    flush: () => Promise.resolve(),
    broadcastResult: () => Promise.resolve(),
    format: () => Promise.resolve({}),
    dispatchComm: () => Promise.resolve({ handled: false }),
    describeError: () => Promise.resolve({ name: "Error", message: "", stack: "" }),
    propertyNames: () => Promise.resolve([]),
    lexicalNames: () => Promise.resolve([]),
    inspect: () => Promise.resolve(null),
    inspector: { request: answer },
    replyInput: () => {},
    kill: () => {},
  };
}

test("kernel_info advertises variable_inspector, not the debugger, when the host has one (#559)", async () => {
  const withInspector = kernel(() => new Promise<KernelTarget>(() => {}));
  const without = kernel(() => new Promise<KernelTarget>(() => {}), false);
  try {
    const a = await features(withInspector.channels);
    assert.equal(a.debugger, false);
    assert.ok(a.features.includes("variable_inspector"), String(a.features));
    assert.ok(!a.features.includes("debugger"));
    const b = await features(without.channels);
    assert.ok(!b.features.includes("variable_inspector"), String(b.features));
    assert.equal((await without.debug("inspectVariables")).success, false);
  } finally {
    withInspector.stop();
    without.stop();
  }
});

test("debugInfo reports paging, filter and sort, and no pure evaluate; stepping is refused (#559)", async () => {
  const { debug, stop } = kernel(() => new Promise<KernelTarget>(() => {}));
  try {
    const info = await debug("debugInfo");
    assert.equal(info.success, true);
    assert.equal(info.request_seq, 7);
    assert.deepEqual(
      [info.body.isStarted, info.body.supportsVariablePaging, info.body.supportsVariableFilter, info.body.supportsVariableSort, info.body.supportsPureEvaluate],
      [false, true, true, true, false],
    );
    assert.deepEqual(info.body.breakpoints, []);
    for (const command of ["setBreakpoints", "continue", "next", "stepIn", "evaluate"]) {
      const reply = await debug(command);
      assert.equal(reply.success, false, command);
      assert.match(String(reply.message), /no step debugger/);
    }
  } finally {
    stop();
  }
});

test("while the target starts, inspectVariables is empty and doesn't wait for it (#559)", async () => {
  const { debug, stop } = kernel(() => new Promise<KernelTarget>(() => {}));
  try {
    assert.deepEqual((await debug("inspectVariables")).body, { variables: [] });
    assert.deepEqual((await debug("variables", { variablesReference: 1 })).body, { variables: [] });
    assert.equal((await debug("richInspectVariables", { variableName: "x" })).success, false);
  } finally {
    stop();
  }
});

test("the target's answer is the reply's body; its failure, or silence, a failed reply (#559)", async (t) => {
  const asked: [string, JsonObject][] = [];
  let mode: "answer" | "fail" | "hang" = "answer";
  const target = fakeTarget((command, args) => {
    asked.push([command, args]);
    if (mode === "fail") return Promise.reject(new Error("x is not a variable the inspector can read"));
    if (mode === "hang") return new Promise(() => {});
    return Promise.resolve({ variables: [{ name: "x", value: "1", type: "number", variablesReference: 0 }] });
  });
  const { debug, execute, stop } = kernel(() => Promise.resolve(target));
  try {
    await execute("1");
    const listed = await debug("inspectVariables");
    assert.equal(listed.success, true);
    assert.deepEqual(listed.body, { variables: [{ name: "x", value: "1", type: "number", variablesReference: 0 }] });
    await debug("variables", { variablesReference: 3, start: 10, count: 5 });
    assert.deepEqual(asked.at(-1), ["variables", { variablesReference: 3, start: 10, count: 5 }]);

    mode = "fail";
    const failed = await debug("richInspectVariables", { variableName: "x" });
    assert.equal(failed.success, false);
    assert.match(String(failed.message), /not a variable/);

    // A busy target doesn't hold the control channel for long.
    mode = "hang";
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = debug("inspectVariables");
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(3_000);
    const late = await pending;
    assert.equal(late.success, false);
    assert.match(String(late.message), /didn't answer/);
  } finally {
    stop();
  }
});

test("a Bun kernel's cells show in the inspector, expand, and render (#559)", { skip: !hasBun() }, async () => {
  const { debug, execute, stop } = kernel((events) => BunTarget.launch(events));
  try {
    assert.equal((await execute("const xs: number[] = [3, 1, 2];\nlet label = 'hi';\nfunction f() {}")).status, "ok");
    const variables = (await debug("inspectVariables")).body.variables as { name: string; value: string; variablesReference: number }[];
    assert.deepEqual(variables.map((v) => v.name).sort(), ["f", "label", "xs"]);
    const xs = variables.find((v) => v.name === "xs")!;
    assert.ok(xs.variablesReference > 0);
    const sorted = await debug("variables", { variablesReference: xs.variablesReference, filter: "indexed", sortBy: "value" });
    assert.deepEqual((sorted.body.variables as { value: string }[]).map((v) => v.value), ["1", "2", "3"]);
    assert.equal(sorted.body.total, 3);
    const rich = await debug("richInspectVariables", { variableName: "xs" });
    assert.equal(rich.success, true);
    assert.equal((rich.body.data as Record<string, string>)["text/plain"].replace(/\x1b\[\d+m/g, ""), "[ 3, 1, 2 ]");
  } finally {
    stop();
  }
});
