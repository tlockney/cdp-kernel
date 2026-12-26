# Widgets and comms

A **widget** is a small piece of user interface (a button, a slider, a
chart, a canvas) that lives in a cell's output and stays connected to the
kernel. Click the button and code in the kernel can react; change a value
in the kernel and the button updates. Ordinary output is a one-way
snapshot; a widget is live.

`deno jupyter` has no widgets. cdp-kernel supports them on every runtime
(Node, Deno, Bun and workerd) through `jupyter.widget`, which
follows the [anywidget](https://anywidget.dev) format: you write the view
as a small JavaScript module, and the kernel and the frontend keep a shared
state object in sync.

This page assumes no experience with Jupyter widgets. It is also a
notebook: its examples ran on the `cdp-node` kernel when the docs were
built, and each widget below runs in your browser from the state the
kernel left it in. Where an example needs a click or a slider move, the
build sent the kernel what the view would, so the widget shows the
kernel's real reply. With no kernel behind this page, your own clicks
change only the view.

<!-- notebook: public/notebooks/widgets.ipynb -->

## Before you start

Widgets are drawn by the frontend, which needs [anywidget](https://anywidget.dev)'s JavaScript to
do it. Widgets work in JupyterLab, Jupyter Notebook 7 and VS Code, and each
gets that JavaScript differently.

**JupyterLab and Jupyter Notebook 7.** Install the `anywidget` extension
into the same Python environment as Jupyter:

```sh
pip install anywidget
```

That is the whole frontend setup: anywidget is a Python package, but no
Python kernel is involved. If the extension is missing, a widget shows up
as plain text such as `Widget(4f9c…)`; see
[Troubleshooting](#troubleshooting).

**JupyterLab served by Ganymede.**
[Ganymede](https://ganymede-server.com/docs/install) serves JupyterLab
without Python, and `ganymede lab install` installs anywidget's frontend
along with JupyterLab's, so there is nothing more to do. If you skipped it with `--no-default-extensions`, add it with:

```sh
ganymede lab extension install anywidget
```

That also brings `jupyterlab_widgets`, which anywidget depends on.

**VS Code.** The Jupyter extension draws widgets itself and downloads
anywidget's JavaScript from a CDN (jsDelivr or unpkg), so it needs
internet access. It only looks in a Python environment for a Python
kernel, so `pip install anywidget` makes no difference here. Downloads are
off by default: the first widget brings up a dialog saying "Widgets require
us to download supporting files from a 3rd party website"; choose **Enable
Downloads**. To allow it up front, add this to your VS Code settings:

```json
"jupyter.widgetScriptSources": ["jsdelivr.com", "unpkg.com"]
```

Python users may know the ready-made ipywidgets controls (`IntSlider`,
`Dropdown` and so on). Those are Python classes and aren't available here,
but [`jupyter.controls`](#ready-made-controls) has a few of the same
kind. For anything else you build the control from plain HTML, as the
examples show; most take a dozen lines.

## How a widget works

A widget has two halves:

- The **model** lives in the kernel. `jupyter.widget()` creates it and
  returns an object with `get`, `set` and `on`. Its state is a plain object
  of JSON values (and binary data).
- The **view** is the JavaScript module you pass as `esm`. The frontend
  runs it in the browser and calls its `render({ model, el })` function
  with a browser-side copy of the model and an empty element `el` to draw
  into.

When either side changes a key, the change is sent to the other side and
to every other view of the same model. Each side listens for changes with
`on("change:key", ...)`.

The two halves talk over a Jupyter comm (see [Comms](#comms)). Creating the
widget opens it, displaying the widget makes the frontend call `render`,
and each change after that is one `comm_msg` carrying the changed keys:

![The kernel's jupyter.widget() sends comm_open with the whole state, including the view module, and displaying the widget sends a widget-view display_data, so the frontend creates its copy of the model and calls render. A model.save_changes() in the view sends comm_msg update on the shell channel, which waits for a running cell and then runs the kernel's on("change:key") listeners. The kernel's set() sends comm_msg update on iopub straight away, even mid-cell, and every view redraws. Custom messages go both ways, and close() sends comm_close.](images/concepts/widget-comm-flow.svg)

## A first widget: a counter

```ts cell
const counter = jupyter.widget({
  esm: `export default {
    render({ model, el }) {
      const button = document.createElement("button");
      const update = () => {
        button.textContent = "count is " + model.get("count");
      };
      button.onclick = () => {
        model.set("count", model.get("count") + 1);
        model.save_changes();
      };
      model.on("change:count", update);
      update();
      el.append(button);
    },
  };`,
  state: { count: 0 },
});
counter; // the cell's result: displays the widget
```

<!-- view sends for three clicks: [{"method": "update", "state": {"count": 1}}, {"method": "update", "state": {"count": 2}}, {"method": "update", "state": {"count": 3}}] -->

Reading the view module from top to bottom:

1. `render` gets the model and an element. It builds a `<button>` and
   appends it to `el`.
2. `update` copies the model's `count` into the button's label. It runs
   once at the start and again whenever `count` changes.
3. A click calls `model.set` to change the browser's copy, then
   `model.save_changes()` to send it to the kernel. Without
   `save_changes()` the kernel never hears about it.

Click the button three times, then ask the kernel:

```ts cell
counter.get("count"); // 3
```

And set it from the kernel; the button follows:

```ts cell
counter.set("count", 10);
```

The view module is a string, written here as a template literal. The
examples on this page build their text with `+` rather than nested
`${...}`, which would need escaping inside the outer template literal. See
[Keeping the view in a file](#keeping-the-view-in-a-file) for a way to
avoid the string altogether.

## Ready-made controls

For a slider, a drop-down or a color picker you don't need to write a view:
`jupyter.controls` has them ready. Each is a widget like the counter above:
display it to show it, read it with `get("value")`, change it with
`set("value", v)` and react with `on("change:value", (value, previous) => ...)`.
They are plain HTML inputs that take the page's text color, so they follow a
light or dark theme.

| Control | What it is | Options (default) |
| --- | --- | --- |
| `jupyter.controls.slider` | A number slider with a readout | `label`, `min` (0), `max` (100), `step` (1 for a whole-number range, else a hundredth of the range), `value` (`min`), `scale` (`"linear"` or `"log"`) |
| `jupyter.controls.dropdown` | One choice from a list | `label`, `options` (required: strings, or `{ label, value }` objects with any JSON value), `value` (the first option's) |
| `jupyter.controls.checkbox` | A boolean | `label`, `value` (`false`) |
| `jupyter.controls.color` | A color picker | `label`, `value` (`"#000000"`, always `#rrggbb`) |
| `jupyter.controls.text` | A one-line text field | `label`, `value` (`""`), `placeholder`, `continuous` (`false`: update on Enter or when the field loses focus; `true`: on every keystroke) |

A bad option throws at once, naming the control: a `RangeError` for
`min` not below `max`, a `step` of 0 or less or wider than the range, a log scale from 0 or below,
a `value` that is not one of a dropdown's options or not `#rrggbb`, and a
`TypeError` for a value of the wrong type. A slider's `value` outside its
range is moved into it.

A log slider spreads 1000 positions evenly between `log10(min)` and
`log10(max)`, which suits values that span orders of magnitude, such as a
learning rate. Its value is rounded to a multiple of `step` if you give
one, and to 4 significant digits if you don't.

```ts cell
const samples = jupyter.controls.slider({ label: "Samples", min: 10, max: 1000, step: 10, value: 100 });
const method = jupyter.controls.dropdown({ label: "Method", options: ["mean", "median"] });
samples.on("change:value", (value, previous) => {
  method.set("label", `Method (was ${previous} samples, now ${value})`);
});
await jupyter.display(samples);
await jupyter.display(method);
```

<!-- view sends for a slider move to 250: [{"method": "update", "state": {"value": 250}}] -->

### Rerunning a function: interact

`jupyter.controls.interact(fn, controls)` shows the controls, then the result
of `fn`, called with an object of the controls' values by name. When any
control changes it calls `fn` again and replaces that output. `fn`'s result
is shown like a cell's value (return `undefined` to show nothing), and an
error it throws appears in the output as `${name}: ${message}`, such as
`RangeError: step must be positive`. `fn` may be async. The kernel handles
one message from the view at a time, so `interact` doesn't make the view's
update wait for `fn`: the update returns at once and `fn` runs on its
own. If controls change while it is running, it runs once more afterwards
with the latest values, not once per change.

It resolves with `{ values, rerun(), close() }` after the first run.
`close()` stops the reruns and leaves the controls as they are. A cell
that ends with the call shows that object as its result, so the examples
keep it in a variable.

This example minimises f(x) = (x - 3)² by gradient descent from x = 0.
Each step multiplies the distance from 3 by 1 - 2 × rate, so any rate
below 1 converges: 0.5 lands on 3 in one step, and 0.1 and 0.9 take the
same number of steps to get close (0.9 overshoots and swings back). At a
rate of exactly 1 each step jumps to the far side of 3 and back, so x is
0 after every even number of steps and never converges. (Above 1 it would
diverge, but the slider stops at 1.)

```ts cell
const learningRate = jupyter.controls.slider({ label: "Learning rate", min: 0.0001, max: 1, scale: "log", value: 0.1 });
const iterations = jupyter.controls.slider({ label: "Iterations", min: 1, max: 200, value: 20 });

function descend(rate: number, steps: number) {
  let x = 0;
  for (let i = 0; i < steps; i++) x -= rate * 2 * (x - 3); // f'(x) = 2 (x - 3)
  return { x, loss: (x - 3) ** 2 };
}

const descent = await jupyter.controls.interact(({ learningRate, iterations }) => {
  const { x, loss } = descend(learningRate, iterations);
  return jupyter.md`| Learning rate | Iterations | x | Loss |
| --- | --- | --- | --- |
| ${learningRate} | ${iterations} | ${x.toPrecision(5)} | ${loss.toPrecision(3)} |`;
}, { learningRate, iterations });
```

<!-- view sends for a slider move to 0.5: [{"method": "update", "state": {"value": 0.5}}] -->

## The kernel reacts to the view

Here a slider in the view sets `celsius`, and a listener in the kernel
computes `fahrenheit` and sets it back. The view only displays what the
kernel sends, so any logic you can write in a cell can sit behind a
control.

```ts cell
const temperature = jupyter.widget({
  esm: `export default {
    render({ model, el }) {
      const slider = document.createElement("input");
      slider.type = "range";
      slider.min = "-20";
      slider.max = "40";
      const label = document.createElement("span");
      const update = () => {
        slider.value = String(model.get("celsius"));
        label.textContent = " " + model.get("celsius") + " °C is " + model.get("fahrenheit") + " °F";
      };
      slider.oninput = () => {
        model.set("celsius", slider.valueAsNumber);
        model.save_changes();
      };
      model.on("change:celsius", update);
      model.on("change:fahrenheit", update);
      update();
      el.append(slider, label);
    },
  };`,
  state: { celsius: 20, fahrenheit: 68 },
});

temperature.on("change:celsius", (celsius) => {
  temperature.set("fahrenheit", Math.round((Number(celsius) * 9) / 5 + 32));
});

temperature;
```

<!-- view sends for a slider move to 30: [{"method": "update", "state": {"celsius": 30}}] -->

A kernel listener gets the new value and the previous one:
`on("change:celsius", (value, previous) => ...)`. To hear about every key,
use `on("change", (changes) => ...)`, which gets an object of the keys that
changed.

Listeners run like cells. A slider move that the frontend sends on the
main shell waits until a running cell finishes. JupyterLab sends it on a
kernel subshell instead (see [Comms](#comms)), so the listener runs while
a cell awaits, and listeners of different widgets can interleave at each
`await`: guard state they share.
`console.log` output from a listener isn't shown under any cell (JupyterLab
puts it in its log console), so show results through the widget's state,
as here. Output printed later, with no cell or listener running (from a
timer, say), shows under the last cell run. The kernel can't tell what
printed a line, so what a timer prints while a listener runs counts as the
listener's.

## The kernel updates the view while a cell runs

`set` from the kernel goes out immediately, even in the middle of a long
cell, so a widget makes a good progress indicator. This one also passes
`css`, a stylesheet for the view.

```ts cell
const progress = jupyter.widget({
  esm: `export default {
    render({ model, el }) {
      el.innerHTML =
        '<div class="progress-track"><div class="progress-fill"></div></div>' +
        '<div class="progress-label"></div>';
      const fill = el.querySelector(".progress-fill");
      const label = el.querySelector(".progress-label");
      const update = () => {
        const percent = Math.round(model.get("value") * 100);
        fill.style.width = percent + "%";
        label.textContent = model.get("message") + " (" + percent + "%)";
      };
      model.on("change:value", update);
      model.on("change:message", update);
      update();
    },
  };`,
  css: `
    .progress-track { width: 320px; height: 10px; border-radius: 5px; background: #e5e7eb; overflow: hidden; }
    .progress-fill { height: 100%; background: #2e6e64; transition: width 0.2s; }
    .progress-label { margin-top: 6px; font: 13px system-ui, sans-serif; color: #444; }
  `,
  state: { value: 0, message: "Starting" },
});
await jupyter.display(progress);

const files = ["january.csv", "february.csv", "march.csv", "april.csv", "may.csv"];
for (const [i, file] of files.entries()) {
  progress.set({ message: "Processing " + file, value: i / files.length });
  await new Promise((resolve) => setTimeout(resolve, 600)); // stand-in for real work
}
progress.set({ message: "Done", value: 1 });
```

`await jupyter.display(progress)` shows the widget straight away, rather
than as the cell's result at the end. `set({ ... })` changes several keys
in one message.

The `css` string is added to the whole page, not just this widget, so give
classes a prefix (`progress-` here) that won't collide with JupyterLab's own
or another widget's.

## Sending data to the view

State can hold any JSON value, such as an array of records. This bar chart
redraws whenever the kernel sets `data`, so the same widget can show the
result of each new computation.

```ts cell
const chart = jupyter.widget({
  esm: `export default {
    render({ model, el }) {
      const draw = () => {
        const data = model.get("data");
        const max = Math.max(...data.map((d) => d.value));
        el.replaceChildren();
        for (const d of data) {
          const row = document.createElement("div");
          row.className = "chart-row";
          const label = document.createElement("span");
          label.className = "chart-label";
          label.textContent = d.label;
          const bar = document.createElement("span");
          bar.className = "chart-bar";
          bar.style.width = (d.value / max) * 240 + "px";
          const value = document.createElement("span");
          value.textContent = d.value;
          row.append(label, bar, value);
          el.append(row);
        }
      };
      model.on("change:data", draw);
      draw();
    },
  };`,
  css: `
    .chart-row { display: flex; align-items: center; gap: 8px; margin: 3px 0; font: 13px system-ui, sans-serif; }
    .chart-label { width: 64px; text-align: right; color: #444; }
    .chart-bar { height: 16px; background: #3a8578; border-radius: 2px; }
  `,
  state: { data: [] },
});

const votes = "apple pear apple fig plum apple pear fig apple kiwi pear apple".split(" ");
const counts = new Map<string, number>();
for (const vote of votes) counts.set(vote, (counts.get(vote) ?? 0) + 1);
chart.set(
  "data",
  [...counts].sort((a, b) => b[1] - a[1]).map(([label, value]) => ({ label, value })),
);
chart;
```

The chart is a live view of the model, not a picture. Count some more votes
in a later cell and set `data` again:

```ts cell
for (const vote of ["kiwi", "kiwi", "kiwi", "kiwi", "kiwi", "fig"]) {
  counts.set(vote, (counts.get(vote) ?? 0) + 1);
}
chart.set(
  "data",
  [...counts].sort((a, b) => b[1] - a[1]).map(([label, value]) => ({ label, value })),
);
```

This cell has no output of its own. In the notebook, the chart under the
earlier cell redraws in place, to kiwi 6, apple 5, pear 3, fig 3 and
plum 1. This page shows each output as it was when its own cell ran, so
the chart above keeps the first counts.

## Binary data

`Uint8Array`, `ArrayBuffer`, `DataView` and other typed arrays in the state
travel as raw binary rather than JSON, so large numeric data stays compact.
In the view, a binary value arrives as a `DataView`.

This example computes an image's pixels in the kernel and draws them on a
`<canvas>`:

```ts cell
const size = 160;

function pattern(t: number): Uint8Array {
  const pixels = new Uint8Array(size * size * 4); // red, green, blue, alpha
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const v = Math.sin(x / 9 + t) + Math.sin(y / 7) + Math.sin((x + y) / 13 - t);
      const i = (y * size + x) * 4;
      pixels[i] = 128 + 40 * v;
      pixels[i + 1] = 128 + 35 * v;
      pixels[i + 2] = 200 - 18 * v;
      pixels[i + 3] = 255;
    }
  }
  return pixels;
}

const canvas = jupyter.widget({
  esm: `export default {
    render({ model, el }) {
      const size = model.get("size");
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      const context = canvas.getContext("2d");
      const draw = () => {
        const bytes = model.get("pixels"); // a DataView
        const rgba = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        context.putImageData(new ImageData(rgba, size, size), 0, 0);
      };
      model.on("change:pixels", draw);
      draw();
      el.append(canvas);
    },
  };`,
  state: { size, pixels: pattern(0) },
});
canvas;
```

Setting new pixels from the kernel animates it:

```ts cell
for (let t = 0; t < 6; t += 0.1) {
  canvas.set("pixels", pattern(t));
  await new Promise((resolve) => setTimeout(resolve, 30));
}
```

## Messages instead of state

State is for values that should persist and that every view shares. For
one-off requests, such as "do this now", send a custom message instead. In
the view, `model.send(content)` goes to the kernel's `on("msg:custom")`;
in the kernel, `widget.send(content)` goes to the view's
`model.on("msg:custom")`.

```ts cell
const dice = jupyter.widget({
  esm: `export default {
    render({ model, el }) {
      const button = document.createElement("button");
      button.textContent = "Roll 3 dice";
      button.onclick = () => model.send({ count: 3 });
      const result = document.createElement("span");
      result.style.marginLeft = "12px";
      result.style.fontSize = "24px";
      model.on("msg:custom", (message) => {
        result.textContent = message.faces + "  (total " + message.total + ")";
      });
      el.append(button, result);
    },
  };`,
});

dice.on("msg:custom", (content) => {
  const { count } = content as { count: number };
  const rolls = Array.from({ length: count }, () => 1 + Math.floor(Math.random() * 6));
  dice.send({
    faces: rolls.map((n) => "⚀⚁⚂⚃⚄⚅"[n - 1]).join(" "),
    total: rolls.reduce((a, b) => a + b, 0),
  });
});

dice;
```

<!-- view sends for a click: [{"method": "custom", "content": {"count": 3}}] -->

Both directions of `send` take an optional list of binary buffers as a
second argument.

## One model, several views

Displaying the same widget twice gives two views of one model. A change in
either view, or from the kernel, shows in both:

```ts cell
await jupyter.display(counter);
await jupyter.display(counter);
```

Here both read 10 because of the earlier `counter.set("count", 10)`.
In a notebook, clicking either one updates the other, and the original
view higher up. On this page each view runs on its own copy of the model,
with no kernel to share it, so they don't follow each other.

## Writing the view module

The view module follows [anywidget's front-end module format](https://anywidget.dev/en/afm/). `render({ model, el })` is
called once per view. In the view:

| Call | What it does |
| --- | --- |
| `model.get(key)` | The current value. |
| `model.set(key, value)` | Changes the browser's copy. |
| `model.save_changes()` | Sends the changes made with `set` to the kernel and the other views. |
| `model.on("change:key", fn)` | Calls `fn` when `key` changes, from either side. |
| `model.on("msg:custom", fn)` | Calls `fn(content, buffers)` for each message from the kernel's `send`. |
| `model.send(content, callbacks?, buffers?)` | Sends a message to the kernel's `on("msg:custom")`. |

`render` may return a function, which is called when the view is removed;
use it to clear timers or listeners you added outside `el`. The module can
`import` from a URL, such as a CDN build of a charting library, as long as
the browser running the frontend can reach it. anywidget's
[documentation](https://anywidget.dev/en/afm/) describes the format in
full.

### Keeping the view in a file

For anything longer than a few lines, keep the view in its own `.js` file,
where your editor highlights and checks it, and read it into the cell. On
Node, Deno and Bun:

```ts
import { readFile } from "node:fs/promises";

const fancy = jupyter.widget({
  esm: await readFile("./fancy-widget.js", "utf8"),
  state: { count: 0 },
});
```

workerd has no file system, so there the module has to be a
string in the notebook.

## The kernel's widget API

`jupyter.widget({ esm, css?, state? })` creates a model and returns it. The
model has:

| Member | What it does |
| --- | --- |
| `get(key)` | The current value of `key`. |
| `set(key, value)`, `set({ ... })` | Changes one key or several, and sends the change to every view. |
| `on("change:key", (value, previous) => ...)` | A view changed `key`. Also fires for the kernel's own `set`. |
| `on("change", (changes) => ...)` | Any keys changed; `changes` holds the new values. |
| `on("msg:custom", (content, buffers) => ...)` | A message from a view's `model.send`. |
| `off(event, listener)` | Removes a listener. |
| `send(content, buffers?)` | A message to every view's `model.on("msg:custom")`. |
| `close()` | Closes the model. Its views stop syncing. |
| `id`, `closed` | The model id, and whether it has been closed. |

The [widgets and comms reference](widgets-reference.md) has each
member's arguments and an example, and the comm API's.

A model stays alive while the kernel runs. JupyterLab restores widget views
after a page reload by asking the kernel for every model's state; after a
kernel restart, re-run the cells that create them.

## Troubleshooting

- **The output is text like `Widget(4f9c…)` instead of a widget.** The
  frontend doesn't have the anywidget extension. Install it with
  `pip install anywidget` in the environment Jupyter runs from (under
  Ganymede, `ganymede lab extension install anywidget`), then reload the
  page.
- **VS Code says "Widgets require us to download supporting files from a
  3rd party website" or "Unable to find widget 'anywidget'".** Choose
  **Enable Downloads**, or set `jupyter.widgetScriptSources` as shown in
  [Before you start](#before-you-start). VS Code needs internet access to
  reach the CDN.
- **The widget area is empty.** The view module threw an error. Open the
  browser's developer console (in VS Code, "Developer: Toggle Developer
  Tools") to see it. A common cause is a `${...}` inside the `esm` template
  literal, which the kernel fills in before the browser sees the module.
- **Clicks don't reach the kernel.** Check that the view calls
  `model.save_changes()` after `model.set`. Also, a running cell delays
  widget events until it finishes.

## Comms

Widgets are built on **comms**, Jupyter's channels for messages between the
kernel and the frontend outside cell execution. The comm layer is available
directly, for other comm-based protocols:

```ts
const comm = jupyter.comm.open("my.target", { hello: 1 });
comm.onMsg(({ data, buffers }) => console.log(data, buffers.length));
comm.send({ ping: true });
jupyter.comm.registerTarget("echo", (comm) => comm.onMsg((m) => comm.send(m.data)));
```

Comm handlers run like cells. Their output goes to the notebook as replies
to the message that triggered them, an exception is shown on stderr, and
interrupt stops a stuck handler.

Comm messages on the main shell are processed one at a time with cell
executions, as in ipykernel, so a widget event that arrives during a long
cell waits for the cell to finish. The kernel also supports **kernel
subshells** ([JEP 91](https://github.com/jupyter/enhancement-proposals/blob/master/91-kernel-subshells/kernel-subshells.md)),
and JupyterLab sends comm messages on a subshell for each comm target when
the kernel does. A comm message on a subshell runs its handler while a
cell awaits, so a cell can wait for the frontend's answer:

```ts
const ask = jupyter.comm.open("my.app", { question: "ready?" });
const answer = await new Promise((resolve) => ask.onMsg((m) => resolve(m.data)));
```

An interrupt doesn't settle that promise. To end the wait on interrupt,
reject it when [`jupyter.signal`](jupyter-api.md#stopping-on-interrupt-jupyter-signal)
aborts.

Handlers still share the cell's JavaScript thread: a cell that never
awaits holds them until it ends. While a cell runs, a handler's output
(and a `prompt()` in it) is shown under that cell. An interrupt stops the
handlers too. Each subshell message gets its own `busy` and `idle` status,
so a client that reads the kernel's state from every status message,
rather than from those of its own requests, can show idle while a cell
runs.
