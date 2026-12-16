"""Real-frontend widget check: an anywidget counter in JupyterLab (#9).

Starts JupyterLab with the anywidget extension against a cdp-kernel
kernelspec, opens a notebook in headless Chromium, and checks that the
widget renders and that state round-trips both ways: clicks in the view
reach the kernel, and kernel-side set() updates the view. JupyterLab is
driven through its own command registry (expose_app_in_browser), the widget
through its rendered button.

    npm run test:lab              # every target (the debugger on node and deno)
    npm run test:lab -- deno      # one target

It also checks that jupyter.tex and jupyter.tex.inline output is typeset by
MathJax in JupyterLab (#586).

Needs uv; the first run downloads Playwright's Chromium.
"""

import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

import nbformat
from nbformat.v4 import new_code_cell, new_notebook
from playwright.sync_api import sync_playwright

REPO = Path(__file__).resolve().parent.parent
BASE_PORT = 8899
TOKEN = "cdpk-check"

ESM = """export default {
  render({ model, el }) {
    const btn = document.createElement("button");
    btn.className = "cdpk-counter";
    const update = () => { btn.textContent = `count is ${model.get("count")}`; };
    btn.addEventListener("click", () => {
      model.set("count", model.get("count") + 1);
      model.save_changes();
    });
    model.on("change:count", update);
    update();
    el.appendChild(btn);
  },
};"""

# Opening a notebook from a /lab/tree/<file> URL stalls in this headless
# setup whatever the kernel (an IPython control behaves the same), so the
# notebook is opened through JupyterLab's own command once the app has
# restored, and the returned widget is used throughout.
OPEN_NOTEBOOK = """async (path) => {
  const app = window.jupyterapp;
  await app.restored;
  const nb = await app.commands.execute("docmanager:open", { path });
  window.__nb = nb;
  await nb.context.ready;
  await nb.sessionContext.ready;
  app.shell.activateById(nb.id);
}"""

KERNEL_IDLE = """() => {
  const kernel = window.__nb?.sessionContext?.session?.kernel;
  return Boolean(kernel && kernel.status === "idle");
}"""

RUN_CELL = """async (index) => {
  const nb = window.__nb;
  window.jupyterapp.shell.activateById(nb.id);
  nb.content.activeCellIndex = index;
  await window.jupyterapp.commands.execute("notebook:run-cell");
}"""

CELL_OUTPUT = """(index) => window.__nb.content.widgets[index].outputArea.node.innerText.trim()"""

# Puts the cursor at the end of a cell's source in edit mode, ready for a
# Shift-Tab (#10).
CURSOR_AT_END = """(index) => {
  const nb = window.__nb;
  window.jupyterapp.shell.activateById(nb.id);
  nb.content.activeCellIndex = index;
  nb.content.mode = "edit";
  const editor = nb.content.activeCell.editor;
  editor.focus();
  editor.setCursorPosition(editor.getPositionAt(editor.model.sharedModel.getSource().length));
}"""

TOOLTIP_TEXT = """() => document.querySelector(".jp-Tooltip")?.innerText ?? \"\""""

# JupyterLab's visual debugger (#18), through its own commands and UI.
# The notebook toolbar's bug button toggles the debugger (JupyterLab 4.6 has
# no command for it). Returns its element once it's there and enabled.
# JupyterLab 4.6 renders it as a <jp-button> web component, not a <button>.
DEBUGGER_BUTTON = """() => {
  const button = window.__nb.toolbar.node.querySelector(".jp-DebuggerBugButton");
  const enabled = button && !button.classList.contains("disabled") && !button.hasAttribute("disabled");
  return enabled ? button : null;
}"""

DEBUGGER_BUTTON_STATE = """() => {
  const b = window.__nb.toolbar.node.querySelector(".jp-DebuggerBugButton");
  return b ? JSON.stringify({ tag: b.tagName, cls: b.className, pressed: b.getAttribute("aria-pressed") }) : "none";
}"""

# The breakpoint gutter element for a 1-based line of a cell (CodeMirror puts
# a hidden spacer first).
GUTTER_LINE = """([index, line]) => {
  const nb = window.__nb;
  nb.content.activeCellIndex = index;
  const cell = nb.content.widgets[index];
  cell.node.scrollIntoView();
  const marks = [...cell.node.querySelectorAll(".cm-breakpoint-gutter .cm-gutterElement")]
    .filter((el) => el.style.visibility !== "hidden");
  return marks[line - 1] ?? null;
}"""

# Starts the active cell without waiting: it will stop at the breakpoint.
START_CELL = """(index) => {
  const nb = window.__nb;
  nb.content.activeCellIndex = index;
  void window.jupyterapp.commands.execute("notebook:run-cell");
}"""

VARIABLES_TEXT = """() => document.querySelector(".jp-DebuggerVariables")?.innerText ?? \"\""""

# jupyter.controls (#588): a slider whose moves rerun an interact output.
INTERACT = """const rate = jupyter.controls.slider({ label: "Rate", min: 0, max: 10, value: 1 });
await jupyter.controls.interact(({ rate }) => `rate is ${rate}`, { rate });"""

# Moves the slider in a cell as a user's drag would: set the input's value
# and fire its input event.
MOVE_SLIDER = """([index, value]) => {
  const input = window.__nb.content.widgets[index].node.querySelector(".cdpk-slider input[type=range]");
  input.value = String(value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}"""

# All five controls in one cell, and a later cell that reads them from the
# kernel: what the views sent shows in the kernel's own get("value").
ALL_CONTROLS = """const all = {
  slider: jupyter.controls.slider({ label: "S", min: 0, max: 10, value: 1 }),
  dropdown: jupyter.controls.dropdown({ label: "D", options: ["a", "b", "c"] }),
  checkbox: jupyter.controls.checkbox({ label: "C", value: false }),
  color: jupyter.controls.color({ label: "K", value: "#000000" }),
  text: jupyter.controls.text({ label: "T", value: "" }),
};
for (const control of Object.values(all)) await jupyter.display(control);"""

READ_ALL_CONTROLS = """console.log(JSON.stringify(Object.fromEntries(Object.entries(all).map(([name, c]) => [name, c.get("value")]))))"""

# One real interaction per control, as a person's would reach the view: the
# slider's and the color's input event, the dropdown's and the checkbox's
# change event after choosing/clicking, and the text field typed into with
# Enter pressed (through Playwright, in `check`).
INTERACT_CONTROLS = """([index, which]) => {
  const root = window.__nb.content.widgets[index].node;
  const fire = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }));
  if (which === "slider") {
    const input = root.querySelector(".cdpk-slider input[type=range]");
    input.value = "4";
    fire(input, "input");
  } else if (which === "dropdown") {
    const select = root.querySelector(".cdpk-dropdown select");
    select.selectedIndex = 2;
    fire(select, "change");
  } else if (which === "checkbox") {
    root.querySelector(".cdpk-checkbox input[type=checkbox]").click();
  } else if (which === "color") {
    const input = root.querySelector(".cdpk-color input[type=color]");
    input.value = "#ff8800";
    fire(input, "input");
    fire(input, "change");
  }
}"""

# What each control's view rendered, by control.
RENDERED = """(index) => {
  const root = window.__nb.content.widgets[index].node;
  const has = (selector) => Boolean(root.querySelector(selector));
  return JSON.stringify({
    slider: has(".cdpk-slider input[type=range]"),
    dropdown: has(".cdpk-dropdown select") && root.querySelectorAll(".cdpk-dropdown option").length === 3,
    checkbox: has(".cdpk-checkbox input[type=checkbox]"),
    color: has(".cdpk-color input[type=color]"),
    text: has(".cdpk-text input[type=text]"),
  });
}"""

# MathJax's typeset output in a cell's output area (#586): JupyterLab renders
# text/latex into .jp-RenderedLatex, and MathJax replaces the TeX with an
# <mjx-container>. Returns the container's text and whether it is display
# math, or null while the cell has none. The raw TeX source is not in it: the
# container holds the typeset glyphs.
MATH_OUTPUT = """(index) => {
  const out = window.__nb.content.widgets[index].outputArea.node;
  const box = out.querySelector(".jp-RenderedLatex mjx-container");
  return box ? JSON.stringify({ display: box.getAttribute("display") === "true", text: box.innerText, raw: out.innerText }) : null;
}"""

BUTTON_TEXT = """() => document.querySelector("button.cdpk-counter")?.textContent ?? null"""


STATE = """() => {
  const app = window.jupyterapp;
  const w = window.__nb ?? app?.shell.currentWidget;
  const ctx = w?.sessionContext;
  return JSON.stringify({
    app: Boolean(app), widget: w?.constructor?.name ?? null, title: w?.title?.label ?? null,
    kernelName: ctx?.kernelDisplayName ?? null, kernelStatus: ctx?.session?.kernel?.status ?? null,
    dialogs: document.querySelectorAll(".jp-Dialog").length,
    dialogText: document.querySelector(".jp-Dialog")?.innerText?.slice(0, 300) ?? null,
  });
}"""


def wait_until(page, js, arg=None, timeout=60, what="condition"):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = page.evaluate(js, arg) if arg is not None else page.evaluate(js)
        if value:
            return value
        time.sleep(0.2)
    print("STATE:", page.evaluate(STATE))
    raise TimeoutError(f"timed out waiting for {what}")


def run_cell(page, index):
    page.evaluate(RUN_CELL, index)
    time.sleep(0.3)
    wait_until(page, KERNEL_IDLE, what=f"kernel idle after cell {index}")
    time.sleep(0.3)


def button_is(page, text, timeout=20):
    return wait_until(page, f"() => document.querySelector('button.cdpk-counter')?.textContent === {json.dumps(text)}",
                      timeout=timeout, what=f"button to read {text!r}")


def stop(server):
    """Stops the server; one that ignores SIGTERM (Jupyter can take a while
    to shut its kernels down) is killed, so teardown never fails a check."""
    server.terminate()
    try:
        server.wait(timeout=20)
    except subprocess.TimeoutExpired:
        server.kill()
        server.wait()


def check(runtime, port):
    work = Path(tempfile.mkdtemp(prefix="cdpk-lab-"))
    data_dir = work / "data"
    # The debugger trace lands in lab.log, for the failure report below.
    env = {**os.environ, "JUPYTER_DATA_DIR": str(data_dir), "CDPK_DEBUG_TRACE": "1"}
    subprocess.run(["node", str(REPO / "src/main.ts"), "install", "--runtime", runtime], check=True, env=env,
                   stdout=subprocess.DEVNULL)
    kernel_name = f"cdp-{runtime}"

    sources = {
        "counter": "const counter = jupyter.widget({\n  esm: " + json.dumps(ESM) + ",\n  state: { count: 0 },\n});\ncounter",
        "get_count": 'counter.get("count")',
        "set_count": 'counter.set("count", 10)',
        "add": "function add(a, b) { return a + b }",
        "add_partial": "add(",
        "typed": "const first: number = 20;\nconst second = first + 1;\nsecond * 2",
        "interact": INTERACT,
        "all_controls": ALL_CONTROLS,
        "read_controls": READ_ALL_CONTROLS,
        "tex": "jupyter.tex`\\frac{1}{${2}} + x^2`",
        "tex_inline": 'jupyter.tex.inline("y^2")',
    }
    cells = [new_code_cell(source) for source in sources.values()]
    # Cells are looked up by name, never by position, so cells added anywhere
    # in the list can't move the ones used below.
    cell = {name: list(sources).index(name) for name in sources}
    nb = new_notebook(cells=cells)
    nb.metadata["kernelspec"] = {"name": kernel_name, "display_name": kernel_name, "language": "typescript"}
    nbformat.write(nb, work / "counter.ipynb")

    lab = subprocess.Popen(
        ["jupyter", "lab", "--no-browser", f"--port={port}", f"--IdentityProvider.token={TOKEN}",
         f"--ServerApp.root_dir={work}", "--LabApp.expose_app_in_browser=True"],
        env=env, stdout=subprocess.DEVNULL, stderr=open(work / "lab.log", "w"),
    )
    try:
        for _ in range(120):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/api/status?token={TOKEN}", timeout=1)
                break
            except Exception:
                time.sleep(0.5)
        with sync_playwright() as pw:
            browser = pw.chromium.launch()
            page = browser.new_page(viewport={"width": 1280, "height": 900})
            console = []
            page.on("console", lambda m: console.append(f"{m.type}: {m.text}"))
            page.on("pageerror", lambda e: console.append(f"pageerror: {e}"))
            page.goto(f"http://127.0.0.1:{port}/lab?token={TOKEN}")
            wait_until(page, "() => Boolean(window.jupyterapp)", what="JupyterLab app")
            page.evaluate(OPEN_NOTEBOOK, "counter.ipynb")
            try:
                wait_until(page, KERNEL_IDLE, timeout=30, what="notebook with an idle kernel")
            except TimeoutError:
                for line in console:
                    if any(k in line.lower() for k in ("error", "warn", "widget", "comm", "kernel")):
                        print("CONSOLE", line[:300])
                raise

            run_cell(page, cell["counter"])
            print("rendered:", button_is(page, "count is 0") and page.evaluate(BUTTON_TEXT))

            # Real clicks on the rendered view: the frontend model changes and
            # syncs to the kernel.
            for _ in range(3):
                page.evaluate("() => document.querySelector('button.cdpk-counter').click()")
            button_is(page, "count is 3")
            print("after 3 clicks:", page.evaluate(BUTTON_TEXT))

            # ipywidgets' frontend sends further changes only once the kernel
            # reports idle for the previous update, so give it a moment, then
            # ask the kernel (a few times, to tell a race from a lost update).
            got = None
            for attempt in range(5):
                time.sleep(1.0)
                run_cell(page, cell["get_count"])
                got = page.evaluate(CELL_OUTPUT, cell["get_count"]).split(":")[-1].strip()
                print(f"kernel counter.get('count') attempt {attempt + 1} ->", got)
                if got == "3":
                    break
            assert got == "3", got

            # The kernel changes the model; the view follows.
            run_cell(page, cell["set_count"])
            button_is(page, "count is 10")
            print("after kernel set(10):", page.evaluate(BUTTON_TEXT))

            # A ready-made slider renders, and moving it reruns the interact
            # output in place.
            run_cell(page, cell["interact"])
            ic = cell["interact"]
            wait_until(page, f"() => Boolean(window.__nb.content.widgets[{ic}].node.querySelector('.cdpk-slider input[type=range]'))",
                       what="the slider to render")
            wait_until(page, f"() => window.__nb.content.widgets[{ic}].outputArea.node.innerText.includes('rate is 1')",
                       what="the interact output")
            assert "Rate" in page.evaluate(CELL_OUTPUT, ic), page.evaluate(CELL_OUTPUT, ic)
            page.evaluate(MOVE_SLIDER, [ic, 7])
            wait_until(page, f"() => window.__nb.content.widgets[{ic}].outputArea.node.innerText.includes('rate is 7')",
                       what="the interact output to follow the slider")
            assert "rate is 1" not in page.evaluate(CELL_OUTPUT, ic), page.evaluate(CELL_OUTPUT, ic)
            print("interact:", page.evaluate(CELL_OUTPUT, ic).replace("\n", " | "))

            # All five controls render, and one real interaction each reaches
            # the kernel: its own get("value") is what the later cell reads.
            ac = cell["all_controls"]
            run_cell(page, ac)
            rendered = json.loads(wait_until(
                page, f"() => {{ const r = ({RENDERED})({ac}); return Object.values(JSON.parse(r)).every(Boolean) ? r : '' }}",
                what="all five controls to render"))
            print("rendered controls:", " ".join(rendered))

            def kernel_values():
                run_cell(page, cell["read_controls"])
                return json.loads(page.evaluate(CELL_OUTPUT, cell["read_controls"]))

            def kernel_has(name, expected):
                # The frontend sends further changes only once the kernel is
                # idle, so ask a few times before calling a value lost.
                got = None
                for _ in range(10):
                    time.sleep(0.5)
                    got = kernel_values()
                    if got[name] == expected:
                        return
                raise AssertionError(f"kernel's {name} is {got[name]!r}, expected {expected!r}")

            page.evaluate(INTERACT_CONTROLS, [ac, "slider"])
            kernel_has("slider", 4)
            page.evaluate(INTERACT_CONTROLS, [ac, "dropdown"])
            kernel_has("dropdown", "c")
            page.evaluate(INTERACT_CONTROLS, [ac, "checkbox"])
            kernel_has("checkbox", True)
            page.evaluate(INTERACT_CONTROLS, [ac, "color"])
            kernel_has("color", "#ff8800")
            # Typing and Enter, through the keyboard.
            field = page.locator(".jp-Notebook .jp-Cell").nth(ac).locator(".cdpk-text input[type=text]")
            field.click()
            field.fill("hello")
            field.press("Enter")
            kernel_has("text", "hello")
            print("kernel values:", kernel_values())

            # Shift-Tab after "add(" shows the inspect_reply as a tooltip. It
            # reads "Signature: add(a, b)" from the runtime, or "function
            # add(a: any, b: any): any" once the language service answers
            # within its budget (#263), which depends on how warm it is.
            run_cell(page, cell["add"])
            page.evaluate(CURSOR_AT_END, cell["add_partial"])
            page.keyboard.press("Shift+Tab")
            tooltip = wait_until(page, f"() => {{ const t = ({TOOLTIP_TEXT})(); return /Signature: add\\(a, b\\)|function add\\(a: any, b: any\\)/.test(t) ? t : '' }}",
                                 timeout=20, what="the Shift-Tab tooltip")
            print("tooltip:", tooltip.splitlines()[:2])

            # jupyter.tex and jupyter.tex.inline (#586) are typeset by
            # MathJax: the output holds an <mjx-container>, and the TeX
            # source text is gone from the rendered output.
            for index, display in ((cell["tex"], True), (cell["tex_inline"], False)):
                run_cell(page, index)
                math = json.loads(wait_until(page, MATH_OUTPUT, index, timeout=30, what=f"MathJax output for cell {index}"))
                assert math["display"] is display, math
                assert math["text"].strip() and "\\frac" not in math["raw"] and "^" not in math["raw"], math
                print(f"math cell {index}:", "display" if display else "inline", "mjx-container")

            debugged = ""
            if runtime in ("node", "deno"):
                # The visual debugger: toggle it on, click the gutter on line 2,
                # run the cell, see its variables while stopped, continue.
                try:
                    # Enabled once JupyterLab's debugInfo/modules exchange has
                    # finished (each needs the kernel's idle status).
                    wait_until(page, DEBUGGER_BUTTON, timeout=20, what="an enabled debugger button")
                    page.evaluate_handle(DEBUGGER_BUTTON).as_element().click()
                    wait_until(page, "() => (" + DEBUGGER_BUTTON_STATE + ")().includes('\"pressed\":\"true\"')",
                               timeout=20, what="the debugger to start")
                    # The breakpoint gutter appears once the debugger is on.
                    wait_until(page, f"(a) => Boolean(({GUTTER_LINE})(a))", [cell["typed"], 2], timeout=20, what="the breakpoint gutter")
                    page.evaluate_handle(GUTTER_LINE, [cell["typed"], 2]).as_element().click()
                    time.sleep(1.5)  # JupyterLab sends breakpoints after a pause
                    page.evaluate(START_CELL, cell["typed"])
                    variables = wait_until(page, f"() => {{ const t = ({VARIABLES_TEXT})(); return t.includes('first') ? t : '' }}",
                                           timeout=30, what="the debugger's variables while stopped")
                except TimeoutError:
                    print("BUTTON:", page.evaluate(DEBUGGER_BUTTON_STATE))
                    print("VARIABLES PANEL:", page.evaluate(VARIABLES_TEXT)[:300])
                    log = (work / "lab.log").read_text().splitlines()
                    trace = [l[:300] for l in log if "[cdp-kernel debugger]" in l and "modules" not in l]
                    print("DEBUGGER TRACE:\n" + "\n".join(trace[-30:]))
                    raise
                print("debugger variables:", " ".join(variables.split())[:120])
                page.evaluate("() => window.jupyterapp.commands.execute('debugger:continue')")
                wait_until(page, KERNEL_IDLE, timeout=30, what="kernel idle after continue")
                wait_until(page, f"() => window.__nb.content.widgets[{cell['typed']}].outputArea.node.innerText.includes('42')",
                           timeout=20, what="the cell's result after continue")
                debugged = "; the visual debugger stops at a breakpoint"
            browser.close()
        print(f"ok    {runtime}: widget renders and syncs both ways; a slider reruns interact; all five controls render and reach the kernel; Shift-Tab tooltip shows; jupyter.tex is typeset by MathJax{debugged}")
    finally:
        stop(lab)


def main():
    runtimes = sys.argv[1:] or ["node", "deno", "bun", "workerd", "celld"]
    # Fetch Playwright's Chromium on first use; quick when already present.
    subprocess.run([sys.executable, "-m", "playwright", "install", "chromium"], check=True, stdout=subprocess.DEVNULL)
    failures = 0
    # A port per check, so a server outliving its check can't be reused.
    for offset, runtime in enumerate(runtimes):
        try:
            check(runtime, BASE_PORT + offset)
        except Exception as err:
            failures += 1
            print(f"FAIL  {runtime}: {err}")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
