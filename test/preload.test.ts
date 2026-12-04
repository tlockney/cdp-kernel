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
const SECOND = `globalThis.preloadOrder = [...(globalThis.preloadOrder ?? []), "second"];`;

function modules(t: TestContext): string[] {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-preload-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return [["first.mjs", FIRST], ["broken.mjs", BROKEN], ["second.mjs", SECOND]].map(([name, source]) => {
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
  }, { preload: modules(t) });
  t.after(() => target.kill());
  const run = async (code: string) => {
    const res = await target.evaluate(target.transform(code, {}));
    assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails));
    return JSON.parse(String(res.result.value ?? "null"));
  };
  // Every module ran once, in order, before the first cell; the broken one
  // was skipped.
  assert.deepEqual(await run(`JSON.stringify(globalThis.preloadOrder)`), ["first", "second"]);
  assert.deepEqual(await run(`JSON.stringify(globalThis.preloadSaw)`), { argIsGlobal: true, hasDisplay: true, hasComm: true });
  await run(`"0"`);
  assert.deepEqual(await run(`JSON.stringify(globalThis.preloadOrder)`), ["first", "second"]);
  // The global it installed is built only when a cell reads it.
  assert.deepEqual(await run(`JSON.stringify(lazy)`), { made: 1 });
  await target.flush();
  assert.match(stderr, /Preloading file:\S*broken\.mjs failed/);
  assert.match(stderr, /broken preload/);
}

test("Node: preload modules run once before the first cell with jupyter in scope", (t) => check(t, "node"));

test("Deno: preload modules run once before the first cell with jupyter in scope", { skip: !hasDeno && "deno not on PATH" }, (t) =>
  check(t, "deno"));
