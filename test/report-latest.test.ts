// scripts/report-latest.sh, the `report` job of latest.yml (#573, #575): runs
// the script against a fake `gh` that records its argv and answers
// `gh issue list` from a fixture, applying the --jq filter with jq.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "..", "scripts", "report-latest.sh");
const TITLE = "Nightly run against the latest runtime releases failed";
const RUN = "https://github.com/tlockney/cdp-kernel/actions/runs/123";

const FAKE_GH = `#!/bin/sh
# Records one JSON array of argv per call; \`issue list\` prints the fixture
# through its --jq filter.
printf '%s\\n' "$(jq -cn '$ARGS.positional' --args -- "$@")" >> "$GH_LOG"
if [ "$1 $2" = "issue list" ]; then
  filter=
  while [ $# -gt 0 ]; do
    [ "$1" = --jq ] && filter=$2
    shift
  done
  jq -r "$filter" "$GH_FIXTURE"
fi
`;

type Issue = { number: number; title: string };

function report(t: TestContext, result: string, issues: Issue[]): string[][] {
  const dir = mkdtempSync(join(tmpdir(), "report-latest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gh = join(dir, "gh");
  writeFileSync(gh, FAKE_GH);
  chmodSync(gh, 0o755);
  const log = join(dir, "log");
  const fixture = join(dir, "issues.json");
  writeFileSync(log, "");
  writeFileSync(fixture, JSON.stringify(issues));
  const r = spawnSync("sh", [script], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      GH_LOG: log,
      GH_FIXTURE: fixture,
      TITLE,
      RUN,
      RESULT: result,
    },
  });
  assert.equal(r.status, 0, r.stderr);
  return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

// The fake gh filters with jq, which not every dev container has.
const jqTest = (name: string, fn: (t: TestContext) => void) =>
  test(name, { skip: spawnSync("jq", ["--version"]).error ? "needs jq" : false }, fn);

const verbs = (calls: string[][]) => calls.map((c) => c.slice(0, 2).join(" "));

jqTest("success with no open issue only looks for one", (t) => {
  const calls = report(t, "success", []);
  assert.deepEqual(verbs(calls), ["issue list"]);
});

jqTest("success with the issue open closes it with a comment linking the run", (t) => {
  const calls = report(t, "success", [{ number: 42, title: TITLE }]);
  assert.deepEqual(verbs(calls), ["issue list", "issue close"]);
  assert.deepEqual(calls[1], [
    "issue",
    "close",
    "42",
    "--comment",
    `The [latest runtimes run](${RUN}) passed, so this is closed. A later failure opens a new issue.`,
  ]);
});

jqTest("failure with the issue open comments on it", (t) => {
  const calls = report(t, "failure", [{ number: 42, title: TITLE }]);
  assert.deepEqual(verbs(calls), ["issue list", "issue comment"]);
  assert.deepEqual(calls[1], ["issue", "comment", "42", "--body", `Failed again: ${RUN}`]);
});

jqTest("failure with no open issue creates it", (t) => {
  const calls = report(t, "failure", []);
  assert.deepEqual(verbs(calls), ["issue list", "issue create"]);
  assert.deepEqual(calls[1], [
    "issue",
    "create",
    "--title",
    TITLE,
    "--body",
    `The [latest runtimes run](${RUN}) failed. Its summary lists the runtime versions it tested.`,
  ]);
});

for (const result of ["cancelled", "skipped"]) {
  jqTest(`${result} takes no action on an open issue`, (t) => {
    const calls = report(t, result, [{ number: 42, title: TITLE }]);
    assert.deepEqual(verbs(calls), ["issue list"]);
  });
}

jqTest("a title that only contains or resembles the title is not the issue", (t) => {
  const near: Issue[] = [
    { number: 1, title: `${TITLE} (again)` },
    { number: 2, title: `Re: ${TITLE}` },
    { number: 3, title: TITLE.toLowerCase() },
  ];
  assert.deepEqual(verbs(report(t, "success", near)), ["issue list"]);
  assert.deepEqual(verbs(report(t, "failure", near)), ["issue list", "issue create"]);
});

jqTest("the search is for the title, and the filter takes the exact match among several", (t) => {
  const calls = report(t, "success", [
    { number: 1, title: `${TITLE} (again)` },
    { number: 7, title: TITLE },
  ]);
  assert.deepEqual(calls[0].slice(0, 5), ["issue", "list", "--state", "open", "--search"]);
  assert.equal(calls[0][5], `in:title "${TITLE}"`);
  assert.equal(calls[1][2], "7");
});

// The wiring needs no jq: it reads latest.yml and the script's mode as text.
const workflow = readFileSync(join(import.meta.dirname, "..", ".github", "workflows", "latest.yml"), "utf8");
const reportJob = workflow.slice(workflow.search(/^ {2}report:/m));

test("the report job checks out, then runs the script, with the env the script reads", () => {
  assert.match(reportJob, /^ {2}report:/);
  const checkout = reportJob.search(/uses: actions\/checkout@/);
  const run = reportJob.search(/run: scripts\/report-latest\.sh/);
  assert.ok(checkout >= 0, "no checkout step in the report job");
  assert.ok(run > checkout, "the script must run after checkout");
  assert.match(reportJob, new RegExp(`^ {6}TITLE: "${TITLE}"$`, "m"));
  assert.match(reportJob, /^ {6}RUN: \S+/m);
  assert.match(reportJob, /^ {6}RESULT: \$\{\{ needs\.test\.result \}\}$/m);
  assert.match(reportJob, /^ {6}GH_REPO: \S+/m);
  assert.match(reportJob, /^ {6}GH_TOKEN: \S+/m);
});

test("the report job runs only on the schedule", () => {
  assert.match(reportJob, /^ {4}if: .*github\.event_name == 'schedule'/m);
});

test("scripts/report-latest.sh is executable", () => {
  assert.ok(statSync(script).mode & 0o111, "missing executable bit");
});
