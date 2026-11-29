import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import ts from "typescript";
import { anchors, generate, pages, root, stale } from "../scripts/reference.ts";

// The reference pages are generated from the doc comments on the notebook
// globals' types (ganymede#596): they must be current, cover every member,
// and every example must type-check against those types.

const result = generate();

test("reference pages match the doc comments", () => {
  assert.deepEqual(stale(result), [], "run node scripts/reference.ts --write");
});

test("every member has a summary, its parameters and an example", () => {
  assert.deepEqual(result.problems, []);
  assert.ok(result.examples.length > 20, `only ${result.examples.length} examples`);
});

test("every example type-checks against the notebook globals", () => {
  // Each example is its own module (top-level await is allowed), next to
  // the globals entry so `jupyter`, `prompt` and `confirm` are declared.
  const dir = join(root, "docs", ".reference-examples");
  const files = new Map(result.examples.map((e, i) => [join(dir, `example-${i}.ts`), `export {};\n${e.code}\n`]));
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    erasableSyntaxOnly: true,
    skipLibCheck: true,
    types: ["node"],
    // Statements like `counter;` show a value in a notebook.
    allowUnreachableCode: true,
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (f) => files.has(f) || fileExists.call(host, f);
  host.readFile = (f) => files.get(f) ?? readFile.call(host, f);
  host.getSourceFile = (f, lang, ...rest) => {
    const text = files.get(f);
    return text === undefined ? getSourceFile.call(host, f, lang, ...rest) : ts.createSourceFile(f, text, lang);
  };
  const program = ts.createProgram([join(root, "src", "globals.ts"), ...files.keys()], options, host);
  const errors = ts.getPreEmitDiagnostics(program).map((d) => {
    const file = d.file?.fileName ?? "";
    const i = [...files.keys()].indexOf(file);
    const where = i >= 0 ? result.examples[i].where : file;
    return `${where}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`;
  });
  assert.deepEqual(errors, []);
});

test("@see anchors: fenced headings don't count, repeats and {#id} do", () => {
  const page = [
    "# Guide",
    "## Setup",
    "## Setup",
    "## Custom {#mine}",
    '<a id="raw"></a>',
    "````md",
    "```",
    "# four-backtick",
    "```",
    "````",
    "- a list item:",
    "  ```ts",
    "  # indented",
    "  ```",
    "~~~",
    "# tilde",
    "~~~",
  ].join("\n");
  const { title, ids } = anchors(page);
  assert.equal(title, "Guide");
  assert.deepEqual([...ids].sort(), ["guide", "mine", "raw", "setup", "setup-1"]);
});

test("the widgets page keeps the anchors other pages link to", () => {
  // Grouping the page (#485) moved headings down a level; the ids stay, so
  // links like cell-api/widgets#widget-model keep working.
  const { ids } = anchors(result.files.get("docs/widgets-reference.md") ?? "");
  for (const id of [
    "widget-model",
    "widget-get-key",
    "widget-set-key-value",
    "widget-on-event-listener",
    "widget-off-event-listener",
    "widget-send-content-buffers",
    "widget-close",
    "widget-fullstate",
    "jupyter-comm",
    "jupyter-comm-open-targetname-data-options",
    "jupyter-comm-registertarget-targetname-handler",
    "jupyter-comm-unregistertarget-targetname",
    "comm",
    "comm-send-data-options",
    "comm-close-data-options",
    "comm-onmsg-handler",
    "comm-onclose-handler",
    "types",
    "widgetoptions",
    "commmessage",
    "commsendoptions",
  ]) {
    assert.ok(ids.has(id), `#${id} is gone`);
  }
});

/** Local image targets referenced in Markdown prose (skipping fenced and inline code). */
function relativeImages(markdown: string): string[] {
  const prose = markdown
    .replace(/^ *(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ *\1[`~]*[ \t]*$/gm, "")
    .replace(/(`+)([^\n]*?)\1/g, "");
  const targets: string[] = [];
  for (const [, raw] of prose.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)) {
    targets.push(raw);
  }
  for (const [, dq, sq] of prose.matchAll(/<img\b[^>]*[\s/]src=(?:"([^"]+)"|'([^']+)')/gi)) {
    targets.push(dq ?? sq);
  }
  return targets
    .filter((t) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(t))
    .map((t) => t.replace(/[?#].*$/, ""));
}

/** All files under `dir`, returned as POSIX paths prefixed with `prefix`. */
function listFiles(dir: string, prefix: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // npm pack always strips macOS Finder metadata files.
    if (entry.name === ".DS_Store") continue;
    const full = join(dir, entry.name);
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listFiles(full, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

/** Whether a repo-relative POSIX path is covered by an entry in package.json's `files`. */
function coveredByFiles(relPath: string, files: string[]): boolean {
  return files.some((entry) => {
    const clean = entry.replace(/^\.\//, "");
    if (clean === relPath) return true;
    const dir = clean.endsWith("/") ? clean : `${clean}/`;
    return relPath.startsWith(dir);
  });
}

test("relativeImages finds markdown and HTML images while skipping code and external URLs", () => {
  const sample = [
    "![one](images/widgets/a.png)",
    '![two](images/widgets/b.png "title")',
    "![single](images/widgets/e.png 'single title' )",
    "![padded](images/widgets/f.png  )",
    '<img alt="three" src="images/widgets/c.png?v=1">',
    "<img src='images/widgets/d.png#hash'>",
    '<img data-src="images/ignored-data-src.png">',
    '<img data-src="images/ignored-data-src2.png" src="images/widgets/g.png">',
    "![remote](https://cdp-kernel.org/images/widgets/remote.png)",
    "Inline `![ignored](images/inline.png)` and `<img src=\"images/inline2.png\">`.",
    "```md",
    "![fenced](images/fenced.png)",
    '<img src="images/fenced2.png">',
    "```",
  ].join("\n");
  assert.deepEqual(relativeImages(sample), [
    "images/widgets/a.png",
    "images/widgets/b.png",
    "images/widgets/e.png",
    "images/widgets/f.png",
    "images/widgets/c.png",
    "images/widgets/d.png",
    "images/widgets/g.png",
  ]);
});

test("package.json ships and exports the reference pages and widget images (ganymede-ui#423)", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    name: string;
    files: string[];
    exports: Record<string, unknown>;
  };
  const referencePages = pages.map((p) => p.file);
  for (const file of referencePages) {
    assert.ok(pkg.files.includes(file), `package.json files should include ${file}`);
    assert.equal(pkg.exports[`./${file}`], `./${file}`, `package.json exports should expose ./${file}`);
  }
  assert.ok(pkg.files.includes("docs/images/widgets/"), "package.json files should include docs/images/widgets/");
  assert.equal(
    pkg.exports["./docs/images/widgets/*"],
    "./docs/images/widgets/*",
    "package.json exports should expose ./docs/images/widgets/*",
  );

  // Package self-resolution verifies Node/Vite subpath exports match the files on disk.
  const req = createRequire(join(root, "package.json"));
  for (const file of referencePages) {
    assert.equal(req.resolve(`${pkg.name}/${file}`), join(root, ...file.split("/")));
  }
  const widgetImages = listFiles(join(root, "docs", "images", "widgets"), "docs/images/widgets");
  for (const img of widgetImages) {
    assert.equal(req.resolve(`${pkg.name}/${img}`), join(root, ...img.split("/")));
  }
  assert.throws(() => req.resolve(`${pkg.name}/docs/install.md`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });

  // Every relative image referenced by the reference pages must exist, be covered by `files`,
  // and be resolvable via `exports`.
  for (const [pageFile, content] of result.files) {
    for (const img of relativeImages(content)) {
      const rel = posix.normalize(posix.join(posix.dirname(pageFile), img));
      assert.ok(!rel.startsWith("..") && !img.startsWith("/"), `${pageFile}: image ${img} escapes docs/`);
      assert.ok(existsSync(join(root, ...rel.split("/"))), `${pageFile}: referenced image ${rel} does not exist`);
      assert.ok(coveredByFiles(rel, pkg.files), `${pageFile}: referenced image ${rel} is not covered by package.json files`);
      assert.equal(req.resolve(`${pkg.name}/${rel}`), join(root, ...rel.split("/")));
    }
  }
});

test("npm pack includes only the reference pages and widget images from docs/ (ganymede-ui#423)", (t) => {
  // Stage package.json, ignore files and docs/ in a temp directory so `npm pack --dry-run`
  // tests the real package manifest against every file under docs/ without racing with
  // test/globals.test.ts rebuilding root/dist/ in parallel.
  const work = mkdtempSync(join(tmpdir(), "cdpk-ref-pack-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  cpSync(join(root, "package.json"), join(work, "package.json"));
  for (const ignoreFile of [".gitignore", ".npmignore"]) {
    if (existsSync(join(root, ignoreFile))) {
      cpSync(join(root, ignoreFile), join(work, ignoreFile));
    }
  }
  const vitepressArtifacts = new Set([
    join(root, "docs", ".vitepress", "dist"),
    join(root, "docs", ".vitepress", "cache"),
  ]);
  cpSync(join(root, "docs"), join(work, "docs"), {
    recursive: true,
    filter: (src) => !vitepressArtifacts.has(src),
  });

  // Sanity check that unrelated docs exist in the staged tree before packing.
  const unrelatedDocs = [
    "docs/install.md",
    "docs/widgets.md",
    "docs/jupyter-api.md",
    "docs/public/notebooks/jupyter-reference.ipynb",
  ];
  for (const file of unrelatedDocs) {
    assert.ok(existsSync(join(work, ...file.split("/"))), `expected staged ${file}`);
  }

  // npm is npm.cmd on Windows, which only a shell resolves (#32).
  const shell = process.platform === "win32";
  const pack = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: work,
    encoding: "utf8",
    shell,
  });
  assert.equal(pack.status, 0, String(pack.stderr ?? pack.error));

  // npm <=11 outputs an array; npm 12+ outputs an object keyed by package name.
  type PackEntry = { files: { path: string }[] };
  const parsed = JSON.parse(pack.stdout) as PackEntry[] | Record<string, PackEntry>;
  const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  assert.ok(entry?.files, `unexpected npm pack --json output: ${pack.stdout}`);

  const packed = new Set(entry.files.map((f) => f.path));
  const widgetImages = listFiles(join(root, "docs", "images", "widgets"), "docs/images/widgets");
  const expectedDocs = [...pages.map((p) => p.file), ...widgetImages].sort();
  const packedDocs = [...packed].filter((p) => p.startsWith("docs/")).sort();

  assert.deepEqual(packedDocs, expectedDocs);
  for (const file of unrelatedDocs) {
    assert.ok(!packed.has(file), `unrelated doc ${file} should not be packed`);
  }
  for (const [pageFile, content] of result.files) {
    for (const img of relativeImages(content)) {
      const rel = posix.normalize(posix.join(posix.dirname(pageFile), img));
      assert.ok(packed.has(rel), `${pageFile}: referenced image ${rel} was not packed`);
    }
  }
});

test("scripts/ci-changes.sh treats docs/images/widgets/ as code changes (ganymede-ui#423)", {
  skip: process.platform === "win32" ? "POSIX sh script" : false,
}, (t) => {
  const work = mkdtempSync(join(tmpdir(), "cdpk-ci-changes-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, {
      cwd: work,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const check = (baseSha: string) => {
    const r = spawnSync("sh", [join(root, "scripts", "ci-changes.sh")], {
      cwd: work,
      encoding: "utf8",
      env: { ...process.env, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", BASE_SHA: baseSha },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q");
  mkdirSync(join(work, "docs", "images", "widgets"), { recursive: true });
  writeFileSync(join(work, "README.md"), "# test\n");
  git("add", ".");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");

  writeFileSync(join(work, "docs", "install.md"), "docs only\n");
  git("add", ".");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "docs only");
  assert.equal(check(base), "code=false");
  const afterDocs = git("rev-parse", "HEAD");

  writeFileSync(join(work, "docs", "images", "widgets", "demo.png"), "png");
  git("add", ".");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "widget image");
  assert.equal(check(afterDocs), "code=true");
});
