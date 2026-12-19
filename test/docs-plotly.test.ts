import { afterEach, test } from "node:test";
import assert from "node:assert/strict";

// drawPlotly (docs/.vitepress/theme/plotly.ts) draws the Plotly figures on the
// docs site. These tests run it against a stub document and a stub Plotly.

interface StubEl {
  dataset: { figure: string; drawn?: string };
  classList: { add(c: string): void; has(c: string): boolean };
  isConnected: boolean;
}
interface StubScript {
  src?: string;
  removed: boolean;
  listeners: Record<string, () => void>;
  addEventListener(type: string, fn: () => void): void;
  remove(): void;
}

const g = globalThis as Record<string, unknown>;
const saved = { document: g.document, Plotly: g.Plotly };

function figureEl(figure: unknown): StubEl {
  const classes = new Set<string>();
  return {
    dataset: { figure: JSON.stringify(figure) },
    classList: { add: (c) => void classes.add(c), has: (c) => classes.has(c) },
    isConnected: true,
  };
}
// A root whose query honours the ":not([data-drawn])" in drawPlotly's selector.
const rootOf = (els: StubEl[]) => ({
  querySelectorAll: (sel: string) => {
    assert.match(sel, /:not\(\[data-drawn\]\)/);
    return els.filter((el) => el.dataset.drawn === undefined);
  },
}) as unknown as ParentNode;

/** Installs a stub document. Each script appended settles per `outcome()`. */
function stubDocument(outcome: () => "load" | "error") {
  const scripts: StubScript[] = [];
  g.document = {
    createElement(tag: string) {
      assert.equal(tag, "script");
      const s: StubScript = {
        removed: false,
        listeners: {},
        addEventListener(type, fn) { this.listeners[type] = fn; },
        remove() { this.removed = true; },
      };
      return s;
    },
    head: {
      appendChild(s: StubScript) {
        scripts.push(s);
        const result = outcome();
        queueMicrotask(() => {
          if (result === "load") g.Plotly = plotly;
          s.listeners[result]?.();
        });
      },
    },
  };
  return scripts;
}

const calls: { el: StubEl; data: unknown; layout: unknown; config: unknown }[] = [];
const purged: StubEl[] = [];
const plotly = {
  newPlot: async (el: StubEl, data: unknown, layout: unknown, config: unknown) => void calls.push({ el, data, layout, config }),
  purge: (el: StubEl) => void purged.push(el),
};

afterEach(() => {
  calls.length = 0;
  purged.length = 0;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete g[k]; else g[k] = v;
  }
});

// The module keeps state (the load in flight, the plots drawn): each test loads its own copy.
let n = 0;
const fresh = async () => (await import(`../docs/.vitepress/theme/plotly.ts?t=${n++}`)).drawPlotly as (root: ParentNode) => Promise<void>;

test("a loaded plotly.js draws each figure and marks it drawn", async () => {
  const drawPlotly = await fresh();
  const scripts = stubDocument(() => "load");
  const figure = { data: [{ type: "surface" }], layout: { title: "t" } };
  const els = [figureEl(figure), figureEl(figure)];
  await drawPlotly(rootOf(els));
  assert.equal(scripts.length, 1);
  assert.equal(calls.length, 2);
  for (const [i, el] of els.entries()) {
    assert.notEqual(el.dataset.drawn, undefined, "data-drawn");
    assert.ok(el.classList.has("nb-plotly-drawn"), "nb-plotly-drawn");
    assert.equal(calls[i].el, el);
    assert.deepEqual(calls[i].data, figure.data);
    assert.deepEqual(calls[i].layout, figure.layout);
    assert.deepEqual(calls[i].config, { responsive: true, displaylogo: false });
  }
});

test("a figure drawn once isn't drawn again", async () => {
  const drawPlotly = await fresh();
  stubDocument(() => "load");
  const els = [figureEl({ data: [] })];
  await drawPlotly(rootOf(els));
  await drawPlotly(rootOf(els));
  assert.equal(calls.length, 1);
});

test("a failed load leaves the summary: nothing is marked and the script is removed", async () => {
  const drawPlotly = await fresh();
  const scripts = stubDocument(() => "error");
  const els = [figureEl({ data: [] })];
  await drawPlotly(rootOf(els));
  assert.equal(calls.length, 0);
  assert.equal(els[0].dataset.drawn, undefined);
  assert.ok(!els[0].classList.has("nb-plotly-drawn"));
  assert.equal(scripts.length, 1);
  assert.ok(scripts[0].removed, "the failed script is removed");
});

test("a draw after a failed load tries again with a new script", async () => {
  const drawPlotly = await fresh();
  let outcome: "load" | "error" = "error";
  const scripts = stubDocument(() => outcome);
  const els = [figureEl({ data: [{ type: "scatter" }] })];
  await drawPlotly(rootOf(els));
  assert.equal(calls.length, 0);
  outcome = "load";
  await drawPlotly(rootOf(els));
  assert.equal(scripts.length, 2, "a second script was appended");
  assert.notEqual(scripts[0], scripts[1]);
  assert.equal(calls.length, 1);
  assert.notEqual(els[0].dataset.drawn, undefined);
  assert.ok(els[0].classList.has("nb-plotly-drawn"));
});

test("plots whose element has left the document are purged before the next draw", async () => {
  const drawPlotly = await fresh();
  stubDocument(() => "load");
  const gone = figureEl({ data: [] });
  const kept = figureEl({ data: [] });
  await drawPlotly(rootOf([gone, kept]));
  gone.isConnected = false;
  await drawPlotly(rootOf([figureEl({ data: [] })]));
  assert.deepEqual(purged, [gone]);
  await drawPlotly(rootOf([]));
  assert.deepEqual(purged, [gone], "a purged plot isn't purged twice");
});

test("two draws that wait for the same load draw a figure once", async () => {
  const drawPlotly = await fresh();
  const scripts = stubDocument(() => "load");
  const els = [figureEl({ data: [] })];
  // Both find the figure undrawn, then wait for the one script.
  await Promise.all([drawPlotly(rootOf(els)), drawPlotly(rootOf(els))]);
  assert.equal(scripts.length, 1);
  assert.equal(calls.length, 1);
});
