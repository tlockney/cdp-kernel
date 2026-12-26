import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createComms } from "../runtime/comm.mjs";
import { createWidgetFactory } from "../runtime/widget.mjs";
import { $display, createJupyter } from "../runtime/display.mjs";
import { createControls, VIEWS } from "../runtime/controls.mjs";

interface Sent {
  msgType: string;
  content: any;
  metadata: Record<string, unknown>;
  buffers: Uint8Array[];
}

/** Controls over a fake comm, with `display` recorded rather than sent. */
function harness() {
  const sent: Sent[] = [];
  let next = 0;
  const comms = createComms((msgType, content, metadata, buffers) => {
    sent.push({ msgType, content, metadata: metadata as Record<string, unknown>, buffers });
  }, () => `c-${++next}`);
  const displayed: unknown[] = [];
  const controls = createControls(createWidgetFactory(comms.api, $display), async (value) => {
    displayed.push(value);
  });
  const frontendUpdate = (id: string, state: Record<string, unknown>) =>
    comms.dispatch("comm_msg", { comm_id: id, data: { method: "update", state, buffer_paths: [] } }, {}, []);
  return { sent, controls, displayed, frontendUpdate };
}

/** Imports an ES module from its source, as anywidget's frontends do. */
const importSource = (source: string) => import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));

const openState = (sent: Sent[], index = 0) => sent[index].content.data.state as Record<string, unknown>;
const own = (state: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(state).filter(([key]) => !key.startsWith("_")));

// ---- option defaults and validation -------------------------------------

test("slider defaults, and the state the frontend gets", () => {
  const { sent, controls } = harness();
  const slider = controls.slider();
  assert.equal(slider.get("value"), 0);
  assert.equal(sent[0].content.target_name, "jupyter.widget");
  const state = openState(sent);
  assert.deepEqual(own(state), { label: "", min: 0, max: 100, step: 1, scale: "linear", value: 0 });
  assert.equal(state._model_name, "AnyModel");
  assert.equal(typeof state._esm, "string");
  assert.match(String(state._css), /\.cdpk-control/);
});

test("slider options, clamping and unknown keys", () => {
  const { sent, controls } = harness();
  controls.slider({ label: "n", min: 10, max: 20, step: 0.5, value: 99, bogus: 1 } as never);
  assert.deepEqual(own(openState(sent)), { label: "n", min: 10, max: 20, step: 0.5, scale: "linear", value: 20 });
  controls.slider({ min: 10, max: 20, value: -5 });
  assert.equal(openState(sent, 1).value, 10);
  controls.slider({ min: 10, max: 20 });
  assert.equal(openState(sent, 2).value, 10);
});

test("log slider: min must be positive, step is null unless given, value starts at min", () => {
  const { sent, controls } = harness();
  controls.slider({ scale: "log", min: 0.0001, max: 1 });
  assert.deepEqual(own(openState(sent)), { label: "", min: 0.0001, max: 1, step: null, scale: "log", value: 0.0001 });
  controls.slider({ scale: "log", min: 0.0001, max: 1, step: 0.0001, value: 0.5 });
  assert.equal(openState(sent, 1).step, 0.0001);
  assert.throws(() => controls.slider({ scale: "log", min: 0, max: 1 }), { name: "RangeError", message: /slider.*log scale needs min greater than 0/ });
  assert.throws(() => controls.slider({ scale: "log", min: -1, max: 1 }), RangeError);
});

test("slider validation names the control", () => {
  const { controls } = harness();
  const bad = (options: object, type: ErrorConstructor, pattern: RegExp) =>
    assert.throws(() => controls.slider(options as never), (err: Error) => {
      assert.equal(err.constructor, type);
      assert.match(err.message, /^jupyter\.controls\.slider: /);
      assert.match(err.message, pattern);
      return true;
    });
  bad({ min: 5, max: 5 }, RangeError, /min .* less than max/);
  bad({ min: 6, max: 5 }, RangeError, /min .* less than max/);
  bad({ step: 0 }, RangeError, /step/);
  bad({ step: -1 }, RangeError, /step/);
  bad({ min: Infinity }, RangeError, /finite/);
  bad({ value: NaN }, RangeError, /finite/);
  bad({ scale: "sqrt" }, RangeError, /scale/);
  bad({ min: "0" }, TypeError, /min must be a number/);
  bad({ label: 3 }, TypeError, /label/);
  bad(null as unknown as object, TypeError, /options object/);
});

test("dropdown: strings, { label, value } objects with JSON values, default and validation", () => {
  const { sent, controls } = harness();
  const plain = controls.dropdown({ options: ["a", "b"] });
  assert.equal(plain.get("value"), "a");
  assert.deepEqual(own(openState(sent)), {
    label: "",
    options: [{ label: "a", value: "a" }, { label: "b", value: "b" }],
    value: "a",
  });
  const rich = controls.dropdown({
    label: "Shape",
    options: [{ label: "One", value: 1 }, { label: "Pair", value: [1, 2] }, { label: "Obj", value: { k: "v", n: 1 } }] as never,
    value: { n: 1, k: "v" } as never, // key order doesn't matter
  });
  assert.deepEqual(rich.get("value"), { k: "v", n: 1 });
  const bad = (options: unknown, type: ErrorConstructor, pattern: RegExp) =>
    assert.throws(() => controls.dropdown(options as never), (err: Error) => {
      assert.equal(err.constructor, type);
      assert.match(err.message, /^jupyter\.controls\.dropdown: /);
      assert.match(err.message, pattern);
      return true;
    });
  bad(undefined, TypeError, /options object/);
  bad({}, TypeError, /array/);
  bad({ options: [] }, RangeError, /not be empty/);
  bad({ options: ["a"], value: "z" }, RangeError, /not one of the options/);
  bad({ options: ["a", "a"] }, RangeError, /repeats/);
  bad({ options: [3] }, TypeError, /options\[0\]/);
  bad({ options: [{ label: "x" }] }, TypeError, /options\[0\]/);
  bad({ options: [{ label: "x", value: undefined }] }, TypeError, /JSON/);
});

test("dropdown: option values are a JSON copy, so changing the caller's object later changes nothing", () => {
  const { sent, controls } = harness();
  const shape = { k: [1, 2] };
  const dropdown = controls.dropdown({ options: [{ label: "S", value: shape }, { label: "T", value: 2 }] as never });
  shape.k.push(3);
  (shape as Record<string, unknown>).extra = true;
  assert.deepEqual(dropdown.get("value"), { k: [1, 2] });
  assert.deepEqual((openState(sent).options as { value: unknown }[])[0].value, { k: [1, 2] });
  // The chosen default is a copy too.
  const chosen = controls.dropdown({ options: [{ label: "S", value: shape }], value: shape as never });
  shape.k.length = 0;
  assert.deepEqual(chosen.get("value"), { k: [1, 2, 3], extra: true });
});

test("checkbox, color and text defaults and validation", () => {
  const { sent, controls } = harness();
  assert.equal(controls.checkbox().get("value"), false);
  assert.equal(controls.checkbox({ value: true, label: "on" }).get("value"), true);
  assert.deepEqual(own(openState(sent, 1)), { label: "on", value: true });
  assert.throws(() => controls.checkbox({ value: 1 as never }), { name: "TypeError", message: /checkbox: value must be a boolean/ });

  assert.equal(controls.color().get("value"), "#000000");
  assert.equal(controls.color({ value: "#3366CC" }).get("value"), "#3366cc");
  for (const value of ["#36c", "3366cc", "#3366cc00", "red"]) {
    assert.throws(() => controls.color({ value }), { name: "RangeError", message: /color: value must be a #rrggbb/ });
  }
  assert.throws(() => controls.color({ value: 3 as never }), TypeError);

  const text = controls.text();
  assert.equal(text.get("value"), "");
  assert.deepEqual(own(openState(sent, 4)), { label: "", value: "", placeholder: "", continuous: false });
  controls.text({ value: "hi", placeholder: "p", continuous: true });
  assert.deepEqual(own(openState(sent, 5)), { label: "", value: "hi", placeholder: "p", continuous: true });
  assert.throws(() => controls.text({ continuous: "yes" as never }), { name: "TypeError", message: /text: continuous/ });
});

// ---- the view's changes reach the kernel ---------------------------------

test("a view's update changes get(value) and fires change:value with the previous value", async () => {
  const { sent, controls, frontendUpdate } = harness();
  const slider = controls.slider({ value: 5 });
  const events: unknown[] = [];
  slider.on("change:value", (value, previous) => {
    events.push([value, previous]);
  });
  await frontendUpdate("c-1", { value: 42 });
  assert.equal(slider.get("value"), 42);
  assert.deepEqual(events, [[42, 5]]);
  slider.set("value", 7); // the kernel changes it: the view gets an update
  assert.deepEqual(sent.at(-1)!.content.data, { method: "update", state: { value: 7 }, buffer_paths: [] });
});

// ---- the log mapping ------------------------------------------------------

// The view's own helpers, from the module the frontend gets.
const { logPosition, logValue } = await importSource(VIEWS.slider + "export { logPosition, logValue };\n") as {
  logPosition(value: number, min: number, max: number): number;
  logValue(position: number, min: number, max: number, step?: number | null): number;
};

test("log mapping: endpoints, decades, round trip", () => {
  assert.equal(logValue(0, 0.0001, 1), 0.0001);
  assert.equal(logValue(1000, 0.0001, 1), 1);
  assert.equal(logValue(500, 0.0001, 1), 0.01);
  assert.equal(logPosition(0.0001, 0.0001, 1), 0);
  assert.equal(logPosition(1, 0.0001, 1), 1000);
  assert.ok(Math.abs(logPosition(0.01, 0.0001, 1) - 500) < 1e-9);
  assert.equal(logPosition(5, 0.0001, 1), 1000); // out of range is kept in range
  assert.equal(logPosition(1e-9, 0.0001, 1), 0);
  for (const value of [0.0001, 0.0003, 0.002, 0.01, 0.37, 1]) {
    const position = Math.round(logPosition(value, 0.0001, 1));
    const back = logValue(position, 0.0001, 1);
    // One position is a factor of 10^(4/1000), under 1%.
    assert.ok(Math.abs(back / value - 1) < 0.01, `${value} -> ${position} -> ${back}`);
  }
  // Always within the range, and increasing.
  let last = 0;
  for (let p = 0; p <= 1000; p++) {
    const v = logValue(p, 2, 5000);
    assert.ok(v >= 2 && v <= 5000 && v >= last);
    last = v;
  }
});

test("log mapping: 4 significant digits without a step, multiples of step with one", () => {
  assert.equal(logValue(333, 0.0001, 1), 0.002148);
  assert.equal(logValue(333, 1, 100000), 46.24);
  assert.equal(logValue(500, 0.0001, 1, 0.0003), 0.0099); // 33 * 0.0003, without float noise
  assert.equal(logValue(10, 0.0001, 1, 0.0001), 0.0001); // rounds to the min's multiple
  assert.equal(logValue(10, 0.0001, 1, 0.5), 0.0001); // 0 is below min: clamped
  assert.equal(logValue(990, 1, 1000, 100), 900);
  assert.equal(logValue(1000, 1, 1000, 100), 1000);
  assert.equal(logValue(500, 0.0001, 1, null), 0.01);
});

// ---- the views, against a minimal DOM ------------------------------------

class FakeElement {
  children: FakeElement[] = [];
  listeners = new Map<string, ((event: unknown) => void)[]>();
  className = "";
  textContent = "";
  hidden = false;
  #value = "";
  /** How many times `value` was assigned, to see redundant writes. */
  valueWrites = 0;
  checked = false;
  type = "";
  min = "";
  max = "";
  step = "";
  placeholder = "";
  selectedIndex = -1;
  tagName: string;
  ownerDocument: { createElement(tag: string): FakeElement };
  constructor(tagName: string, ownerDocument: { createElement(tag: string): FakeElement }) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
  }
  get value() {
    return this.#value;
  }
  set value(next: string) {
    this.valueWrites++;
    this.#value = next;
  }
  get valueAsNumber() {
    return Number(this.value);
  }
  append(...nodes: FakeElement[]) {
    this.children.push(...nodes);
  }
  prepend(...nodes: FakeElement[]) {
    this.children.unshift(...nodes);
  }
  replaceChildren(...nodes: FakeElement[]) {
    this.children = nodes;
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string, event: object = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  find(tag: string, type?: string): FakeElement {
    const found = this.all().find((e) => e.tagName === tag && (type === undefined || e.type === type));
    assert.ok(found, `no <${tag}>`);
    return found;
  }
  byClass(name: string): FakeElement {
    const found = this.all().find((e) => e.className.split(" ").includes(name));
    assert.ok(found, `no .${name}`);
    return found;
  }
  all(): FakeElement[] {
    return [this, ...this.children.flatMap((c) => c.all())];
  }
}

class FakeModel {
  sets: [string, unknown][] = [];
  saves = 0;
  #listeners = new Map<string, Set<() => void>>();
  state: Record<string, unknown>;
  constructor(state: Record<string, unknown>) {
    this.state = state;
  }
  get(key: string) {
    return this.state[key];
  }
  set(key: string, value: unknown) {
    this.sets.push([key, value]);
    this.#change({ [key]: value });
  }
  save_changes() {
    this.saves++;
  }
  on(event: string, listener: () => void) {
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    this.#listeners.get(event)!.add(listener);
  }
  off(event: string, listener: () => void) {
    this.#listeners.get(event)?.delete(listener);
  }
  /** What the frontend does when the kernel updates the model. */
  #change(changes: Record<string, unknown>) {
    Object.assign(this.state, changes);
    for (const key of Object.keys(changes)) for (const listener of this.#listeners.get("change:" + key) ?? []) listener();
  }
  fromKernel(changes: Record<string, unknown>) {
    this.#change(changes);
  }
  get listenerCount() {
    return [...this.#listeners.values()].reduce((n, set) => n + set.size, 0);
  }
}

type ControlName = keyof typeof VIEWS;

async function mount(name: ControlName, options: object) {
  // The state comes from the real control, so the view sees what a frontend does.
  const sent: Sent[] = [];
  const comms = createComms((msgType, content, metadata, buffers) => {
    sent.push({ msgType, content, metadata: metadata as Record<string, unknown>, buffers });
  }, () => "m-1");
  const controls = createControls(createWidgetFactory(comms.api, $display), async () => {});
  (controls as unknown as Record<string, (o: object) => unknown>)[name](options);
  const state = openState(sent);
  const esm = String(state._esm);
  const view = (await importSource(esm)).default;
  const model = new FakeModel(own(state));
  const doc = { createElement: (tag: string) => new FakeElement(tag, doc) };
  const el = new FakeElement("div", doc);
  const cleanup = view.render({ model, el });
  return { model, el, cleanup, root: el.byClass("cdpk-control") };
}

test("the views are the modules sent to the frontend", () => {
  for (const name of ["slider", "dropdown", "checkbox", "color", "text"] as const) {
    assert.match(VIEWS[name], /export default \{ render: render/);
    assert.doesNotMatch(VIEWS[name], /\$\{/);
  }
});

test("the views survive a minified bundle of the kernel (#609)", async () => {
  // esbuild only renames functions here; Ganymede's build (Vite 8) also drops
  // the names of the render functions. Equal source rules out both.
  const entry = fileURLToPath(new URL("../runtime/controls.mjs", import.meta.url));
  const { outputFiles } = await build({ entryPoints: [entry], bundle: true, minify: true, format: "esm", write: false });
  const minified = (await importSource(outputFiles[0].text)).VIEWS as typeof VIEWS;
  assert.deepEqual(minified, VIEWS);
  for (const [name, source] of Object.entries(minified)) {
    assert.equal(typeof (await importSource(source)).default.render, "function", name);
  }
});

test("slider view: input sets and saves, model changes move the input", async () => {
  const { model, el, root, cleanup } = await mount("slider", { label: "Rate", min: 0, max: 10, step: 0.5, value: 2 });
  const input = el.find("input", "range");
  assert.equal(root.className, "cdpk-control cdpk-slider");
  assert.equal(el.byClass("cdpk-label").textContent, "Rate");
  assert.deepEqual([input.min, input.max, input.step, input.value], ["0", "10", "0.5", "2"]);
  assert.equal(el.byClass("cdpk-readout").textContent, "2");
  input.value = "7.5";
  input.fire("input");
  assert.deepEqual(model.sets, [["value", 7.5]]);
  assert.equal(model.saves, 1);
  assert.equal(el.byClass("cdpk-readout").textContent, "7.5");
  model.fromKernel({ value: 3 });
  assert.equal(input.value, "3");
  assert.equal(el.byClass("cdpk-readout").textContent, "3");
  model.fromKernel({ max: 20, label: "" });
  assert.equal(input.max, "20");
  assert.equal(el.byClass("cdpk-label").hidden, true);
  (cleanup as () => void)();
  assert.equal(model.listenerCount, 0);
});

test("slider view: float noise is not shown", async () => {
  const { model, el } = await mount("slider", { min: 0, max: 1, step: 0.1 });
  model.fromKernel({ value: 0.1 + 0.2 });
  assert.equal(el.byClass("cdpk-readout").textContent, "0.3");
});

test("log slider view: the input runs over 0..1000 and agrees with the helpers", async () => {
  const { model, el } = await mount("slider", { scale: "log", min: 0.0001, max: 1, value: 0.01 });
  const input = el.find("input", "range");
  assert.deepEqual([input.min, input.max, input.step, input.value], ["0", "1000", "1", "500"]);
  for (const position of [0, 1, 333, 500, 999, 1000]) {
    input.value = String(position);
    input.fire("input");
    assert.equal(model.sets.at(-1)![1], logValue(position, 0.0001, 1));
    assert.equal(el.byClass("cdpk-readout").textContent, String(logValue(position, 0.0001, 1)));
  }
  model.fromKernel({ value: 0.1 });
  assert.equal(input.value, "750");
});

test("log slider view with a step rounds to it", async () => {
  const { model, el } = await mount("slider", { scale: "log", min: 0.0001, max: 1, step: 0.0003, value: 0.01 });
  const input = el.find("input", "range");
  input.value = "500";
  input.fire("input");
  assert.deepEqual(model.sets, [["value", 0.0099]]);
});

test("dropdown view: choosing sends the option's value, model changes select it", async () => {
  const { model, el, cleanup } = await mount("dropdown", {
    label: "Pick",
    options: [{ label: "A", value: 1 }, { label: "B", value: { k: [2] } }],
  });
  const select = el.find("select");
  assert.deepEqual(select.children.map((o) => o.textContent), ["A", "B"]);
  assert.equal(select.selectedIndex, 0);
  select.selectedIndex = 1;
  select.fire("change");
  assert.deepEqual(model.sets, [["value", { k: [2] }]]);
  assert.equal(model.saves, 1);
  model.fromKernel({ value: 1 });
  assert.equal(select.selectedIndex, 0);
  hiddenFollowsLabel(el, model);
  model.fromKernel({ options: [{ label: "C", value: 9 }, { label: "A", value: 1 }] });
  assert.deepEqual(select.children.map((o) => o.textContent), ["C", "A"]);
  assert.equal(select.selectedIndex, 1);
  (cleanup as () => void)();
  assert.equal(model.listenerCount, 0);
});

test("dropdown view: plain string options set later work as they do at creation", async () => {
  const { model, el } = await mount("dropdown", { options: ["a", "b"] });
  const select = el.find("select");
  model.fromKernel({ options: ["x", "y", "z"], value: "y" });
  assert.deepEqual(select.children.map((o) => o.textContent), ["x", "y", "z"]);
  assert.equal(select.selectedIndex, 1);
  select.selectedIndex = 2;
  select.fire("change");
  assert.deepEqual(model.sets, [["value", "z"]]);
  assert.equal(model.saves, 1);
  // Mixed with { label, value } items.
  model.fromKernel({ options: ["x", { label: "Why", value: 2 }], value: 2 });
  assert.deepEqual(select.children.map((o) => o.textContent), ["x", "Why"]);
  assert.equal(select.selectedIndex, 1);
});

test("dropdown view: values equal whatever the key order", async () => {
  const { model, el } = await mount("dropdown", {
    options: [{ label: "A", value: { n: 1, k: "v" } }, { label: "B", value: { n: 2, k: "v" } }],
  });
  const select = el.find("select");
  assert.equal(select.selectedIndex, 0);
  model.fromKernel({ value: { k: "v", n: 1 } });
  assert.equal(select.selectedIndex, 0);
  model.fromKernel({ value: { k: "v", n: 2 } });
  assert.equal(select.selectedIndex, 1);
  model.fromKernel({ value: { k: "v", n: 3 } });
  assert.equal(select.selectedIndex, -1);
  // Nothing is selected, so a change event has no option to send.
  select.fire("change");
  assert.deepEqual(model.sets, []);
  assert.equal(model.saves, 0);
});

/** The label text is hidden exactly when it is empty, in every control's view. */
function hiddenFollowsLabel(el: FakeElement, model: FakeModel) {
  const label = el.byClass("cdpk-label");
  model.fromKernel({ label: "Shown" });
  assert.equal(label.textContent, "Shown");
  assert.equal(label.hidden, false);
  model.fromKernel({ label: "" });
  assert.equal(label.hidden, true);
  model.fromKernel({ label: "Again" });
  assert.equal(label.hidden, false);
}

test("checkbox view", async () => {
  const { model, el, cleanup } = await mount("checkbox", { label: "On", value: true });
  const input = el.find("input", "checkbox");
  assert.equal(input.checked, true);
  input.checked = false;
  input.fire("change");
  assert.deepEqual(model.sets, [["value", false]]);
  assert.equal(model.saves, 1);
  model.fromKernel({ value: true });
  assert.equal(input.checked, true);
  hiddenFollowsLabel(el, model);
  (cleanup as () => void)();
  assert.equal(model.listenerCount, 0);
});

test("color view", async () => {
  const { model, el, cleanup } = await mount("color", { value: "#3366cc" });
  const input = el.find("input", "color");
  assert.equal(input.value, "#3366cc");
  input.value = "#ff0000";
  input.fire("input");
  assert.deepEqual(model.sets, [["value", "#ff0000"]]);
  assert.equal(model.saves, 1);
  model.fromKernel({ value: "#00ff00" });
  assert.equal(input.value, "#00ff00");
  assert.equal(el.byClass("cdpk-readout").textContent, "#00ff00");
  hiddenFollowsLabel(el, model);
  (cleanup as () => void)();
  assert.equal(model.listenerCount, 0);
});

test("text view: syncs on change and Enter, and on every key when continuous", async () => {
  const quiet = await mount("text", { value: "a", placeholder: "type" });
  const input = quiet.el.find("input", "text");
  assert.equal(input.value, "a");
  assert.equal(input.placeholder, "type");
  input.value = "ab";
  input.fire("input");
  assert.deepEqual(quiet.model.sets, []); // not continuous: nothing yet
  input.fire("keydown", { key: "x" });
  assert.deepEqual(quiet.model.sets, []);
  input.fire("keydown", { key: "Enter" });
  assert.deepEqual(quiet.model.sets, [["value", "ab"]]);
  input.value = "abc";
  input.fire("change");
  assert.deepEqual(quiet.model.sets.at(-1), ["value", "abc"]);
  assert.equal(quiet.model.saves, 2);
  quiet.model.fromKernel({ value: "kernel" });
  assert.equal(input.value, "kernel");
  hiddenFollowsLabel(quiet.el, quiet.model);
  (quiet.cleanup as () => void)();
  assert.equal(quiet.model.listenerCount, 0);

  const live = await mount("text", { continuous: true });
  const liveInput = live.el.find("input", "text");
  liveInput.value = "h";
  liveInput.fire("input");
  liveInput.value = "hi";
  liveInput.fire("input");
  assert.deepEqual(live.model.sets, [["value", "h"], ["value", "hi"]]);
});

test("text view: the Enter that confirms an IME composition doesn't send", async () => {
  const { model, el } = await mount("text", {});
  const input = el.find("input", "text");
  input.value = "ni";
  input.fire("keydown", { key: "Enter", isComposing: true });
  assert.deepEqual(model.sets, []);
  assert.equal(model.saves, 0);
  input.fire("keydown", { key: "Enter", isComposing: false });
  assert.deepEqual(model.sets, [["value", "ni"]]);
});

test("text view: Enter then change with the same value sends once", async () => {
  const { model, el } = await mount("text", {});
  const input = el.find("input", "text");
  input.value = "typed";
  input.fire("keydown", { key: "Enter" });
  input.fire("change"); // the browser's change event after Enter: same value
  assert.deepEqual(model.sets, [["value", "typed"]]);
  assert.equal(model.saves, 1);
});

test("text view: sync doesn't write the input when it already shows the value", async () => {
  const { model, el } = await mount("text", { value: "a" });
  const input = el.find("input", "text");
  assert.equal(input.value, "a");
  assert.equal(input.valueWrites, 1); // the first sync
  model.fromKernel({ label: "L", placeholder: "p" });
  assert.equal(input.valueWrites, 1);
  model.fromKernel({ value: "a" });
  assert.equal(input.valueWrites, 1); // a write would move the caret mid-typing
  input.value = "ab"; // the person types; the view sends it and the model echoes it
  input.fire("input");
  input.fire("keydown", { key: "Enter" });
  const writes = input.valueWrites;
  model.fromKernel({ value: "ab" });
  assert.equal(input.valueWrites, writes);
  model.fromKernel({ value: "kernel" });
  assert.equal(input.valueWrites, writes + 1);
  assert.equal(input.value, "kernel");
});

// ---- interact -------------------------------------------------------------

/** A whole kernel namespace, with its output and comm handler. */
function kernel() {
  const sent: Sent[] = [];
  const jupyter = createJupyter({
    inspect: String,
    base64: () => "",
    readFile: () => new Uint8Array(),
    send: (msgType, content, metadata, buffers) => {
      sent.push({ msgType, content, metadata: metadata as Record<string, unknown>, buffers });
    },
    input: () => null,
  });
  const ns = jupyter.namespace;
  const frontendUpdate = (id: string, state: Record<string, unknown>) =>
    jupyter.commDispatch("comm_msg", { comm_id: id, data: { method: "update", state, buffer_paths: [] } }, {}, []);
  const outputs = () => sent.filter((m) => m.msgType === "display_data" || m.msgType === "update_display_data");
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  // The handler returns before the rerun is done, so wait for a quiet moment.
  const changed = async (id: string, state: Record<string, unknown>) => {
    await frontendUpdate(id, state);
    await flush();
  };
  return { ns, sent, frontendUpdate, changed, outputs, flush };
}

const text = (m: Sent) => m.content.data["text/plain"];

test("jupyter.controls is in the namespace", () => {
  const { ns } = kernel();
  assert.deepEqual(Object.keys(ns.controls).sort(), ["checkbox", "color", "dropdown", "interact", "slider", "text"]);
});

test("interact displays the controls in order, then the output with a display_id", async () => {
  const { ns, outputs } = kernel();
  const a = ns.controls.slider({ value: 2 });
  const b = ns.controls.checkbox({ value: true });
  const calls: unknown[] = [];
  const interaction = await ns.controls.interact((values) => {
    calls.push(values);
    return `a=${values.a} b=${values.b}`;
  }, { a, b });
  const out = outputs();
  assert.equal(out.length, 3);
  assert.equal(out[0].msgType, "display_data");
  assert.equal(out[0].content.data["application/vnd.jupyter.widget-view+json"].model_id, a.id);
  assert.equal(out[1].content.data["application/vnd.jupyter.widget-view+json"].model_id, b.id);
  assert.equal(out[2].msgType, "display_data");
  assert.equal(text(out[2]), "a=2 b=true");
  assert.ok(out[2].content.transient.display_id);
  assert.deepEqual(calls, [{ a: 2, b: true }]);
  assert.deepEqual(interaction.values, { a: 2, b: true });
  assert.ok(Object.isFrozen(calls[0]));
});

test("a change reruns the function and updates the same display, after the cell finished", async () => {
  const { ns, outputs, changed } = kernel();
  const slider = ns.controls.slider({ value: 1 });
  await ns.controls.interact(({ n }) => `n=${n}`, { n: slider });
  const id = outputs().at(-1)!.content.transient.display_id;
  // The cell is over; the frontend's update arrives as a comm message.
  await changed(slider.id, { value: 8 });
  const update = outputs().at(-1)!;
  assert.equal(update.msgType, "update_display_data");
  assert.equal(update.content.transient.display_id, id);
  assert.equal(text(update), "n=8");
  await changed(slider.id, { value: 9 });
  assert.equal(text(outputs().at(-1)!), "n=9");
  assert.equal(outputs().filter((m) => m.msgType === "update_display_data").length, 2);
});

test("the result is formatted like a cell value; undefined shows an empty output", async () => {
  const { ns, outputs, changed } = kernel();
  const slider = ns.controls.slider();
  await ns.controls.interact(({ n }) => (n === 0 ? undefined : ns.md`**${n}**`), { n: slider });
  const first = outputs().at(-1)!;
  assert.equal(first.msgType, "display_data");
  assert.deepEqual(first.content.data, { "text/plain": "" });
  assert.ok(first.content.transient.display_id);
  await changed(slider.id, { value: 4 });
  assert.deepEqual(outputs().at(-1)!.content.data, { "text/markdown": "**4**" });
});

test("two interactions get different display ids", async () => {
  const { ns, outputs } = kernel();
  await ns.controls.interact(() => 1, { a: ns.controls.slider() });
  await ns.controls.interact(() => 2, { a: ns.controls.slider() });
  const ids = outputs().filter((m) => m.content.transient.display_id).map((m) => m.content.transient.display_id);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
});

test("the change handler doesn't wait for fn, so changes during a run coalesce into one more run", async () => {
  const { ns, outputs, frontendUpdate, flush } = kernel();
  const slider = ns.controls.slider({ value: 0 });
  const gates: (() => void)[] = [];
  const seen: unknown[] = [];
  await ns.controls.interact(async ({ n }) => {
    seen.push(n);
    if (n !== 0) await new Promise<void>((resolve) => gates.push(resolve));
    return `n=${n}`;
  }, { n: slider });
  assert.deepEqual(seen, [0]);
  // The kernel handles one frontend message at a time, so each of these
  // must return while fn is still blocked; if one waited, the next change
  // would never be handled and this would hang.
  await frontendUpdate(slider.id, { value: 1 });
  await flush();
  assert.deepEqual(seen, [0, 1]); // running, and blocked
  await frontendUpdate(slider.id, { value: 2 });
  await frontendUpdate(slider.id, { value: 3 });
  await flush();
  assert.deepEqual(seen, [0, 1]); // waiting: no concurrent run
  gates.shift()!();
  await flush();
  assert.deepEqual(seen, [0, 1, 3]); // one more run, latest values; 2 is skipped
  assert.equal(text(outputs().at(-1)!), "n=1");
  gates.shift()!();
  await flush();
  assert.deepEqual(seen, [0, 1, 3]);
  assert.equal(text(outputs().at(-1)!), "n=3");
});

test("rerun() resolves when the run it asked for is done, even though changes don't wait", async () => {
  const { ns, outputs, flush } = kernel();
  const slider = ns.controls.slider({ value: 0 });
  const gates: (() => void)[] = [];
  const interaction = await ns.controls.interact(async ({ n }) => {
    if (n === 5) await new Promise<void>((resolve) => gates.push(resolve));
    return `n=${n}`;
  }, { n: slider });
  slider.set("value", 5);
  await flush(); // the change started a run, which waits
  assert.equal(gates.length, 1);
  let done = false;
  const again = interaction.rerun().then(() => (done = true)); // one more run follows the one in progress
  await flush();
  assert.equal(done, false);
  gates.shift()!();
  await flush();
  assert.equal(gates.length, 1); // the follow-up run
  assert.equal(done, false);
  gates.shift()!();
  await again;
  assert.equal(text(outputs().at(-1)!), "n=5");
});

test("a result that fails to format on the first run still shows an output, and later runs update it", async () => {
  const { ns, outputs, changed } = kernel();
  const slider = ns.controls.slider({ value: 0 });
  await ns.controls.interact(({ n }) => {
    if (n !== 0) return `n=${n}`;
    return {
      [$display]() {
        throw new Error("cannot format");
      },
    };
  }, { n: slider });
  const first = outputs().at(-1)!;
  assert.equal(first.msgType, "display_data"); // not an update of a display that doesn't exist
  assert.match(text(first), /Error: cannot format/);
  const id = first.content.transient.display_id;
  assert.ok(id);
  await changed(slider.id, { value: 1 });
  const update = outputs().at(-1)!;
  assert.equal(update.msgType, "update_display_data");
  assert.equal(update.content.transient.display_id, id);
  assert.equal(text(update), "n=1");
});

test("errors, sync or async, show as text and don't break later runs", async () => {
  const { ns, outputs, changed } = kernel();
  const slider = ns.controls.slider({ value: 0 });
  await ns.controls.interact(async ({ n }) => {
    if (n === 0) throw new Error("zero");
    if (n === 1) throw new RangeError("one");
    if (n === 2) throw "plain";
    return "fine";
  }, { n: slider });
  // The first run's failure is the first output, not an update.
  assert.equal(outputs().at(-1)!.msgType, "display_data");
  assert.equal(text(outputs().at(-1)!), "Error: zero");
  await changed(slider.id, { value: 1 });
  assert.equal(outputs().at(-1)!.msgType, "update_display_data");
  assert.equal(text(outputs().at(-1)!), "RangeError: one");
  await changed(slider.id, { value: 2 });
  assert.equal(text(outputs().at(-1)!), "Error: plain");
  await changed(slider.id, { value: 3 });
  assert.equal(text(outputs().at(-1)!), "fine");
});

test("close() stops reruns on change; rerun() still runs", async () => {
  const { ns, outputs, changed } = kernel();
  const slider = ns.controls.slider({ value: 0 });
  let calls = 0;
  const interaction = await ns.controls.interact(({ n }) => `${n}:${++calls}`, { n: slider });
  await changed(slider.id, { value: 1 });
  assert.equal(calls, 2);
  let offs = 0;
  const off = slider.off.bind(slider);
  slider.off = (...args: Parameters<typeof off>) => {
    offs++;
    return off(...args);
  };
  interaction.close();
  interaction.close(); // harmless twice: the listener is removed once
  assert.equal(offs, 1);
  await changed(slider.id, { value: 2 });
  assert.equal(calls, 2);
  assert.equal(text(outputs().at(-1)!), "1:2");
  assert.equal(slider.closed, false); // the controls stay open
  assert.deepEqual(interaction.values, { n: 2 });
  await interaction.rerun();
  assert.equal(text(outputs().at(-1)!), "2:3");
});

test("interact checks its arguments", async () => {
  const { ns } = kernel();
  await assert.rejects(ns.controls.interact(1 as never, {}), { name: "TypeError", message: /function/ });
  await assert.rejects(ns.controls.interact(() => 1, null as never), TypeError);
  await assert.rejects(ns.controls.interact(() => 1, { x: 3 } as never), { name: "TypeError", message: /controls\.x is not a widget/ });
  // An object missing just one of get, on or off is not a widget either.
  const real = ns.controls.slider();
  for (const missing of ["get", "on", "off"] as const) {
    const almost = { get: real.get.bind(real), on: real.on.bind(real), off: real.off.bind(real) } as Record<string, unknown>;
    delete almost[missing];
    await assert.rejects(ns.controls.interact(() => 1, { x: almost } as never), { name: "TypeError", message: /controls\.x is not a widget/ }, missing);
  }
});

test("slider default step: 1 over whole numbers, a hundredth of a fractional range; step wider than the range throws", () => {
  const { controls, sent } = harness();
  controls.slider({ min: 0.0001, max: 0.1, value: 0.01 });
  assert.equal(openState(sent).step, (0.1 - 0.0001) / 100);
  controls.slider({ min: 0, max: 2.5 });
  assert.equal(openState(sent, 1).step, 0.025);
  controls.slider({ min: -5, max: 5 });
  assert.equal(openState(sent, 2).step, 1);
  assert.throws(() => controls.slider({ min: 0, max: 1, step: 2 }), RangeError);
  controls.slider({ min: 0, max: 1, step: 1 });
  assert.equal(openState(sent, 3).step, 1);
  controls.slider({ min: 0.1, max: 0.3, step: 0.2 });
  assert.equal(openState(sent, 4).step, 0.2);
});
