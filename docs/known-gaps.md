# Known gaps

- Widgets are [anywidget](https://github.com/manzt/anywidget)-style (`jupyter.widget`). The classic ipywidgets
  controls are Python classes, so they're not available as such.
  [`jupyter.controls`](widgets.md#ready-made-controls) covers the common
  ones: `slider` (like `IntSlider`, `FloatSlider` and `FloatLogSlider`),
  `dropdown` (`Dropdown`), `checkbox` (`Checkbox`), `color`
  (`ColorPicker`), `text` (`Text`), and `interact` (`interact`). Not
  covered: layout boxes (`HBox`, `VBox`), the `Output` widget, `Button`,
  date and file pickers, `jslink`, `interactive_output`, and `Layout` and
  `Style` objects. Write those as a [`jupyter.widget`](widgets.md).
  `interact` also differs from ipywidgets':
  - it takes controls you made, not abbreviations that build widgets
    (`interact(f, x=10)`, `x=(0, 10)`, `x=['a', 'b']`);
  - there is no `interact_manual` and no `continuous_update=False`: every
    change reruns the function (changes that arrive while it runs are
    coalesced into one more run);
  - there is no `fixed`: leave a value out of the controls and close over it.

  > [!NOTE]
  > **Unreleased.** `jupyter.controls` is available only from a build of
  > `main` (HEAD), not in the latest release.
- Typed completion and inspection
  ([Inspection and completion](notebooks.md#inspection-completion-and-history))
  have limits:
  - the first request after the kernel starts (or after 10 idle minutes)
    is answered from runtime values only, while the language service
    loads;
  - TypeScript isn't part of the package: the first use downloads it once
    (offline, completion is untyped until it can), see
    [TypeScript for typed completion](install.md#typescript-for-typed-completion);
  - the language service knows only what cells declare: a property added
    at runtime or a global set by a library is still completed, from the
    runtime, but has no type;
  - a cell that ran is taken as declared even if it threw part way, and a
    name it declared keeps its type after `delete`;
  - imports in the cell being edited have no types until it runs, and an
    `npm:` package without its own declarations has none (`@types/...`
    packages aren't fetched for it);
  - on Deno, `node:` imports are untyped, and on the `--deno-compat` Node
    kernel, `Deno` is untyped;
  - a kernel run from JSR doesn't type `jupyter`.

  Where the runtime answers alone on Bun, workerd and celld, a getter on
  the path is reported but not called, and completion works only on a
  plain dotted path (`a.b.c`). History is kept for the current kernel
  session only.
- The step debugger (breakpoints, stepping, paused call frames, and
  read-only `evaluate`) is for Node and Deno targets only. Bun, workerd,
  celld and browser targets support read-only variable inspection
  (`inspectVariables`, paged/filtered/sorted `variables`, and
  `richInspectVariables`) without breakpoints or stepping
  ([Without a debugger](debugger.md#without-a-debugger)). Breakpoints are
  per line, conditional breakpoints and logpoints aren't supported,
  variables can't be set from the debugger, and "copy to globals" isn't
  offered.
- Under [Ganymede](https://ganymede-server.com/docs/install), the
  Python-free Jupyter server, notebooks behave as under `jupyter lab`,
  with Ganymede's own
  [known gaps](https://github.com/tlockney/ganymede/blob/main/docs/known-gaps.md).
  The ones a cdp-kernel user meets:
  - No export to HTML or PDF.
  - Ganymede ships a Windows binary, but cdp-kernel doesn't support
    Windows yet ([#32](https://github.com/tlockney/cdp-kernel/issues/32)),
    so this setup is Linux and macOS only.

  JupyterLab's visual debugger works over Ganymede: breakpoints, the call
  stack and variables were checked on a Node kernel with Ganymede 0.2.0
  and JupyterLab 4.6.4. A Deno kernel's debugger hasn't been tried under
  Ganymede.
- `npm:` on Node, Bun, workerd and celld:
  - each `name@range` (or exact version, when locked) installs in its own
    cache directory with its own dependencies and peer dependencies, so two
    `npm:` imports don't share peer instances at runtime;
  - a project's own `package.json` doesn't decide an `npm:` import's version
    (bare imports do use its `node_modules`).
- Cells run without a type check, as in Deno's REPL: a type error doesn't
  stop a cell. Type errors show in a frontend that asks the kernel for
  them ([Type errors for frontends](notebooks.md#type-errors-for-frontends)),
  or in an editor that type-checks the cells ([Editor types](editor-types.md)).
- Results are formatted by each runtime's own inspector: `util.inspect` on
  Node, Bun, workerd and celld, and `Deno.inspect` on Deno. On a fixture of
  30 typical values, 23 format identically on Node and Deno. The rest
  differ in two ways, and on Node 22 in a third:
  - strings are quoted `'…'` on Node and `"…"` on Deno, wherever they
    appear;
  - a displayed `Error`'s stack also lists Node's own module-loader frames;
  - on Node 22, symbol keys are bracketed: `{ [Symbol(k)]: 1 }` where
    Node 24+ and Deno show `{ Symbol(k): 1 }`.

  That's deliberate: each runtime's users see the format they expect, and
  Node's inspector has no quote-style option, short of porting Deno's
  formatter. `test/formatting.test.ts` runs both runtimes on the fixture
  and fails if a new kind of difference appears
  ([#17](https://github.com/tlockney/cdp-kernel/issues/17)).
- WebGPU texture and buffer display is dropped.
- The `--deno-compat` namespace on Node (`cdp-node-deno`) is partial: it
  covers `Deno.jupyter`, `Deno.env`, and Deno's basic file and process
  functions. Other members (`Deno.serve`, `Deno.Command`, `Deno.open`, …)
  are `undefined` rather than throwing a clear error
  ([#172](https://github.com/tlockney/cdp-kernel/issues/172)), and
  `Deno.version.deno` is `"0.0.0-cdp-kernel"`.
  [Notebooks written for Deno](jupyter-api.md#notebooks-written-for-deno)
  lists what's there.
- On Bun:
  - Interrupting a busy cell restarts Bun and loses state. An awaiting cell
    keeps it.
  - Top-level declarations are properties of `globalThis`. A `const` can be
    reassigned, and declaring a global's name (`const fetch = ...`) replaces
    that global rather than shadowing it.
  - Only a trailing expression statement shows a result: `x` does, but
    `if (c) { x }` doesn't.
  - Bun 1.4 can't import a module whose path contains `?`.
  - No `--deno-compat` namespace.
- On workerd:
  - All cells share one request, so it never ends. Unlike production
    Workers, there is no per-request CPU or duration limit, and
    `ctx.waitUntil` isn't available in a cell.
  - No `prompt()` or `confirm()` answers: `prompt()` returns `null` and
    `confirm()` returns `false`, as without a stdin channel. `jupyter.image(path)` can't read files; pass the bytes.
  - Each imported module is bundled with its dependencies. Two imports that
    share a dependency each get their own copy.
  - Interrupting a busy cell restarts workerd and loses state.
  - Top-level declarations and results behave as on Bun: declarations are
    `globalThis` properties, and only a trailing expression shows a result.
  - In a Workers project, `main` is bundled with esbuild directly, not with
    wrangler's build. Custom `build` commands, `alias` and module `rules`
    aren't applied.
- On celld, as on workerd, except:
  - Only the binding and compatibility keys of a project's config (and
    Durable Object `migrations`) are copied. `assets`, `triggers` and `containers` aren't, and neither is
    `.dev.vars`. Relative paths inside the copied keys resolve from
    `.celld/cdp-kernel`, not from the project.
  - Interrupting a busy cell restarts celld and loses state.
