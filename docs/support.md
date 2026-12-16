# Support policy

cdp-kernel is early software, at version 0.x. This page says what it runs
on, which parts can change before 1.0 and how you'll hear about it, and
what has to be true before it's called 1.0.

## Runtimes

The kernel has two halves (see [Choosing a runtime](runtimes.md)): the
**host**, which talks to Jupyter, and the **target**, which runs your
cells. A version is supported when CI runs the whole test suite on it, on
Linux, for every pull request. On macOS every pull request runs it on
the newest Node line (26 today), and Deno; the older Node lines are
tested on Linux only.

| | Supported | Tested today |
| --- | --- | --- |
| Host: Node | Node release lines in active or maintenance LTS, and the current release (22 from 22.18) | 22, 24, 26 |
| Host: Deno | The latest Deno 2 minor release | latest 2.x |
| Target: Node | The `node` that runs the host | 22, 24, 26 |
| Target: Deno | The latest Deno 2 minor release | latest 2.x |
| Target: Bun | The latest Bun minor release | 1.4 |
| Target: workerd | The version CI pins | 2026-10-15 |
| Target: celld (deprecated, to be removed: [#584](https://github.com/tlockney/cdp-kernel/issues/584)) | The version CI pins | 0.6.2 |
| Target: browser | Chromium, WebKit and Firefox, as the Playwright version CI pins ships them | Playwright 1.64.1 |

How support follows the runtimes' own releases:

- **A new Node major, or a new Deno or Bun minor.** It's added to CI once
  the suite passes on it, normally within two weeks of its release. Until
  then it may work, but a bug found only there isn't treated as urgent.
- **An old Node line** stops being supported when Node ends its support
  (end of life). Its CI job is removed in the next cdp-kernel release, and
  that release raises `engines` in `package.json`.
- **Deno and Bun** have one supported minor at a time: the newest. When a
  new one is added, the previous one is dropped from CI.
- **The browser target** ([The browser](integration-browser.md)) is
  tested in the three engines Playwright ships, headless, on Linux. Safari
  itself and WebKit in an app's WKWebView, where the Ganymede apps run
  it, aren't tested in CI. A bug found there is still a cdp-kernel bug.
- **workerd and celld** are pinned in CI (celld is deprecated and will be
  removed, [#584](https://github.com/tlockney/cdp-kernel/issues/584)), because each new release can
  change the behaviour the kernel relies on. The pin moves forward when
  someone tests a newer release; the version in the table is the one
  [Install › Target runtimes](install.md#target-runtimes) names.

Several things the kernel depends on were found by probing each runtime
rather than read in its documentation (interrupting over a second
inspector session, Node's module hooks, Deno's `Deno` global). A runtime
release can change them without notice, so a new release isn't assumed to
work until CI has run on it.

**Operating systems:** Linux and macOS. Windows isn't supported yet
([#32](https://github.com/tlockney/cdp-kernel/issues/32)).

## Frontends

A frontend is the program you open notebooks in. The kernel speaks the
standard Jupyter protocol, so any frontend should work; these are the ones
it's checked against:

- **Tested in CI:** JupyterLab 4 (widgets and the debugger, in a real
  browser), and `jupyter_client`/`nbclient`, which the conformance suite
  runs through.
- **Supported, not yet tested in CI:** VS Code with the Jupyter extension,
  Jupyter Notebook 7 (built from the same components as JupyterLab), and
  tools built on `nbclient`, such as `papermill` and `jupyter nbconvert
  --execute`.

A bug in a frontend from either list is a cdp-kernel bug until shown
otherwise. For other frontends, reports are welcome, but fixes depend on
someone being able to reproduce them.

## What may change before 1.0

Releases are numbered `0.MINOR.PATCH`. Before 1.0:

- a **minor** release (0.5 → 0.6) may change any of the things below;
- a **patch** release (0.5.0 → 0.5.1) only fixes bugs and adds things.

Every change you might have to act on is listed at the top of its
release's [changelog](changelog.md) entry under "Changes in behavior",
with what to do about it.

From least to most likely to change:

1. **The `jupyter` namespace** in notebooks (`jupyter.display`,
   `jupyter.md`, `jupyter.html`, `jupyter.widget`, …). It follows the API
   of `deno jupyter`, and notebooks written for one should keep working on
   the other, so changes here are rare and follow Deno's.
2. **Kernelspec names** (`cdp-node`, `cdp-deno`, …). Notebooks record the
   kernel name, so renaming one would break saved notebooks; it would only
   happen with the old name kept working for at least one minor release.
3. **The command line**: `cdp-kernel install`, `list`, `uninstall`,
   `version` and their flags. A flag may be renamed or removed. What a
   kernelspec runs (`cdp-kernel kernel …`) can change too, in which case
   the release notes ask you to re-run `install`. What a kernelspec
   passes to the kernel is part of this: its runtime, options, and the
   modules it preloads on Node and Deno (`--preload`, see
   [Install options](install.md#install-options)), which run once per
   runtime start, before the first cell, with `jupyter` in scope.
4. **The library API**: what `@tlockney/cdp-kernel` exports for embedding
   the kernel in another program (`Kernel`, `parseConnectionInfo`, the
   type-stripper and transform options), and what
   `@tlockney/cdp-kernel/browser` exports for a page (`startBrowserKernel`
   and its `preload`, `host`, `capabilities`, `modules`, `typescript`,
   `cdn` and `params` options, plus `CHART_MODULES` and `SQL_MODULES`).
   This is the least settled part.

Anything else, such as files under `runtime/`, cache locations, the
kernel's log messages, and how a value is formatted as output, is internal
and can change in any release.

## What 1.0 needs

1.0 means the surfaces above are stable: after it, breaking changes come
only in a new major version. Before that:

- [x] No known bug that makes the kernel stop responding or lose a
      session's state ([#237](https://github.com/tlockney/cdp-kernel/issues/237)).
- [x] CI runs on a schedule against the newest Node, Deno, Bun and workerd
      releases, so a runtime release that breaks the kernel is found before
      users find it ([#259](https://github.com/tlockney/cdp-kernel/issues/259)).
- [x] A soak test covers long sessions: thousands of cells, large outputs,
      repeated interrupts, memory growth
      ([#260](https://github.com/tlockney/cdp-kernel/issues/260)).
- [ ] Several weeks of real notebook use on each target runtime and in each
      supported frontend, with no open bug that loses work.
- [ ] Every frontend in the supported list is tested in CI, or moved out
      of it.
- [ ] The command line, kernelspec names and library exports have been
      reviewed once more, and each is documented.
- [x] A release has gone through the `Publish` workflow end to end.
- [x] Contributor and security policies are published
      ([#262](https://github.com/tlockney/cdp-kernel/issues/262)).

Windows support isn't required for 1.0; it can come in a later minor
release.

## Getting help

[Troubleshooting](troubleshooting.md) covers the common problems, and
[Known gaps](known-gaps.md) lists what isn't supported yet. Report bugs and
ask for features in
[GitHub issues](https://github.com/tlockney/cdp-kernel/issues).

## Crash reports

Off unless the program that starts the kernel turns them on by setting
`CDP_KERNEL_CRASH_REPORTS=1` in the kernel's environment. Ganymede does
this when its user has opted in to crash reporting
([privacy](https://ganymede-server.com/docs/privacy)); a kernelspec's
`env` can set it too. While it's off, nothing is installed and nothing
is sent.

When on, a fault in the kernel's own code (an exception that escapes a
message handler, or one that would end the process) is sent to
cdp-kernel's Sentry project. A report has the error's type and message,
its stack with frames in cdp-kernel's own files by their path in the
package and other frames by function name only, the cdp-kernel version,
the host and target runtimes, and the OS and architecture. Home
directories in the message become `~` and URLs keep only their path.
Errors your cells throw are not faults and are never sent, and neither
is cell source, output, variables, other file paths, environment
variables or the host name. At most ten reports are sent per kernel.
`CDP_KERNEL_SENTRY_DSN` sends them to another Sentry project instead.
