// Preload modules on the Node and Deno targets (#569): each runs once, in
// order, before the first cell, with `jupyter` in scope; one that fails is
// reported on stderr and the kernel runs without it. The browser target's
// preload is covered by test/browser-host.test.ts.
import { type TestContext, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type CdpRuntime, Target } from "../src/target.ts";
import { loadTypeStripper } from "../src/transform.ts";

await loadTypeStripper("esbuild");

const hasDeno = spawnSync("deno", ["--version"]).status === 0;

// Installs a lazy global, as a kernelspec's `device` would, and records
// what it saw when it ran.
const FIRST = `
globalThis.preloadOrder = [...(globalThis.preloadOrder ?? []), "first"];
export default function ({ jupyter }) {
  globalThis.preloadSaw = {
    argIsGlobal: jupyter === globalThis.jupyter,
    hasDisplay: typeof jupyter.display === "function",
    hasComm: typeof jupyter.comm?.open === "function",
  };
  let made = 0;
  Object.defineProperty(globalThis, "lazy", {
    configurable: true,
    get() {
      made++;
      return { made };
    },
  });
}
`;
const BROKEN = `throw new Error("broken preload");`;
// Waits on something that never comes, as a default export waiting on the
// frontend would; the start reports it and goes on.
const HANGING = `export default () => new Promise(() => {});`;
// After the hanging one: never runs, as the modules run in order.
const AFTER = `globalThis.preloadOrder = [...(globalThis.preloadOrder ?? []), "after"];`;
const SECOND = `globalThis.preloadOrder = [...(globalThis.preloadOrder ?? []), "second"];`;

function modules(t: TestContext): string[] {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-preload-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return [["first.mjs", FIRST], ["broken.mjs", BROKEN], ["second.mjs", SECOND], ["hanging.mjs", HANGING], ["after.mjs", AFTER]].map(([name, source]) => {
    writeFileSync(join(dir, name), source);
    return pathToFileURL(join(dir, name)).href;
  });
}

async function check(t: TestContext, runtime: CdpRuntime) {
  let stderr = "";
  const target = await Target.launch(runtime, {
    stream: (name, text) => void (name === "stderr" && (stderr += text)),
    message: () => {},
    exit: () => {},
  }, { preload: modules(t), preloadTimeoutMs: 500 });
  t.after(() => target.kill());
  const run = async (code: string) => {
    const res = await target.evaluate(target.transform(code, {}));
    assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails));
    return JSON.parse(String(res.result.value ?? "null"));
  };
  // Every module ran once, in order, before the first cell; the broken one
  // was skipped, and the start stopped waiting for the hanging one.
  assert.deepEqual(await run(`JSON.stringify(globalThis.preloadOrder)`), ["first", "second"]);
  assert.deepEqual(await run(`JSON.stringify(globalThis.preloadSaw)`), { argIsGlobal: true, hasDisplay: true, hasComm: true });
  await run(`"0"`);
  assert.deepEqual(await run(`JSON.stringify(globalThis.preloadOrder)`), ["first", "second"]);
  // The global it installed is built only when a cell reads it.
  assert.deepEqual(await run(`JSON.stringify(lazy)`), { made: 1 });
  // What preloads add counts as the runtime's, as on the browser target
  // (#559): the debugger's variable views leave it out. A cell's doesn't.
  await run(`globalThis.cellGlobal = 1`);
  assert.ok(target.debug.baselineGlobals.has("preloadSaw"));
  assert.ok(!target.debug.baselineGlobals.has("cellGlobal"));
  await target.flush();
  assert.match(stderr, /Preloading file:\S*hanging\.mjs hasn't finished after 500 ms; the kernel starts without waiting/);
  assert.match(stderr, /Preloading file:\S*broken\.mjs failed/);
  assert.match(stderr, /broken preload/);
}

test("Node: preload modules run once before the first cell with jupyter in scope", (t) => check(t, "node"));

test("Deno: preload modules run once before the first cell with jupyter in scope", { skip: !hasDeno && "deno not on PATH" }, (t) =>
  check(t, "deno"));
