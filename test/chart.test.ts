import { test } from "node:test";
import assert from "node:assert/strict";
import {
  composeSVG,
  createChart,
  isPlotlyFigure,
  isPlotModule,
  legendSVG,
  LINKEDOM,
  PLOTLY_JS,
  summarizePlotly,
  summarizePlot,
  svgSize,
  VEGA,
  VEGA_LITE,
  withNamespace,
} from "../runtime/chart.mjs";

const $display = Symbol.for("Jupyter.display");
type Bundle = Record<string, string | object>;
const show = async (d: unknown) => (await (d as { [$display]: () => Promise<Bundle> })[$display]()) as Bundle;

/** vega and vega-lite stand-ins that record what they were given. */
function fakeVega() {
  const seen: { compiled?: any; parsed?: any; finalized: number } = { finalized: 0 };
  const vega = {
    parse: (spec: unknown) => (seen.parsed = spec),
    View: class {
      async toSVG() {
        return '<svg width="100" height="50"><text>chart</text></svg>';
      }
      finalize() {
        seen.finalized++;
      }
    },
  };
  const vl = { compile: (spec: unknown) => ({ spec: (seen.compiled = spec) }) };
  return { vega, vl, seen };
}

function setup(svg?: string) {
  const { vega, vl, seen } = fakeVega();
  const loads: string[] = [];
  const warnings: string[] = [];
  if (svg) vega.View.prototype.toSVG = async () => svg;
  const modules: Record<string, unknown> = { [VEGA]: vega, [VEGA_LITE]: vl, [LINKEDOM]: { parseHTML: () => ({ document: { fake: true } }) } };
  const chart = createChart({
    importModule: async (s) => {
      loads.push(s);
      return modules[s];
    },
    summarizeSpec: (spec) => `summary of ${(spec as { mark?: string }).mark}`,
    warn: (m) => warnings.push(m),
  });
  return { chart, loads, warnings, seen };
}

const scale = (type: string, domain: unknown[], label?: string) => ({
  type,
  domain,
  label,
  apply: (v: unknown) => (v === "a" || v === 0 ? "#111111" : "#222222"),
});

/** A Plot stand-in: plot() returns an element with scales. */
function fakePlot() {
  const given: Record<string, unknown>[] = [];
  const Plot = {
    barY: () => ({}),
    plot(options: Record<string, unknown>) {
      given.push(options);
      return {
        outerHTML: '<svg viewBox="0 0 300 200" class="plot"><g/></svg>',
        scale: (name: string) => (name === "color" ? scale("ordinal", ["a", "b"]) : name === "y" ? scale("linear", [0, 3], "↑ b") : undefined),
      };
    },
  };
  return { Plot, given };
}

test("a Vega-Lite spec renders to SVG with a summary and the default config", async () => {
  const { chart, loads, seen } = setup();
  const bundle = await show(chart({ mark: "bar", config: { axis: { labelColor: "red" } } }));
  assert.deepEqual(Object.keys(bundle).sort(), ["image/svg+xml", "text/plain"]);
  assert.match(bundle["image/svg+xml"] as string, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
  assert.equal(bundle["text/plain"], "summary of bar");
  assert.deepEqual(loads, [VEGA, VEGA_LITE]);
  assert.equal(seen.compiled.config.background, "transparent");
  assert.equal(seen.compiled.config.axis.labelColor, "red", "the spec's config wins");
  assert.equal(seen.compiled.config.axis.tickColor, "currentColor");
  assert.equal(seen.finalized, 1);
});

test("toSpec() is called once, when chart is called", async () => {
  const { chart } = setup();
  let calls = 0;
  await show(chart({ toSpec: () => (calls++, { mark: "bar" }) }));
  assert.equal(calls, 1);
});

test("a Vega spec skips vega-lite; { spec: true } keeps the spec", async () => {
  const { chart, loads, seen } = setup();
  const spec = { $schema: "https://vega.github.io/schema/vega/v5.json", marks: [] };
  const bundle = await show(chart(spec, { spec: true }));
  assert.deepEqual(loads, [VEGA]);
  assert.equal(seen.compiled, undefined);
  assert.deepEqual(bundle["application/vnd.vega.v5+json"], spec);
  const vl = await show(chart({ toSpec: () => ({ mark: "line" }) }, { spec: true }));
  assert.deepEqual(vl["application/vnd.vegalite.v5+json"], { mark: "line" });
});

test("rendering happens once, on display", async () => {
  const { chart, loads } = setup();
  const d = chart({ mark: "bar" });
  assert.deepEqual(loads, []);
  await show(d);
  await show(d);
  assert.equal(loads.length, 2);
});

test("a wrong argument fails the call", () => {
  const { chart } = setup();
  const { Plot } = fakePlot();
  assert.throws(() => chart([1, 2]), TypeError);
  assert.throws(() => chart("bar"), TypeError);
  assert.throws(() => chart({ columns: [], rows: [] }), TypeError, "a SqlResult isn't a spec");
  assert.throws(() => chart(Plot), /options must be/);
});

test("Plot: title, subtitle, caption and legend are drawn into one SVG", async () => {
  const { chart, loads } = setup();
  const { Plot, given } = fakePlot();
  const bundle = await show(chart(Plot, {
    title: "T <1>",
    subtitle: "S",
    caption: "C",
    color: { legend: true, label: "kind" },
    marks: [{ ariaLabel: "bar", data: [1, 2, 3] }],
  }));
  assert.deepEqual(loads, [LINKEDOM]);
  assert.deepEqual(given[0].document, { fake: true });
  assert.equal(given[0].title, undefined, "Plot doesn't draw the title itself");
  assert.equal((given[0].color as { legend: boolean }).legend, false);
  const svg = bundle["image/svg+xml"] as string;
  assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="300"/);
  assert.match(svg, />T &lt;1&gt;</);
  assert.match(svg, />S</);
  assert.match(svg, />C</);
  assert.match(svg, />kind</);
  assert.match(svg, /fill="#111111"/);
  assert.match(svg, /<svg x="0" y="\d+" xmlns=/);
  assert.equal(bundle["text/plain"], 'Plot bar chart "T <1>": y=↑ b (linear, 0 to 3), color (ordinal, 2 values), 3 rows');
});

test("a page's own document is used for Plot when there is one", async () => {
  const { chart, loads } = setup();
  const { Plot, given } = fakePlot();
  const doc = { createElementNS() {} };
  (globalThis as { document?: unknown }).document = doc;
  try {
    await show(chart(Plot, { marks: [] }));
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
  assert.deepEqual(loads, []);
  assert.equal(given[0].document, doc);
});

test("an SVG element shows as it is", async () => {
  const { chart } = setup();
  const bundle = await show(chart({ outerHTML: "<svg><g/></svg>" }));
  assert.deepEqual(bundle, { "image/svg+xml": '<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>' });
});

test("a large SVG logs a warning", async () => {
  const { chart, warnings } = setup(`<svg>${"x".repeat(2_100_000)}</svg>`);
  await show(chart({ mark: "point" }));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /2\.1 MB/);
});

test("Plot: legend \"ramp\" or \"swatches\" picks the form; other scales' legends warn", async () => {
  const { chart, warnings } = setup();
  const { Plot } = fakePlot();
  const ramp = (await show(chart(Plot, { color: { legend: "ramp" }, marks: [] })))["image/svg+xml"] as string;
  assert.match(ramp, /<linearGradient/);
  const swatches = (await show(chart(Plot, { color: { legend: "swatches" }, marks: [] })))["image/svg+xml"] as string;
  assert.match(swatches, /<rect x="0" y="0" width="10" height="10" fill="#111111"\/>/);
  assert.deepEqual(warnings, []);
  await show(chart(Plot, { symbol: { legend: true }, r: { legend: true }, marks: [] }));
  assert.deepEqual(warnings, ["jupyter.chart draws only a color legend; the r, symbol legend is left out"]);
});

test("the same continuous legend gives the same SVG", () => {
  const a = legendSVG(scale("linear", [0, 10]), 400).svg;
  assert.equal(a, legendSVG(scale("linear", [0, 10]), 400).svg);
  assert.match(a, /<linearGradient id="ramp-[0-9a-z]+"/);
});

test("a ramp samples Plot's interpolator, or steps through a Date domain", () => {
  const seen: number[] = [];
  const interpolated = legendSVG({ ...scale("log", [1, 10000]), range: [0, 1], interpolate: (t: number) => (seen.push(t), `c${t}`) }, 400);
  assert.equal(seen.length, 17);
  assert.match(interpolated.svg, /stop-color="c0.5"/);
  const applied: unknown[] = [];
  const dates = { type: "utc", domain: [new Date(0), new Date(16_000)], apply: (v: Date) => (applied.push(v), `t${v.getTime()}`) };
  const ramp = legendSVG(dates, 400).svg;
  assert.match(ramp, /stop-color="t8000"/);
  assert.match(ramp, />1970-01-01</);
});

test("a failed load or render is retried, not kept", async () => {
  let fail = true;
  const chart = createChart({
    importModule: async (s) => {
      if (fail) throw new Error(`offline: ${s}`);
      return { parseHTML: () => ({ document: {} }) };
    },
  });
  const { Plot } = fakePlot();
  const d = chart(Plot, { marks: [] });
  await assert.rejects(show(d), /offline/);
  fail = false;
  assert.match((await show(d))["image/svg+xml"] as string, /<svg/);
});

test("{ spec: true } keeps a Vega-Lite v4 spec under the v4 type; null options are fine", async () => {
  const { chart } = setup();
  const spec = { $schema: "https://vega.github.io/schema/vega-lite/v4.json", mark: "bar" };
  assert.ok("application/vnd.vegalite.v4+json" in (await show(chart(spec, { spec: true }))));
  assert.ok("image/svg+xml" in (await show(chart({ mark: "bar" }, null))));
});

test("Plot: a hexagon mark is named for its shape, not \"dot\" (#602)", async () => {
  const { chart } = setup();
  const hexagon = { draw() {} };
  const mark = (symbol?: object) => ({ ariaLabel: "dot", symbol, data: [1, 2] });
  const { Plot } = fakePlot();
  const hexPlot = { ...Plot, hexagon: () => mark(hexagon) };
  const names = async (plot: object, marks: object[]) =>
    ((await show(chart(plot, { marks })))["text/plain"] as string).split(" chart")[0];
  assert.equal(await names(hexPlot, [mark(hexagon)]), "Plot hexagon");
  assert.equal(await names(hexPlot, [mark(hexagon), mark({ draw() {} })]), "Plot hexagon, dot");
  // A symbol per point leaves the mark without one.
  assert.equal(await names(hexPlot, [mark()]), "Plot dot");
  // A Plot that can't say keeps the marks' own names.
  assert.equal(await names(Plot, [mark(hexagon), mark()]), "Plot dot");
  const broken = () => {
    throw new Error("no hexagon");
  };
  assert.equal(await names({ ...Plot, hexagon: broken }, [mark(hexagon)]), "Plot dot");
});

test("legends: swatches for categories, a ramp for a continuous scale", () => {
  const cat = legendSVG(scale("ordinal", ["a", "b"], "kind"), 400);
  assert.match(cat.svg, /<rect x="0" y="16" width="10" height="10" fill="#111111"\/>/);
  assert.equal(cat.height, 30);
  const ramp = legendSVG(scale("linear", [0, 10]), 400);
  assert.match(ramp.svg, /<linearGradient/);
  assert.match(ramp.svg, />0</);
  assert.match(ramp.svg, />10</);
  assert.deepEqual(legendSVG(undefined, 400), { svg: "", height: 0 });
  // Swatches wrap at the chart's width.
  const many = legendSVG(scale("ordinal", Array.from({ length: 30 }, (_, i) => `category ${i}`)), 300);
  assert.ok(many.height > 50);
});

test("SVG helpers", () => {
  assert.deepEqual(svgSize('<svg width="10" height="20">'), { width: 10, height: 20 });
  assert.deepEqual(svgSize('<svg viewBox="0 0 30 40">'), { width: 30, height: 40 });
  assert.deepEqual(svgSize("<g/>"), { width: 640, height: 400 });
  assert.equal(withNamespace('<svg xmlns="x"/>'), '<svg xmlns="x"/>');
  assert.match(composeSVG('<svg width="10" height="20"></svg>', {}), /height="20" viewBox="0 0 10 20"/);
  assert.equal(isPlotModule({ plot() {}, barY() {} }), true);
  assert.equal(isPlotModule({ plot() {} }), false);
  assert.equal(summarizePlot({}, { marks: [] }), "Plot chart");
});

test("the browser kernel's CHART_MODULES name what jupyter.chart imports", async () => {
  const { CHART_MODULES } = await import("../src/browser/mod.ts");
  assert.deepEqual(CHART_MODULES, { vega: VEGA, vegaLite: VEGA_LITE, linkedom: LINKEDOM });
});

test("the Plotly rule: an array of trace objects in data, and no Vega key", () => {
  assert.equal(isPlotlyFigure({ data: [{ type: "surface", z: [[1]] }] }), true);
  assert.equal(isPlotlyFigure({ data: [], layout: {} }), true);
  assert.equal(isPlotlyFigure({ data: { values: [] }, mark: "bar" }), false, "Vega-Lite");
  assert.equal(isPlotlyFigure({ data: [{ name: "t", values: [] }], marks: [] }), false, "Vega");
  assert.equal(isPlotlyFigure({ $schema: "https://vega.github.io/schema/vega/v5.json", data: [] }), false);
  assert.equal(isPlotlyFigure({ data: [1, 2] }), false, "traces are objects");
  assert.equal(isPlotlyFigure([{ data: [] }]), false);
});

test("a Plotly figure: the figure, an HTML form and a summary, with nothing loaded", async () => {
  const { chart, loads } = setup();
  const figure = {
    data: [{ type: "surface", x: [0, 1, 2], y: [0, 1], z: [[1, 2, 3], [4, 5, 6]], name: "</script>" }],
    layout: { title: { text: "Bowl" } },
  };
  const bundle = await show(chart(figure));
  assert.deepEqual(loads, []);
  assert.deepEqual(Object.keys(bundle).sort(), ["application/vnd.plotly.v1+json", "text/html", "text/plain"]);
  assert.deepEqual(bundle["application/vnd.plotly.v1+json"], figure);
  const html = bundle["text/html"] as string;
  const id = /^<div id="(plotly-[^"]+)"><\/div><script>/.exec(html)?.[1];
  assert.ok(id, html.slice(0, 80));
  assert.ok(html.includes(JSON.stringify(id)), "the script draws into its own div");
  assert.ok(html.includes(PLOTLY_JS));
  assert.equal(html.match(/<\/script>/g)?.length, 1, "data can't end the script tag");
  assert.equal(
    bundle["text/plain"],
    'Plotly surface chart "Bowl": 1 trace, x (0 to 2), y (0 to 1), z (1 to 6)\n  trace 1: surface "</script>", 3 x 2 grid',
  );
  // Two outputs get two ids.
  const again = await show(chart(figure));
  assert.notEqual(again["text/html"], html);
});

test("Plotly: typed arrays go out as arrays; a large figure warns", async () => {
  const { chart, warnings } = setup();
  const bundle = await show(chart({ data: [{ y: new Float64Array([1, 2]) }] }));
  assert.deepEqual(bundle["application/vnd.plotly.v1+json"], { data: [{ y: [1, 2] }] });
  assert.ok((bundle["text/html"] as string).includes('"y":[1,2]'));
  assert.equal(warnings.length, 0);
  await show(chart({ data: [{ y: Array.from({ length: 400_000 }, (_, i) => i) }] }));
  assert.match(warnings[0], /Plotly figure is 2\.\d MB/);
});

test("Plotly summary: axis titles, layout ranges, categories and several traces", () => {
  assert.equal(
    summarizePlotly({
      data: [
        { x: ["a", "b", "c"], y: [3, 1, 2], type: "bar", name: "sales" },
        { x: ["a", "b", "c"], y: [2.5, 1.5, null] },
      ],
      layout: { title: "Sales", xaxis: { title: { text: "Region" } }, yaxis: { title: "Units", range: [0, 4] } },
    }),
    [
      'Plotly bar, scatter chart "Sales": 2 traces, x="Region" (3 values), y="Units" (0 to 4)',
      '  trace 1: bar "sales", 3 points',
      "  trace 2: scatter, 3 points",
    ].join("\n"),
  );
  assert.equal(
    summarizePlotly({
      data: [{ type: "scatter3d", x: [0, 1], y: [0, 1], z: [-1, 1] }],
      layout: { scene: { zaxis: { title: { text: "Loss" } } } },
    }),
    'Plotly scatter3d chart: 1 trace, x (0 to 1), y (0 to 1), z="Loss" (-1 to 1)\n  trace 1: scatter3d, 2 points',
  );
  assert.equal(
    summarizePlotly({ data: [{ type: "pie", values: [1, 2], labels: ["a", "b"] }] }),
    "Plotly pie chart: 1 trace\n  trace 1: pie, 2 points",
  );
  assert.equal(
    summarizePlotly({ data: [{ type: "heatmap", z: [[1, 2], [3, 40]] }] }),
    "Plotly heatmap chart: 1 trace\n  trace 1: heatmap, 2 x 2 grid, z 1 to 40",
  );
  assert.equal(summarizePlotly({ data: [] }), "Plotly chart: 0 traces");
  const many = summarizePlotly({ data: Array.from({ length: 12 }, () => ({ y: [1] })) });
  assert.match(many, /^Plotly scatter chart: 12 traces, y \(1 to 1\)\n/);
  assert.match(many, /\n {2}trace 10: scatter, 1 point\n {2}\.\.\. 2 more traces$/);
});
