import { test } from "node:test";
import assert from "node:assert/strict";
import type MarkdownIt from "markdown-it";
import { type Output, renderOutput } from "../docs/.vitepress/notebook.ts";

// renderOutput (docs/.vitepress/notebook.ts) shows a saved output on the docs
// page. The page doesn't run output scripts, so a bundle whose HTML is only a
// script's placeholder shows its next type; every other HTML shows as it is.

// Only text/markdown outputs use the renderer, and none of these do.
const md = {} as MarkdownIt;
const display = (data: Record<string, unknown>): Output => ({ output_type: "display_data", data });
const render = (data: Record<string, unknown>) => renderOutput(md, display(data), {});

// What a Plotly bundle's HTML form is: a placeholder div and scripts.
const plotlyHTML = `<div id="p"></div><script>Plotly.newPlot("p", [], {});</script>`;

test("a Plotly bundle shows its text/plain: the HTML is only a placeholder and scripts", () => {
  const out = render({
    "application/vnd.plotly.v1+json": { data: [] },
    "text/html": plotlyHTML,
    "text/plain": "Surface plot of f(x, y)",
  });
  assert.equal(out, `<pre class="nb-stream">Surface plot of f(x, y)</pre>`);
});

test("HTML with no script and nothing visible still shows as HTML", () => {
  // Without the "had a script" condition this would fall through to text/plain.
  const out = render({ "text/html": `<progress value="100" max="100"></progress>`, "text/plain": "progress" });
  assert.equal(out, `<div class="nb-html"><progress value="100" max="100"></progress></div>`);
});

test("script-only HTML with no other type shows as the HTML wrapper", () => {
  // Without the "has another type" condition this would render "".
  const out = render({ "text/html": plotlyHTML, "application/vnd.plotly.v1+json": { data: [] } });
  assert.equal(out, `<div class="nb-html"><div id="p"></div></div>`);
});

test("HTML with a script and visible content shows as HTML, not the next type", () => {
  // Without the "shows nothing" condition this would render the text/plain.
  const out = render({ "text/html": `<p>Result</p>${plotlyHTML}`, "text/plain": "Result" });
  assert.equal(out, `<div class="nb-html"><p>Result</p><div id="p"></div></div>`);
});

test("script-only HTML falls through to an image when the bundle has one", () => {
  const out = render({ "text/html": plotlyHTML, "image/png": "AAAA", "text/plain": "x" });
  assert.match(out, /^<img class="nb-image" alt="Image output" src="data:image\/png;base64,AAAA">$/);
});
