---
outline: [2, 3]
---

# Chart gallery

`jupyter.chart` draws a chart from a spec or a few options and shows it in
the notebook. It takes a [Vega-Lite](https://vega.github.io/vega-lite/) or
[Vega](https://vega.github.io/vega/) spec, the
[Observable Plot](https://observablehq.com/plot/) module with its options,
or a [Plotly](https://plotly.com/javascript/) figure. This page shows a
wide range of charts, each with the code that makes it, so you can start
from the one closest to what you need. The rules (what loads, what a
chart's output holds, what differs by runtime) are in
[the `jupyter` namespace](jupyter-api.md#charts).

Each output is the real output from the `cdp-node` kernel when these docs
were built. Vega-Lite, Vega and Plot charts are one SVG, drawn in the
kernel, so they look the same in every frontend. Plotly figures are JSON,
drawn by plotly.js in the page. Every chart also carries a text summary
of what it shows, for agents and consoles that can't see the picture. The
data is made up, and small enough to sit in the cell. Where it needs noise
it comes from a seeded generator, so the charts are the same on every
build.

<!-- notebook: public/notebooks/charts.ipynb -->

A small seeded random number generator, and two helpers, which later cells
use:

```ts cell
// mulberry32: the same sequence for the same seed.
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = rng(2026);
// A normally distributed number (Box-Muller), with a mean and a spread.
const normal = (mean = 0, sd = 1) =>
  mean + sd * Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
const linspace = (a: number, b: number, n: number) =>
  Array.from({ length: n }, (_, i) => a + ((b - a) * i) / (n - 1));
const round = (x: number, digits = 1) => Math.round(x * 10 ** digits) / 10 ** digits;
// The ISO date of the nth day from a start date.
const day = (start: string, n: number) => new Date(Date.parse(start) + n * 864e5).toISOString().slice(0, 10);
"ready";
```

## Vega-Lite

A Vega-Lite spec is a JSON object that says what data to draw, which
mark to draw it with, and how fields map to position, color and size.
Pass it to `jupyter.chart`. The [Vega-Lite
gallery](https://vega.github.io/vega-lite/examples/) has many more.

### Sorted bar

Compare one number across a few categories, with the longest bar first.
Long labels read better on a horizontal bar.

```ts cell
jupyter.chart({
  title: "Mass of the Galilean moons",
  data: { values: [
    { moon: "Io", mass: 8.93 },
    { moon: "Europa", mass: 4.8 },
    { moon: "Ganymede", mass: 14.82 },
    { moon: "Callisto", mass: 10.76 },
  ] },
  mark: "bar",
  encoding: {
    y: { field: "moon", type: "nominal", sort: "-x", title: null },
    x: { field: "mass", type: "quantitative", title: "Mass (10²² kg)" },
  },
});
```

### Grouped bar

Compare a number across categories for each of a few groups, side by side.
`xOffset` places the bars of one category next to each other.

```ts cell
jupyter.chart({
  title: "Issues closed per quarter",
  data: { values: [
    { quarter: "Q1", team: "Kernel", closed: 31 }, { quarter: "Q1", team: "Docs", closed: 18 },
    { quarter: "Q2", team: "Kernel", closed: 44 }, { quarter: "Q2", team: "Docs", closed: 25 },
    { quarter: "Q3", team: "Kernel", closed: 38 }, { quarter: "Q3", team: "Docs", closed: 33 },
    { quarter: "Q4", team: "Kernel", closed: 52 }, { quarter: "Q4", team: "Docs", closed: 29 },
  ] },
  mark: "bar",
  encoding: {
    x: { field: "quarter", type: "nominal", axis: { labelAngle: 0 }, title: null },
    xOffset: { field: "team" },
    y: { field: "closed", type: "quantitative", title: "Issues closed" },
    color: { field: "team", type: "nominal" },
  },
});
```

### Stacked bar

Show a total and what it is made of. Stacking is the default for a bar
with a color field.

```ts cell
const severities = ["low", "medium", "high"];
const months = ["Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
jupyter.chart({
  title: "Bug reports by severity",
  data: { values: months.flatMap((month, i) =>
    severities.map((severity, k) => ({ month, severity, rank: k, reports: Math.round(14 - 2 * k + 4 * Math.sin(i + k * 2)) }))) },
  mark: "bar",
  width: { step: 36 },
  encoding: {
    x: { field: "month", type: "ordinal", sort: months, axis: { labelAngle: 0 }, title: null },
    y: { field: "reports", type: "quantitative", title: "Reports" },
    color: { field: "severity", type: "nominal", sort: severities },
    order: { field: "rank", type: "quantitative", sort: "ascending" },
  },
});
```

### Multi-series line over dates

Follow several series through time. A field of type `temporal` makes a
date axis with sensible ticks.

```ts cell
const telescopes = ["Telescope A", "Telescope B", "Telescope C"];
const dailyObservations = Array.from({ length: 30 }, (_, i) => i).flatMap((i) =>
  telescopes.map((telescope, k) => ({
    date: day("2026-11-01", i),
    telescope,
    observations: Math.round(120 / (k + 1) + 3 * i / (k + 1) + normal(0, 6)),
  })));
jupyter.chart({
  title: "Observations per night",
  data: { values: dailyObservations },
  mark: { type: "line", strokeWidth: 2 },
  encoding: {
    x: { field: "date", type: "temporal", axis: { format: "%d %b", tickCount: 6 }, title: null },
    y: { field: "observations", type: "quantitative", title: "Observations" },
    color: { field: "telescope", type: "nominal" },
  },
});
```

### Stacked area

Show how a total over time divides between its parts.

```ts cell
const sources = ["search", "docs links", "social"];
jupyter.chart({
  title: "Site visits by source, 2026",
  data: { values: Array.from({ length: 12 }, (_, m) => m).flatMap((m) =>
    sources.map((source, k) => ({
      date: `2026-${String(m + 1).padStart(2, "0")}-01`,
      source,
      visits: Math.round(800 * (3 - k) + 70 * m * (3 - k) + 150 * Math.cos(m / 2 + k)),
    }))) },
  mark: { type: "area", opacity: 0.85 },
  encoding: {
    x: { field: "date", type: "temporal", timeUnit: "yearmonth", title: null },
    y: { field: "visits", type: "quantitative", title: "Visits" },
    color: { field: "source", type: "nominal" },
  },
});
```

### Scatter with color and size

Compare two numbers across many items, and bring in a category (color)
and a third number (size).

```ts cell
const methods = ["transit", "radial velocity", "imaging"];
const planets = Array.from({ length: 36 }, (_, i) => {
  const method = methods[[0, 0, 0, 1, 1, 2][i % 6]];
  const period = Math.exp(normal(method === "transit" ? 2 : 4.5, 1.1));
  return {
    method,
    period_days: round(period, 2),
    radius: round(Math.max(0.3, 0.8 + 0.5 * Math.log(period + 1) + normal(0, 0.5)), 2),
    mass: round(Math.exp(normal(1 + methods.indexOf(method), 0.8)), 1),
  };
});
jupyter.chart({
  title: "Exoplanets",
  data: { values: planets },
  mark: { type: "circle", opacity: 0.75 },
  encoding: {
    x: { field: "period_days", type: "quantitative", scale: { type: "log" }, title: "Orbital period (days)" },
    y: { field: "radius", type: "quantitative", title: "Radius (Earths)" },
    size: { field: "mass", type: "quantitative", title: "Mass (Earths)", scale: { range: [30, 600] } },
    color: { field: "method", type: "nominal", title: "Discovered by" },
  },
});
```

### Histogram

Show how values spread. `bin` groups a number into ranges and an
`aggregate` of `count` counts each one.

```ts cell
const responseTimes = Array.from({ length: 400 }, () => ({ ms: round(Math.exp(normal(4.6, 0.45)), 0) }));
jupyter.chart({
  title: "Response time",
  data: { values: responseTimes },
  mark: "bar",
  encoding: {
    x: { field: "ms", bin: { maxbins: 24 }, title: "Milliseconds" },
    y: { aggregate: "count", title: "Requests" },
  },
});
```

### Heatmap

Show a number for each pair of two categories, as color. Here, commits by
weekday and hour.

```ts cell
const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const commits = weekdays.flatMap((weekday, d) =>
  Array.from({ length: 24 }, (_, hour) => ({
    weekday,
    hour,
    commits: Math.max(0, Math.round((d < 5 ? 9 : 2) * Math.exp(-((hour - 14) ** 2) / 30) + normal(0, 0.8))),
  })));
jupyter.chart({
  title: "Commits by weekday and hour",
  data: { values: commits },
  mark: "rect",
  encoding: {
    x: { field: "hour", type: "ordinal", title: "Hour of day" },
    y: { field: "weekday", type: "ordinal", sort: weekdays, title: null },
    color: { field: "commits", type: "quantitative", scale: { scheme: "blues" }, title: "Commits" },
  },
});
```

### Box plot

Compare how values spread across groups: the median, the middle half, and
the points beyond.

```ts cell
const readoutTimes = ["Camera A", "Camera B", "Camera C", "Camera D"].flatMap((camera, k) =>
  Array.from({ length: 24 }, () => ({ camera, seconds: round(Math.exp(normal(3.2 - 0.25 * k, 0.25 + 0.05 * k)), 1) })));
jupyter.chart({
  title: "Readout time by camera",
  data: { values: readoutTimes },
  mark: { type: "boxplot", extent: 1.5 },
  width: { step: 60 },
  encoding: {
    x: { field: "camera", type: "nominal", title: null, axis: { labelAngle: 0 } },
    y: { field: "seconds", type: "quantitative", title: "Seconds" },
    color: { field: "camera", type: "nominal", legend: null },
  },
});
```

### Donut

Show parts of a whole, when there are only a few parts. An `arc` mark with
an `innerRadius` leaves the hole.

```ts cell
jupyter.chart({
  title: "Where the observing time goes",
  data: { values: [
    { use: "Survey", hours: 540 },
    { use: "Follow-up", hours: 270 },
    { use: "Calibration", hours: 110 },
    { use: "Maintenance", hours: 80 },
  ] },
  mark: { type: "arc", innerRadius: 55, outerRadius: 100, stroke: "#fff" },
  encoding: {
    theta: { field: "hours", type: "quantitative", stack: true },
    color: { field: "use", type: "nominal", sort: { field: "hours", order: "descending" } },
  },
});
```

### Layers: line, points and a mean

Draw several marks over the same data with `layer`. This one adds the
points to a line, and a dashed rule at the mean. The rule has no `x`, so
it spans the chart.

```ts cell
const buildMinutes = [
  7.2, 6.8, 7.5, 9.1, 8.4, 6.9, 6.5, 7.8, 10.2, 8.8, 7.1, 6.6, 7.3, 6.4,
].map((minutes, i) => ({ date: day("2026-12-01", i), minutes }));
jupyter.chart({
  title: "CI time per day",
  data: { values: buildMinutes },
  layer: [
    {
      mark: "line",
      encoding: {
        x: { field: "date", type: "temporal", axis: { format: "%d %b", tickCount: 5 }, title: null },
        y: { field: "minutes", type: "quantitative", title: "Minutes" },
      },
    },
    {
      mark: { type: "point", filled: true, size: 60 },
      encoding: { x: { field: "date", type: "temporal" }, y: { field: "minutes", type: "quantitative" } },
    },
    {
      mark: { type: "rule", strokeDash: [6, 4], color: "#d1495b" },
      encoding: { y: { aggregate: "mean", field: "minutes", type: "quantitative" } },
    },
  ],
});
```

### Small multiples

Draw the same chart once for each value of a field, on shared axes.
`facet` with `columns` wraps the panels.

```ts cell
jupyter.chart({
  title: "Observations per night, by telescope",
  data: { values: dailyObservations },
  facet: { field: "telescope", type: "nominal", columns: 3, title: null },
  spec: {
    width: 150,
    height: 110,
    mark: "area",
    encoding: {
      x: { field: "date", type: "temporal", axis: { format: "%d %b", tickCount: 3 }, title: null },
      y: { field: "observations", type: "quantitative", title: "Observations" },
    },
  },
});
```

### Trend line

Draw the straight line that best fits a scatter. The `regression`
transform fits it, and a second layer draws it.

```ts cell
const trial = Array.from({ length: 40 }, (_, i) => {
  const dose = round(0.5 + (i * 9.5) / 39, 2);
  return { dose, response: round(12 + 6.5 * Math.log(dose + 1) * 2 + normal(0, 2.2), 1) };
});
jupyter.chart({
  title: "Response against dose, with a fitted line",
  data: { values: trial },
  layer: [
    {
      mark: { type: "point", filled: true, opacity: 0.7 },
      encoding: {
        x: { field: "dose", type: "quantitative", title: "Dose (mg)" },
        y: { field: "response", type: "quantitative", title: "Response" },
      },
    },
    {
      transform: [{ regression: "response", on: "dose" }],
      mark: { type: "line", color: "#d1495b", strokeWidth: 2.5 },
      encoding: {
        x: { field: "dose", type: "quantitative" },
        y: { field: "response", type: "quantitative" },
      },
    },
  ],
});
```

### Bar with labels

Print each bar's value on it, with a text layer over the bars.

```ts cell
jupyter.chart({
  title: "Orbital period of the Galilean moons",
  data: { values: [
    { moon: "Io", days: 1.77 },
    { moon: "Europa", days: 3.55 },
    { moon: "Ganymede", days: 7.15 },
    { moon: "Callisto", days: 16.69 },
  ] },
  encoding: {
    y: { field: "moon", type: "nominal", sort: null, title: null },
    x: { field: "days", type: "quantitative", title: "Days", scale: { domain: [0, 20] } },
  },
  layer: [
    { mark: "bar" },
    { mark: { type: "text", align: "left", dx: 4 }, encoding: { text: { field: "days", type: "quantitative", format: ".2f" } } },
  ],
});
```

### Two views side by side

`hconcat` puts charts next to each other (`vconcat` stacks them). Each
view has its own encoding; the data is shared.

```ts cell
jupyter.chart({
  data: { values: planets },
  hconcat: [
    {
      title: "How many, by method",
      mark: "bar",
      width: 140,
      height: { step: 30 },
      encoding: {
        y: { field: "method", type: "nominal", title: null, sort: "-x" },
        x: { aggregate: "count", title: "Planets" },
        color: { field: "method", type: "nominal", legend: null },
      },
    },
    {
      title: "Radius, by method",
      mark: { type: "boxplot" },
      width: 140,
      encoding: {
        x: { field: "method", type: "nominal", title: null, axis: { labelAngle: -20 } },
        y: { field: "radius", type: "quantitative", title: "Radius (Earths)" },
        color: { field: "method", type: "nominal", legend: null },
      },
    },
  ],
});
```

## Observable Plot

Pass `jupyter.chart` the Plot module and the options you would give
`Plot.plot`. Import it once; the cells below share it. `jupyter.chart`
draws `title`, `subtitle`, `caption` and the color legend into the SVG,
where Plot would put them in HTML beside it.

```ts cell
import * as Plot from "npm:@observablehq/plot@0.6";
"Plot loaded";
```

### Scatter with a color ramp

`Plot.dot` draws a point per row. A continuous field in `fill` gets a
ramp, and `color: { legend: true }` draws it.

```ts cell
const stars = Array.from({ length: 70 }, () => {
  const temperature = Math.exp(normal(8.5, 0.3));
  return {
    temperature: Math.round(temperature),
    luminosity: round(Math.exp(0.9 * Math.log(temperature / 5800) * 4 + normal(0, 0.6)), 3),
    age: round(Math.abs(normal(4, 2.5)), 1),
  };
});
jupyter.chart(Plot, {
  title: "Stars by temperature and luminosity",
  color: { legend: true, scheme: "viridis", label: "Age (billion years)" },
  x: { type: "log", label: "Surface temperature (K)" },
  y: { type: "log", label: "Luminosity (Suns)", tickFormat: "~g" },
  marks: [Plot.dot(stars, { x: "temperature", y: "luminosity", fill: "age", r: 5 })],
});
```

### Line with a zero rule

`Plot.lineY` draws a series, and `Plot.ruleY([0])` marks zero, which a
chart of changes needs.

```ts cell
let level = 0;
const drift = Array.from({ length: 60 }, (_, i) => ({ week: i + 1, change: round((level += normal(0, 1.2) - 0.05), 2) }));
const low = drift.reduce((a, b) => (b.change < a.change ? b : a));
jupyter.chart(Plot, {
  title: "Change in open issues since the start of the year",
  x: { label: "Week" },
  y: { label: "Issues", grid: true },
  marks: [
    Plot.ruleY([0]),
    Plot.lineY(drift, { x: "week", y: "change", stroke: "#2a6fdb", strokeWidth: 2 }),
    Plot.text([low], { x: "week", y: "change", text: (d) => `Low: ${d.change} in week ${d.week}`, textAnchor: "end", dx: -8, dy: -8, fontWeight: "bold" }),
    Plot.dot([low], { x: "week", y: "change", fill: "#d1495b" }),
  ],
});
```

### Contours of a function

`Plot.contour` draws the level curves of f(x, y), the flat view of a
[3D surface](#plotly). Give it a function and the area to sample.

```ts cell
jupyter.chart(Plot, {
  title: "f(x, y) = sin(x) · cos(y) + x / 4",
  color: { legend: true, scheme: "rdbu", label: "f", type: "diverging" },
  x: { label: "x" },
  y: { label: "y" },
  marks: [
    Plot.contour({
      x1: -3, x2: 3, y1: -3, y2: 3,
      fill: (x: number, y: number) => Math.sin(x) * Math.cos(y) + x / 4,
      thresholds: 14,
      stroke: "currentColor",
      strokeWidth: 0.4,
    }),
  ],
});
```

### Density

`Plot.density` shades where points are concentrated, for a scatter too
dense to read point by point.

```ts cell
const blobs = Array.from({ length: 500 }, (_, i) =>
  i % 3 === 0
    ? { x: round(normal(2, 0.7), 2), y: round(normal(3, 0.8), 2) }
    : { x: round(normal(-1, 1.1), 2), y: round(normal(0, 1), 2) });
jupyter.chart(Plot, {
  title: "Where the observations fall",
  color: { legend: true, scheme: "ylgnbu", label: "Density" },
  marks: [
    Plot.density(blobs, { x: "x", y: "y", fill: "density", bandwidth: 14, thresholds: 12 }),
    Plot.dot(blobs, { x: "x", y: "y", r: 1.2, fill: "currentColor", fillOpacity: 0.35 }),
  ],
});
```

### Hexbin

`Plot.hexbin` groups points into hexagons and colors each by its count,
which keeps the size of the picture the same however many points there are.

```ts cell
jupyter.chart(Plot, {
  title: "Hexbin of the same observations",
  color: { legend: true, scheme: "magma", label: "Observations" },
  marks: [Plot.hexagon(blobs, Plot.hexbin({ fill: "count" }, { x: "x", y: "y", binWidth: 22 }))],
});
```

### Calendar-style cells

`Plot.cell` fills a grid of squares, as in a contribution calendar: weeks
across, weekdays down.

```ts cell
const activity = Array.from({ length: 26 * 7 }, (_, i) => ({
  week: Math.floor(i / 7),
  weekday: i % 7,
  commits: Math.max(0, Math.round((i % 7 < 5 ? 5 : 1) * (1 + Math.sin(i / 20)) + normal(0, 1.5))),
}));
jupyter.chart(Plot, {
  title: "Commits per day, 26 weeks",
  height: 240,
  marginLeft: 40,
  color: { legend: true, scheme: "greens", label: "Commits" },
  x: { label: "Week", ticks: 13 },
  y: { tickFormat: (d: number) => "MTWTFSS"[d], label: null },
  marks: [Plot.cell(activity, { x: "week", y: "weekday", fill: "commits", inset: 0.5 })],
});
```

### Categorical legend

For a color field of categories, `legend: true` draws swatches into the
SVG. `legend: "swatches"` forces them and `"ramp"` forces a ramp.

```ts cell
const apertures = [
  { telescope: "Scope A", cm: 38, kind: "reflector" },
  { telescope: "Scope B", cm: 41, kind: "reflector" },
  { telescope: "Scope C", cm: 36, kind: "reflector" },
  { telescope: "Scope D", cm: 29, kind: "refractor" },
  { telescope: "Scope E", cm: 27, kind: "refractor" },
  { telescope: "Scope F", cm: 22, kind: "refractor" },
];
jupyter.chart(Plot, {
  title: "Aperture of each telescope",
  color: { legend: "swatches", domain: ["reflector", "refractor"] },
  x: { label: null },
  y: { label: "Centimetres", grid: true },
  marks: [
    Plot.barY(apertures, { x: "telescope", y: "cm", fill: "kind", sort: { x: "-y" } }),
    Plot.ruleY([0]),
  ],
});
```

### Title, subtitle and caption

Plot draws these beside its SVG, as HTML. `jupyter.chart` draws them
into the SVG instead, so they travel with the chart.

```ts cell
const exports_ = Array.from({ length: 24 }, (_, i) => ({ month: i, tonnes: round(40 + 1.8 * i + 6 * Math.sin(i / 2) + normal(0, 1.5), 1) }));
jupyter.chart(Plot, {
  title: "Regolith shipped to the orbital depot",
  subtitle: "Monthly, over two years, in tonnes",
  caption: "Source: made-up figures for this gallery.",
  x: { label: "Month" },
  y: { label: "Tonnes", grid: true, zero: true },
  marks: [
    Plot.areaY(exports_, { x: "month", y: "tonnes", fill: "#2a6fdb", fillOpacity: 0.2 }),
    Plot.lineY(exports_, { x: "month", y: "tonnes", stroke: "#2a6fdb", strokeWidth: 2 }),
  ],
});
```

## Vega

A [Vega](https://vega.github.io/vega/) spec is the lower level under
Vega-Lite: you write the scales, axes and marks yourself. `jupyter.chart`
tells it by its `$schema`, which a Vega spec needs
(`https://vega.github.io/schema/vega/v5.json`).

### A bar chart in Vega

```ts cell
jupyter.chart({
  $schema: "https://vega.github.io/schema/vega/v5.json",
  width: 360,
  height: 200,
  padding: 5,
  data: [{
    name: "table",
    values: [
      { category: "A", amount: 28 }, { category: "B", amount: 55 }, { category: "C", amount: 43 },
      { category: "D", amount: 91 }, { category: "E", amount: 81 }, { category: "F", amount: 53 },
    ],
  }],
  scales: [
    { name: "xscale", type: "band", domain: { data: "table", field: "category" }, range: "width", padding: 0.1 },
    { name: "yscale", domain: { data: "table", field: "amount" }, nice: true, range: "height" },
  ],
  axes: [
    { orient: "bottom", scale: "xscale" },
    { orient: "left", scale: "yscale", title: "Amount" },
  ],
  marks: [{
    type: "rect",
    from: { data: "table" },
    encode: {
      enter: {
        x: { scale: "xscale", field: "category" },
        width: { scale: "xscale", band: 1 },
        y: { scale: "yscale", field: "amount" },
        y2: { scale: "yscale", value: 0 },
        fill: { value: "#4c78a8" },
      },
    },
  }],
});
```

## Plotly

A [Plotly](https://plotly.com/javascript/) figure is the `{ data, layout }`
object you would give `Plotly.newPlot`. The kernel loads nothing for it:
the figure goes out as JSON, and the frontend draws it with plotly.js, so
these charts are interactive where plotly.js runs (drag a 3D plot to turn
it, hover for values). [3D plots](jupyter-api.md#3d-plots) lists which
frontends draw them. Keep grids small, since the notebook saves every
point.

### Surface

A function of two variables, as a surface.

```ts cell
const grid = linspace(-3, 3, 30);
jupyter.chart({
  data: [{
    type: "surface",
    x: grid,
    y: grid,
    z: grid.map((y) => grid.map((x) => round(Math.sin(Math.hypot(x, y) * 1.6) / (1 + Math.hypot(x, y) / 2), 3))),
    colorscale: "Viridis",
  }],
  layout: { title: { text: "A ripple: sin(1.6r) / (1 + r/2)" }, height: 480, margin: { l: 0, r: 0, b: 0, t: 40 } },
});
```

### 3D scatter

Points in space, here a helix of measurements with a color for the height.

```ts cell
const turns = linspace(0, 6 * Math.PI, 120);
jupyter.chart({
  data: [{
    type: "scatter3d",
    mode: "markers",
    x: turns.map((t) => round(Math.cos(t) * (1 + t / 20) + normal(0, 0.05), 3)),
    y: turns.map((t) => round(Math.sin(t) * (1 + t / 20) + normal(0, 0.05), 3)),
    z: turns.map((t) => round(t / 4, 3)),
    marker: { size: 4, color: turns, colorscale: "Portland", opacity: 0.9 },
  }],
  layout: { title: { text: "A helix" }, height: 480, margin: { l: 0, r: 0, b: 0, t: 40 } },
});
```

### Contour

The flat view of a surface: lines of equal value, filled.

```ts cell
const field = linspace(-3, 3, 40);
const peak = (x: number, y: number, cx: number, cy: number, w: number) => Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / w);
jupyter.chart({
  data: [{
    type: "contour",
    x: field,
    y: field,
    z: field.map((y) => field.map((x) => round(peak(x, y, -1, -1, 1.2) + 0.7 * peak(x, y, 1.5, 1, 0.8), 3))),
    colorscale: "Blues",
    reversescale: true,
    contours: { coloring: "heatmap", showlabels: true },
  }],
  layout: { title: { text: "Two peaks" }, height: 420, xaxis: { title: { text: "x" } }, yaxis: { title: { text: "y" } } },
});
```

### Polar

A radar chart, with one value on each axis around a circle.

```ts cell
const axes = ["Range", "Power", "Mass", "Resilience", "Cost", "Range"];
jupyter.chart({
  data: [
    { type: "scatterpolar", name: "Probe A", fill: "toself", r: [3, 4, 3, 5, 5, 3], theta: axes },
    { type: "scatterpolar", name: "Probe B", fill: "toself", r: [5, 5, 4, 3, 3, 5], theta: axes },
  ],
  layout: {
    title: { text: "Two probe designs, scored 0 to 5" },
    polar: { radialaxis: { visible: true, range: [0, 5] } },
    height: 420,
  },
});
```

### Sunburst

Nested parts of a whole, as rings. The same data works as a `treemap`.

```ts cell
jupyter.chart({
  data: [{
    type: "sunburst",
    labels: ["Mission", "Spacecraft", "Ground", "Science", "Bus", "Power", "Comms", "Operations", "Imager", "Spectrometer"],
    parents: ["", "Mission", "Mission", "Mission", "Spacecraft", "Spacecraft", "Ground", "Ground", "Science", "Science"],
    values: [0, 0, 0, 0, 30, 20, 12, 22, 25, 15],
    branchvalues: "remainder",
  }],
  layout: { title: { text: "Budget of a made-up mission, in millions" }, height: 460, margin: { l: 0, r: 0, b: 0, t: 40 } },
});
```

## Tips

**Keep the spec.** `jupyter.chart(spec, { spec: true })` also sends the
Vega-Lite or Vega spec, as `application/vnd.vegalite.v5+json` or
`application/vnd.vega.v5+json`, for a frontend that draws Vega itself
(JupyterLab does, with its Vega renderer). The SVG is still sent.

```ts cell
jupyter.chart({
  data: { values: [{ a: "x", b: 3 }, { a: "y", b: 5 }] },
  mark: "bar",
  width: { step: 60 },
  encoding: {
    x: { field: "a", type: "nominal", axis: { labelAngle: 0 } },
    y: { field: "b", type: "quantitative" },
  },
}, { spec: true });
```

**Aggregate before you chart.** Every point of a chart is in the notebook,
and a chart past 2 MB of SVG logs a warning. Let DuckDB do the counting
with [`jupyter.sql`](jupyter-api.md#sql-with-duckdb), and chart what comes
back: 200,000 events become 24 bars. These events are made by a formula, so
they are the same on every build, and they bunch around midday.

```ts cell
const { rows: perHour } = await jupyter.sql`
  select cast(floor(24 * (u1 + u2) / 2) as integer) as hour, count(*) as events
  from (
    select (range * 7919 % 10007) / 10007.0 as u1,
           (range * 104729 % 10009) / 10009.0 as u2
    from range(200000))
  group by hour
  order by hour`;
jupyter.chart({
  title: "200,000 events, by hour of day",
  data: { values: perHour },
  mark: "bar",
  encoding: {
    x: { field: "hour", type: "ordinal", title: "Hour" },
    y: { field: "events", type: "quantitative", title: "Events" },
  },
});
```

**Shorter calls.** The helpers don't depend on `this`, so you can take them
off `jupyter` once and call them by name:

```ts cell
const { chart, table, sql, md } = jupyter;
chart({
  title: "Same chart, shorter call",
  data: { values: [{ moon: "Io", km: 1821.6 }, { moon: "Europa", km: 1560.8 }] },
  mark: "bar",
  width: { step: 60 },
  encoding: {
    x: { field: "moon", type: "nominal", axis: { labelAngle: 0 } },
    y: { field: "km", type: "quantitative" },
  },
});
```
