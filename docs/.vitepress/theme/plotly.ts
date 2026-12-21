// Draws the Plotly figures that notebook outputs carry
// (notebook.ts renders them as <div class="nb-plotly" data-figure="...">
// followed by their text summary). plotly.js loads from its CDN, only on
// pages that have a figure. Until it draws, and if it can't load, the
// summary stays visible.

// Copied from runtime/chart.mjs (PLOTLY_JS, PLOTLY_JS_INTEGRITY), which the
// theme build doesn't import. test/docs-render.test.ts checks they match.
export const PLOTLY_JS = "https://cdn.plot.ly/plotly-4.3.1.min.js";
export const PLOTLY_JS_INTEGRITY = "sha384-2dY9TdhIWbG8s33TJPPNN2Yo8Bn2ix8Ju4MmH3wjMYGsISIpKhitUz5QB1NO15i4";

interface PlotlyGlobal {
  newPlot(el: HTMLElement, data: unknown, layout: unknown, config: unknown): Promise<unknown>;
  purge(el: HTMLElement): void;
}

// Plots drawn so far. With responsive: true each one holds a resize handler,
// so a plot whose page has gone (a route change) is purged to release it.
const drawn = new Set<HTMLElement>();

let loading: Promise<PlotlyGlobal> | undefined;

/** plotly.js, loaded once per page. A failed load isn't kept, so the next draw retries. */
function loadPlotly(): Promise<PlotlyGlobal> {
  const loaded = (globalThis as { Plotly?: PlotlyGlobal }).Plotly;
  if (loaded) return Promise.resolve(loaded);
  loading ??= new Promise<PlotlyGlobal>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = PLOTLY_JS;
    script.integrity = PLOTLY_JS_INTEGRITY;
    script.crossOrigin = "anonymous";
    script.addEventListener("load", () => resolve((globalThis as unknown as { Plotly: PlotlyGlobal }).Plotly));
    script.addEventListener("error", () => {
      script.remove();
      reject(new Error("couldn't load plotly.js"));
    });
    document.head.appendChild(script);
  }).catch((e) => {
    loading = undefined;
    throw e;
  });
  return loading;
}

function purgeGone() {
  const Plotly = (globalThis as { Plotly?: PlotlyGlobal }).Plotly;
  for (const el of drawn) {
    if (el.isConnected) continue;
    drawn.delete(el);
    try {
      Plotly?.purge(el);
    } catch {}
  }
}

export async function drawPlotly(root: ParentNode = document) {
  purgeGone();
  const figures = [...root.querySelectorAll<HTMLElement>(".nb-plotly:not([data-drawn])")];
  if (!figures.length) return;
  let Plotly: PlotlyGlobal;
  try {
    Plotly = await loadPlotly();
  } catch {
    return; // the summary stays
  }
  for (const el of figures) {
    // The page may have changed while plotly.js loaded.
    if (!el.isConnected || el.dataset.drawn !== undefined) continue;
    el.dataset.drawn = "";
    // Plotly sizes a plot from its element, padding and border included, and a
    // plot in a padded element grows it without limit. So the panel (el) keeps
    // the padding and Plotly gets a bare inner div, whose width is the panel's
    // content width. The panel is marked drawn and the div attached before
    // newPlot measures it (custom.css); a failed draw undoes both.
    const plot = document.createElement("div");
    plot.className = "nb-plotly-plot";
    try {
      const { data, layout } = JSON.parse(el.dataset.figure!);
      el.classList.add("nb-plotly-drawn"); // hides the summary (custom.css)
      el.appendChild(plot);
      drawn.add(plot);
      // On a touch screen the modebar can't hide on hover, so it stays up and
      // covers the title. Phones lose its zoom and pan (touch gestures do
      // those) and its download and reset buttons.
      const touch = globalThis.matchMedia?.("(hover: none)").matches ?? false;
      await Plotly.newPlot(plot, data, layout ?? {}, {
        responsive: true,
        displaylogo: false,
        displayModeBar: touch ? false : "hover",
      });
    } catch (e) {
      console.warn("Couldn't draw a Plotly figure:", e);
      try {
        Plotly.purge(plot);
      } catch {}
      drawn.delete(plot);
      plot.remove();
      el.classList.remove("nb-plotly-drawn");
    }
  }
}
