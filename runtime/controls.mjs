// @ts-self-types="./controls.d.mts"
// Ready-made widget controls (#588): jupyter.controls.slider, dropdown,
// checkbox, color and text, each a jupyter.widget with a built-in view, and
// jupyter.controls.interact, which reruns a function when a control moves.
//
//   const lr = jupyter.controls.slider({ label: "Learning rate", min: 0.0001, max: 1, scale: "log" });
//   lr.get("value"); lr.on("change:value", (value, previous) => ...);
//
// The views are plain DOM, written below as source text and sent to the
// frontend as is. They can't be functions sent as their source
// (`Function.prototype.toString`): an app that bundles the browser kernel
// minifies this file, which renames the functions, or drops their names, and
// leaves view modules that don't parse (#609). So the kernel doesn't share
// code with them; the tests load the modules and run them.

/**
 * The range-input position (0..1000) of `value` on a log scale
 * between `min` and `max`, not rounded.
 */
const LOG_POSITION = `function logPosition(value, min, max) {
  const low = Math.log10(min);
  const high = Math.log10(max);
  const position = ((Math.log10(value) - low) / (high - low)) * 1000;
  return Math.min(1000, Math.max(0, position));
}`;

/**
 * The value at a range-input `position` on a log scale between `min` and
 * `max`: 10^position, rounded to the nearest multiple of `step` when `step`
 * is a number, else to 4 significant digits, and kept within `min`..`max`.
 */
const LOG_VALUE = `function logValue(position, min, max, step) {
  if (position <= 0) return min;
  if (position >= 1000) return max;
  const low = Math.log10(min);
  const high = Math.log10(max);
  let value = 10 ** (low + (position / 1000) * (high - low));
  if (typeof step === "number" && step > 0) {
    // toPrecision drops the float noise of a multiple, such as 0.30000000000000004.
    value = Number((Math.round(value / step) * step).toPrecision(12));
  } else {
    value = Number(value.toPrecision(4));
  }
  return Math.min(max, Math.max(min, value));
}`;

// ---------------------------------------------------------------------------
// Views. Each RENDER_ source is a function of anywidget's `{ model, el }`,
// which may use only the helpers its VIEWS entry names, and FIELD. They
// are template literals: escape a backquote, a backslash or `${`.

/** The label, the shared root and the label text; returns what a view needs. */
const FIELD = `function field(el, kind) {
  const doc = el.ownerDocument;
  const root = doc.createElement("label");
  root.className = "cdpk-control cdpk-" + kind;
  const text = doc.createElement("span");
  text.className = "cdpk-label";
  root.append(text);
  el.append(root);
  return { doc, root, text };
}`;

/** Deep equality of JSON values: object key order doesn't matter. The kernel has its own copy, `jsonEqual` below. */
const JSON_EQUAL = `function jsonEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
}`;

const RENDER_SLIDER = `function renderSlider({ model, el }) {
  const { doc, root, text } = field(el, "slider");
  const input = doc.createElement("input");
  input.type = "range";
  const readout = doc.createElement("span");
  readout.className = "cdpk-readout";
  root.append(input, readout);

  const isLog = () => model.get("scale") === "log";
  const show = (value) => String(Number(Number(value).toPrecision(12)));
  const sync = () => {
    text.textContent = model.get("label") ?? "";
    text.hidden = !text.textContent;
    const min = model.get("min");
    const max = model.get("max");
    const value = Number(model.get("value"));
    if (isLog()) {
      input.min = "0";
      input.max = "1000";
      input.step = "1";
      input.value = String(Math.round(logPosition(value, min, max)));
    } else {
      input.min = String(min);
      input.max = String(max);
      input.step = String(model.get("step") ?? 1);
      input.value = String(value);
    }
    readout.textContent = show(value);
  };
  const send = () => {
    const value = isLog()
      ? logValue(input.valueAsNumber, model.get("min"), model.get("max"), model.get("step"))
      : input.valueAsNumber;
    readout.textContent = show(value);
    model.set("value", value);
    model.save_changes();
  };
  input.addEventListener("input", send);
  const keys = ["value", "label", "min", "max", "step", "scale"];
  for (const key of keys) model.on("change:" + key, sync);
  sync();
  return () => {
    for (const key of keys) model.off("change:" + key, sync);
  };
}`;

/** An option as `{ label, value }`: a plain string is its own label and value. */
const OPTION_ITEM = `function optionItem(option) {
  return typeof option === "string" ? { label: option, value: option } : option;
}`;

const RENDER_DROPDOWN = `function renderDropdown({ model, el }) {
  const { doc, root, text } = field(el, "dropdown");
  const select = doc.createElement("select");
  root.append(select);

  const sync = () => {
    text.textContent = model.get("label") ?? "";
    text.hidden = !text.textContent;
    const options = (model.get("options") ?? []).map(optionItem);
    select.replaceChildren(
      ...options.map((option, i) => {
        const item = doc.createElement("option");
        item.value = String(i);
        item.textContent = option.label;
        return item;
      }),
    );
    select.selectedIndex = options.findIndex((option) => jsonEqual(option.value, model.get("value")));
  };
  select.addEventListener("change", () => {
    const option = optionItem((model.get("options") ?? [])[select.selectedIndex]);
    if (option === undefined) return;
    model.set("value", option.value);
    model.save_changes();
  });
  const keys = ["value", "label", "options"];
  for (const key of keys) model.on("change:" + key, sync);
  sync();
  return () => {
    for (const key of keys) model.off("change:" + key, sync);
  };
}`;

const RENDER_CHECKBOX = `function renderCheckbox({ model, el }) {
  const { doc, root, text } = field(el, "checkbox");
  const input = doc.createElement("input");
  input.type = "checkbox";
  root.prepend(input);

  const sync = () => {
    text.textContent = model.get("label") ?? "";
    text.hidden = !text.textContent;
    input.checked = Boolean(model.get("value"));
  };
  input.addEventListener("change", () => {
    model.set("value", input.checked);
    model.save_changes();
  });
  const keys = ["value", "label"];
  for (const key of keys) model.on("change:" + key, sync);
  sync();
  return () => {
    for (const key of keys) model.off("change:" + key, sync);
  };
}`;

const RENDER_COLOR = `function renderColor({ model, el }) {
  const { doc, root, text } = field(el, "color");
  const input = doc.createElement("input");
  input.type = "color";
  const readout = doc.createElement("span");
  readout.className = "cdpk-readout";
  root.append(input, readout);

  const sync = () => {
    text.textContent = model.get("label") ?? "";
    text.hidden = !text.textContent;
    input.value = String(model.get("value"));
    readout.textContent = String(model.get("value"));
  };
  // "input" fires as the picker moves, "change" when it closes.
  input.addEventListener("input", () => {
    readout.textContent = input.value;
    model.set("value", input.value);
    model.save_changes();
  });
  const keys = ["value", "label"];
  for (const key of keys) model.on("change:" + key, sync);
  sync();
  return () => {
    for (const key of keys) model.off("change:" + key, sync);
  };
}`;

const RENDER_TEXT = `function renderText({ model, el }) {
  const { doc, root, text } = field(el, "text");
  const input = doc.createElement("input");
  input.type = "text";
  root.append(input);

  const sync = () => {
    text.textContent = model.get("label") ?? "";
    text.hidden = !text.textContent;
    input.placeholder = model.get("placeholder") ?? "";
    const value = String(model.get("value") ?? "");
    // Not while it already shows it: that would move the caret mid-typing.
    if (input.value !== value) input.value = value;
  };
  const send = () => {
    if (input.value === model.get("value")) return;
    model.set("value", input.value);
    model.save_changes();
  };
  // "change" fires on blur and, in a text field, on Enter; \`continuous\`
  // also sends on every keystroke.
  input.addEventListener("change", send);
  input.addEventListener("input", () => {
    if (model.get("continuous")) send();
  });
  input.addEventListener("keydown", (event) => {
    // Enter that confirms an IME composition isn't the person's Enter.
    if (event.key === "Enter" && !event.isComposing) send();
  });
  const keys = ["value", "label", "placeholder"];
  for (const key of keys) model.on("change:" + key, sync);
  sync();
  return () => {
    for (const key of keys) model.off("change:" + key, sync);
  };
}`;

/** The view module that renders with the function named `render`, from the source of it and its helpers. */
function viewModule(render, ...sources) {
  return [FIELD, ...sources].join("\n") + `\nexport default { render: ${render} };\n`;
}

// Colors come from the page (`inherit`, `currentColor`), so the controls
// follow a light or dark theme. A <select> keeps its native colors: its
// pop-up list is drawn by the browser, and text that inherits a light color
// would be unreadable on a light pop-up.
const CSS = `
.cdpk-control {
  display: inline-flex;
  align-items: center;
  gap: 0.5em;
  margin: 0.15em 0.75em 0.15em 0;
  font: inherit;
  color: inherit;
}
.cdpk-control .cdpk-label[hidden] { display: none; }
.cdpk-control input[type="range"] { width: 12em; accent-color: currentColor; }
.cdpk-control .cdpk-readout { min-width: 3em; font-variant-numeric: tabular-nums; }
.cdpk-control input[type="text"] {
  font: inherit;
  color: inherit;
  background: transparent;
  border: 1px solid rgba(128, 128, 128, 0.6);
  border-radius: 3px;
  padding: 0.15em 0.4em;
}
.cdpk-control input[type="color"] { padding: 0; border: 1px solid rgba(128, 128, 128, 0.6); background: transparent; }
.cdpk-control select { font: inherit; }
`;

/** The view modules, by control. Exported for tests. */
export const VIEWS = {
  slider: viewModule("renderSlider", LOG_POSITION, LOG_VALUE, RENDER_SLIDER),
  dropdown: viewModule("renderDropdown", JSON_EQUAL, OPTION_ITEM, RENDER_DROPDOWN),
  checkbox: viewModule("renderCheckbox", RENDER_CHECKBOX),
  color: viewModule("renderColor", RENDER_COLOR),
  text: viewModule("renderText", RENDER_TEXT),
};

// ---------------------------------------------------------------------------
// Options

/** Deep equality of JSON values, as the dropdown's view compares them (JSON_EQUAL). */
function jsonEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
}

function fail(Type, control, message) {
  throw new Type(`jupyter.controls.${control}: ${message}`);
}

/** `options` as an object; a missing one is `{}` unless the control needs it. */
function optionsOf(control, options, required = false) {
  if (options === undefined && !required) return {};
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    fail(TypeError, control, "needs an options object");
  }
  return options;
}

function labelOf(control, options) {
  if (options.label === undefined) return "";
  if (typeof options.label !== "string") fail(TypeError, control, "label must be a string");
  return options.label;
}

function numberOf(control, options, key, fallback) {
  const value = options[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number") fail(TypeError, control, `${key} must be a number`);
  if (!Number.isFinite(value)) fail(RangeError, control, `${key} must be finite, not ${value}`);
  return value;
}

function booleanOf(control, options, key, fallback) {
  const value = options[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail(TypeError, control, `${key} must be a boolean`);
  return value;
}

function stringOf(control, options, key, fallback) {
  const value = options[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string") fail(TypeError, control, `${key} must be a string`);
  return value;
}

/**
 * The slider's state from its options: the validated `min`, `max`, `step`,
 * `scale` and `value`. `step` is null on a log scale when none was given.
 */
export function sliderState(options) {
  const opts = optionsOf("slider", options);
  const min = numberOf("slider", opts, "min", 0);
  const max = numberOf("slider", opts, "max", 100);
  if (!(min < max)) fail(RangeError, "slider", `min (${min}) must be less than max (${max})`);
  const scale = stringOf("slider", opts, "scale", "linear");
  if (scale !== "linear" && scale !== "log") fail(RangeError, "slider", `scale must be "linear" or "log", not "${scale}"`);
  if (scale === "log" && min <= 0) fail(RangeError, "slider", `a log scale needs min greater than 0, not ${min}`);
  const step = numberOf("slider", opts, "step", undefined);
  if (step !== undefined && !(step > 0)) fail(RangeError, "slider", `step must be greater than 0, not ${step}`);
  // A tolerance, so a step equal to the range survives float rounding
  // (0.3 - 0.1 is 0.19999999999999998).
  if (step !== undefined && step > (max - min) * (1 + 1e-9)) fail(RangeError, "slider", `step (${step}) must not be more than max - min (${max - min})`);
  const value = numberOf("slider", opts, "value", min);
  return {
    label: labelOf("slider", opts),
    min,
    max,
    // With no step: 1 over a whole-number range, else a hundredth of the
    // range, so a range like 0.0001 to 0.1 can still move.
    step: step ?? (scale === "log" ? null : Number.isInteger(min) && Number.isInteger(max) ? 1 : (max - min) / 100),
    scale,
    value: Math.min(max, Math.max(min, value)),
  };
}

/** The dropdown's state: `options` as `{ label, value }` items, and `value`. */
export function dropdownState(options) {
  const opts = optionsOf("dropdown", options, true);
  const given = opts.options;
  if (!Array.isArray(given)) fail(TypeError, "dropdown", "options must be an array of strings or { label, value } objects");
  if (given.length === 0) fail(RangeError, "dropdown", "options must not be empty");
  const items = given.map((option, i) => {
    if (typeof option === "string") return { label: option, value: option };
    if (option !== null && typeof option === "object" && typeof option.label === "string" && "value" in option) {
      let json;
      try {
        json = JSON.stringify(option.value);
      } catch {
        json = undefined;
      }
      if (json === undefined) fail(TypeError, "dropdown", `options[${i}].value must be JSON`);
      return { label: option.label, value: JSON.parse(json) };
    }
    return fail(TypeError, "dropdown", `options[${i}] must be a string or a { label, value } object`);
  });
  items.forEach((item, i) => {
    if (items.findIndex((other) => jsonEqual(other.value, item.value)) !== i) {
      fail(RangeError, "dropdown", `options[${i}] repeats the value of an earlier option`);
    }
  });
  let value = items[0].value;
  if (opts.value !== undefined) {
    const chosen = items.find((item) => jsonEqual(item.value, opts.value));
    if (chosen === undefined) fail(RangeError, "dropdown", `value ${JSON.stringify(opts.value)} is not one of the options`);
    value = chosen.value;
  }
  return { label: labelOf("dropdown", opts), options: items, value };
}

export function checkboxState(options) {
  const opts = optionsOf("checkbox", options);
  return { label: labelOf("checkbox", opts), value: booleanOf("checkbox", opts, "value", false) };
}

/** The color's state; `value` is lower-cased, as an `<input type=color>` reports it. */
export function colorState(options) {
  const opts = optionsOf("color", options);
  const value = stringOf("color", opts, "value", "#000000");
  if (!/^#[0-9a-fA-F]{6}$/.test(value)) fail(RangeError, "color", `value must be a #rrggbb color, not ${JSON.stringify(value)}`);
  return { label: labelOf("color", opts), value: value.toLowerCase() };
}

export function textState(options) {
  const opts = optionsOf("text", options);
  const placeholder = stringOf("text", opts, "placeholder", "");
  return {
    label: labelOf("text", opts),
    value: stringOf("text", opts, "value", ""),
    placeholder,
    continuous: booleanOf("text", opts, "continuous", false),
  };
}

// ---------------------------------------------------------------------------
// interact

let interactions = 0;

function errorText(err) {
  return err instanceof Error ? `${err.name}: ${err.message}` : `Error: ${String(err)}`;
}

/**
 * @param {Function} widget `jupyter.widget`
 * @param {(value: unknown, options?: object) => Promise<void>} display `jupyter.display`
 */
export function createControls(widget, display) {
  const control = (name, state) => widget({ esm: VIEWS[name], css: CSS, state });

  async function interact(fn, controls) {
    if (typeof fn !== "function") throw new TypeError("jupyter.controls.interact: the first argument must be a function");
    if (controls === null || typeof controls !== "object" || Array.isArray(controls)) {
      throw new TypeError("jupyter.controls.interact: controls must be an object of name -> control");
    }
    const names = Object.keys(controls);
    for (const name of names) {
      const c = controls[name];
      if (c === null || typeof c !== "object" || typeof c.get !== "function" || typeof c.on !== "function" || typeof c.off !== "function") {
        throw new TypeError(`jupyter.controls.interact: controls.${name} is not a widget`);
      }
    }
    const displayId = `cdpk-interact-${Date.now().toString(36)}-${(interactions++).toString(36)}`;
    const snapshot = () => Object.freeze(Object.fromEntries(names.map((name) => [name, controls[name].get("value")])));

    let closed = false;
    let running = false;
    let again = false;
    let first = true;
    let current = Promise.resolve();

    async function show() {
      let result;
      let failure;
      let failed = false;
      try {
        result = await fn(snapshot());
      } catch (err) {
        failure = err;
        failed = true;
      }
      const options = { display_id: displayId, update: !first };
      if (failed) {
        await display({ "text/plain": errorText(failure) }, { ...options, raw: true });
      } else if (result === undefined) {
        // An empty output still creates the display id the updates replace.
        await display({ "text/plain": "" }, { ...options, raw: true });
      } else {
        await display(result, options);
      }
      // Only now does the display id exist for updates to replace.
      first = false;
    }

    function rerun() {
      if (running) {
        again = true;
        return current;
      }
      running = true;
      current = (async () => {
        try {
          do {
            again = false;
            try {
              await show();
            } catch (err) {
              // Formatting or sending the result failed; show that instead.
              await display({ "text/plain": errorText(err) }, { display_id: displayId, update: !first, raw: true });
              first = false;
            }
          } while (again);
        } finally {
          running = false;
        }
      })();
      return current;
    }

    // Not awaited: the kernel handles one frontend message at a time, so a
    // listener that waited for the run would hold the next change back until
    // `fn` finished, and changes could never coalesce.
    const listener = () => {
      rerun().catch((err) => {
        // Even showing the error failed: the person sees it in the stderr stream.
        console.error(`jupyter.controls.interact: ${errorText(err)}`);
      });
    };
    for (const name of names) {
      await display(controls[name]);
    }
    for (const name of names) controls[name].on("change:value", listener);
    await rerun();

    return {
      get values() {
        return snapshot();
      },
      rerun,
      close() {
        if (closed) return;
        closed = true;
        for (const name of names) controls[name].off("change:value", listener);
      },
    };
  }

  return {
    slider: (options) => control("slider", sliderState(options)),
    dropdown: (options) => control("dropdown", dropdownState(options)),
    checkbox: (options) => control("checkbox", checkboxState(options)),
    color: (options) => control("color", colorState(options)),
    text: (options) => control("text", textState(options)),
    interact,
  };
}
