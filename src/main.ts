#!/usr/bin/env node
// cdp-kernel CLI.
//   cdp-kernel install [--runtime node|deno|bun|workerd] [--deno-compat] [--type-strip esbuild|sucrase] [--no-language-service] [--preload MODULE]... [--pin] [--name NAME] [--display NAME]
//   cdp-kernel kernel --runtime node|deno|bun|workerd [--deno-compat] [--type-strip esbuild|sucrase] [--no-language-service] [--preload MODULE]... --conn CONNECTION_FILE
//   cdp-kernel list
//   cdp-kernel uninstall [NAME...] [--name NAME] [--all]
//   cdp-kernel version
//
// --deno-compat (Node only) adds a `Deno` namespace for notebooks written for
// `deno jupyter`; see runtime/deno-compat.mjs. --type-strip picks what
// removes cells' types (src/transform.ts). --no-language-service turns off
// typed completion (src/language-service.ts), which costs about 150 MB
// while in use. --preload (Node and Deno, #569) names a module the target
// imports before the first cell, as the browser target's preload option
// does; install writes a file path as an absolute file URL. install writes
// a kernelspec that survives Node upgrades (#508): it runs a copy of an
// npm-installed package kept in the Jupyter data directory, and names the
// version manager's shim for node or deno (--pin keeps the exact binary);
// see src/stable-install.ts.

import process from "node:process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Kernel, parseConnectionInfo } from "./kernel.ts";
import type { RuntimeName } from "./target.ts";
import { isTypeStripperName, type TypeStripperName } from "./transform.ts";
import { hostRuntime, kernelArgv, moduleOrigin, VERSION } from "./package.ts";
import { jupyterDataDir, pinnedByManager, pruneStableCopies, stableExecPath, stableOrigin } from "./stable-install.ts";

function isRuntime(value: unknown): value is RuntimeName {
  return value === "node" || value === "deno" || value === "bun" || value === "workerd";
}

/**
 * What `--runtime celld` gets, on every command (#584). A cdp-celld
 * kernelspec that runs this code prints it to the server log.
 */
const CELLD_REMOVED =
  "the celld runtime was removed in 0.21.0 (celld is archived); use workerd: " +
  "cdp-kernel install --runtime workerd, and cdp-kernel uninstall cdp-celld to clear the old kernel";

/** Runtimes a kernelspec of ours may record: celld's can still be listed and uninstalled (#584). */
type SpecRuntime = RuntimeName | "celld";

function isSpecRuntime(value: unknown): value is SpecRuntime {
  return isRuntime(value) || value === "celld";
}

function kernelsDir(): string {
  return join(jupyterDataDir(), "kernels");
}

/** `path` with links resolved, or undefined when it doesn't resolve (a shim script resolves to itself). */
function realTarget(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

// Jupyter's kernel names; anything else could point outside the kernels
// directory.
const KERNEL_NAME = /^[A-Za-z0-9._-]+$/;

function isKernelName(name: string): boolean {
  return KERNEL_NAME.test(name) && name !== "." && name !== "..";
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * A --preload module as the kernelspec records it: a file path, or the name
 * of a file that exists here, becomes an absolute file URL, so it doesn't
 * depend on the notebook's directory; a URL or specifier (npm:, jsr:,
 * https:, a package name) is kept as given.
 */
function preloadSpecifier(module: string): string {
  if (/^\.{0,2}[\\/]/.test(module) || isAbsolute(module) || isFile(module)) return pathToFileURL(resolve(module)).href;
  return module;
}

function install(
  runtime: RuntimeName,
  denoCompat: boolean,
  typeStrip: TypeStripperName,
  languageService: boolean,
  preload: string[],
  name: string,
  display: string,
  pin: boolean,
): void {
  if (!isKernelName(name)) {
    console.error(`install: invalid kernelspec name ${JSON.stringify(name)}; use letters, digits, '.', '_' and '-'`);
    process.exit(2);
  }
  const dir = join(kernelsDir(), name);
  // The kernelspec must outlive this Node: run a copy of the package kept
  // with the Jupyter data, and name the version manager's shim (#508).
  const { origin, copy } = stableOrigin(moduleOrigin(import.meta.url), import.meta.url, jupyterDataDir(), VERSION);
  const exec = stableExecPath(process.execPath, { pin });
  mkdirSync(dir, { recursive: true });
  const spec = {
    argv: kernelArgv(hostRuntime(), exec, origin, [
      "kernel",
      "--runtime",
      runtime,
      ...(denoCompat ? ["--deno-compat"] : []),
      ...(typeStrip !== "esbuild" ? ["--type-strip", typeStrip] : []),
      ...(languageService ? [] : ["--no-language-service"]),
      ...preload.flatMap((module) => ["--preload", preloadSpecifier(module)]),
      "--conn",
      "{connection_file}",
    ]),
    display_name: display,
    language: "typescript",
    // Interrupts arrive as interrupt_request on the control channel rather
    // than as SIGINT to this process.
    interrupt_mode: "message",
    // JupyterLab enables its visual debugger from metadata.debugger (#18);
    // only the targets driven over CDP have one.
    metadata: { runtime, denoCompat, version: VERSION, debugger: runtime === "node" || runtime === "deno" },
  };
  writeFileSync(join(dir, "kernel.json"), JSON.stringify(spec, null, 2) + "\n");
  console.log(`installed kernelspec ${name} -> ${dir}`);
  const program = basename(process.execPath);
  if (exec !== process.execPath) {
    console.log(`runs ${program} via ${exec} (--pin to use ${process.execPath})`);
    // fnm's default alias can name another version than the one running
    // install (after `fnm use`, say). Shims (mise, volta) resolve to the
    // manager's own binary, so only fnm's link is compared.
    const target = pinnedByManager(process.execPath) === "fnm" ? realTarget(exec) : undefined;
    if (target !== undefined && target !== realTarget(process.execPath)) {
      console.warn(`note: ${exec} is ${target} now, not the ${program} running install; pass --pin to keep this one`);
    }
  }
  else if (pin) console.log(`runs ${program} at ${process.execPath} (pinned)`);
  else {
    const manager = pinnedByManager(process.execPath);
    if (manager) {
      console.log(
        manager === "fnm"
          ? `runs ${program} at ${process.execPath}: fnm has no default alias; run \`fnm default <version>\` and re-run install`
          : `runs ${program} at ${process.execPath}: ${manager} has no stable path for it, so re-run install after removing this version`,
      );
    }
  }
  if (copy) console.log(copy.copied ? `package copied to ${copy.dest}` : `package copy kept at ${copy.dest}`);
}

// Remove stable package copies that no remaining kernelspec runs. Only
// uninstall does: after an upgrade, running kernels (and the argv Jupyter
// keeps for restarting them) still use the previous version's copy.
function prune(): void {
  for (const dir of pruneStableCopies(jupyterDataDir(), installedSpecs().map((s) => s.argv))) {
    console.log(`removed unused package copy ${dir}`);
  }
}

interface InstalledSpec {
  name: string;
  dir: string;
  runtime: SpecRuntime;
  version?: string;
  argv: string[];
}

// A kernelspec this package wrote: install() always records the runtime in
// metadata and passes the connection file to the kernel subcommand. Other
// kernels' specs in the same directory are left alone.
function readOwnSpec(name: string): InstalledSpec | undefined {
  const dir = join(kernelsDir(), name);
  let spec: { argv?: unknown; metadata?: { runtime?: unknown; version?: unknown } };
  try {
    spec = JSON.parse(readFileSync(join(dir, "kernel.json"), "utf8"));
  } catch {
    return undefined;
  }
  const argv = Array.isArray(spec.argv) ? spec.argv : [];
  const runtime = spec.metadata?.runtime;
  if (!isSpecRuntime(runtime) || !argv.includes("kernel") || !argv.includes("{connection_file}")) return undefined;
  const version = typeof spec.metadata?.version === "string" ? spec.metadata.version : undefined;
  return { name, dir, runtime, version, argv: argv.filter((a) => typeof a === "string") };
}

function installedSpecs(): InstalledSpec[] {
  const root = kernelsDir();
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readOwnSpec(entry.name))
    .filter((spec) => spec !== undefined)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function list(): void {
  const specs = installedSpecs();
  if (specs.length === 0) {
    console.log(`no cdp-kernel kernelspecs in ${kernelsDir()}`);
    return;
  }
  const width = Math.max(...specs.map((s) => s.name.length));
  for (const s of specs) {
    console.log(`${s.name.padEnd(width)}  ${s.runtime.padEnd(7)}  ${(s.version ?? "-").padEnd(7)}  ${s.dir}`);
  }
}

function uninstall(names: string[], all: boolean): void {
  if (all) names = installedSpecs().map((s) => s.name);
  else if (names.length === 0) {
    console.error("uninstall: name the kernelspecs to remove, or pass --all. Installed:");
    list();
    process.exit(2);
  }
  let failed = false;
  for (const name of names) {
    const valid = isKernelName(name);
    const spec = valid ? readOwnSpec(name) : undefined;
    if (!spec) {
      const exists = valid && existsSync(join(kernelsDir(), name));
      console.error(
        exists
          ? `uninstall: ${name} wasn't installed by cdp-kernel; leaving it (use jupyter kernelspec remove)`
          : `uninstall: no kernelspec ${name} in ${kernelsDir()}`,
      );
      failed = true;
      continue;
    }
    rmSync(spec.dir, { recursive: true, force: true });
    console.log(`removed kernelspec ${name} (${spec.dir})`);
  }
  prune();
  if (all && names.length === 0) console.log(`no cdp-kernel kernelspecs in ${kernelsDir()}`);
  if (failed) process.exit(1);
}

const USAGE =
  "usage: cdp-kernel install [--runtime node|deno|bun|workerd] [--deno-compat] [--type-strip esbuild|sucrase] [--no-language-service] [--preload MODULE]... [--pin] | list | uninstall [NAME...] [--all] | kernel --runtime node|deno|bun|workerd --conn FILE | version";

/** The command line, or exit 2 with the usage when it doesn't parse (an unknown option, a missing value). */
function parseCommandLine() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        runtime: { type: "string", default: "node" },
        conn: { type: "string" },
        name: { type: "string" },
        display: { type: "string" },
        all: { type: "boolean", default: false },
        "deno-compat": { type: "boolean", default: false },
        "type-strip": { type: "string", default: "esbuild" },
        "no-language-service": { type: "boolean", default: false },
        preload: { type: "string", multiple: true, default: [] },
        pin: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    console.error(`cdp-kernel: ${err instanceof Error ? err.message.split(". ")[0] : String(err)}`);
    console.error(USAGE);
    process.exit(2);
  }
}

const { positionals, values } = parseCommandLine();
if (values.help || positionals[0] === "help") {
  console.log(USAGE);
  process.exit(0);
}

const runtime = values.runtime;
if (runtime === "celld") {
  console.error(`cdp-kernel: ${CELLD_REMOVED}`);
  process.exit(2);
}
if (!isRuntime(runtime)) {
  console.error(`unknown runtime ${runtime}; expected node, deno, bun or workerd`);
  process.exit(2);
}

const typeStrip = values["type-strip"];
if (!isTypeStripperName(typeStrip)) {
  console.error(`unknown type stripper ${typeStrip}; expected esbuild or sucrase`);
  process.exit(2);
}

const languageService = values["no-language-service"] !== true;

// Node and Deno load preload modules (#569); the browser target takes them
// from the page (startBrowserKernel's preload).
const preload = values.preload ?? [];
if (preload.length > 0 && runtime !== "node" && runtime !== "deno") {
  console.error(`--preload works on the node and deno runtimes, not ${runtime}`);
  process.exit(2);
}

// Deno targets have the real namespace; the shim is for Node.
const denoCompat = values["deno-compat"] === true && runtime === "node";

switch (positionals[0]) {
  case "install": {
    const suffix = denoCompat ? "-deno" : "";
    install(
      runtime,
      denoCompat,
      typeStrip,
      languageService,
      preload,
      values.name ?? `cdp-${runtime}${suffix}`,
      values.display ?? `TypeScript (cdp-kernel, ${runtime}${denoCompat ? ", Deno compat" : ""})`,
      values.pin === true,
    );
    break;
  }
  case "kernel": {
    if (!values.conn) {
      console.error("kernel: --conn CONNECTION_FILE is required");
      process.exit(2);
    }
    const kernel = new Kernel(parseConnectionInfo(readFileSync(values.conn, "utf8")), runtime, { denoCompat, typeStrip, languageService, preload });
    await kernel.run();
    break;
  }
  case "list":
    list();
    break;
  case "uninstall":
    uninstall([...positionals.slice(1), ...(values.name ? [values.name] : [])], values.all === true);
    break;
  case "version":
    console.log(VERSION);
    break;
  default:
    console.error(USAGE);
    process.exit(2);
}
