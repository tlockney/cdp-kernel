// scripts/report-latest.sh, the `report` job of latest.yml (#573, #575): runs
// the script against a fake `gh` that records its argv and answers
// `gh issue list` from a fixture, applying the --jq filter with jq.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const verbs = (calls: string[][]) => calls.map((c) => c.slice(0, 2).join(" "));

test("success with no open issue only looks for one", (t) => {
  const calls = report(t, "success", []);
  assert.deepEqual(verbs(calls), ["issue list"]);
});

test("success with the issue open closes it with a comment linking the run", (t) => {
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

test("failure with the issue open comments on it", (t) => {
  const calls = report(t, "failure", [{ number: 42, title: TITLE }]);
  assert.deepEqual(verbs(calls), ["issue list", "issue comment"]);
  assert.deepEqual(calls[1], ["issue", "comment", "42", "--body", `Failed again: ${RUN}`]);
});

test("failure with no open issue creates it", (t) => {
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
  test(`${result} takes no action on an open issue`, (t) => {
    const calls = report(t, result, [{ number: 42, title: TITLE }]);
    assert.deepEqual(verbs(calls), ["issue list"]);
  });
}

test("a title that only contains or resembles the title is not the issue", (t) => {
  const near: Issue[] = [
    { number: 1, title: `${TITLE} (again)` },
    { number: 2, title: `Re: ${TITLE}` },
    { number: 3, title: TITLE.toLowerCase() },
  ];
  assert.deepEqual(verbs(report(t, "success", near)), ["issue list"]);
  assert.deepEqual(verbs(report(t, "failure", near)), ["issue list", "issue create"]);
});

test("the search is for the title, and the filter takes the exact match among several", (t) => {
  const calls = report(t, "success", [
    { number: 1, title: `${TITLE} (again)` },
    { number: 7, title: TITLE },
  ]);
  assert.deepEqual(calls[0].slice(0, 5), ["issue", "list", "--state", "open", "--search"]);
  assert.equal(calls[0][5], `in:title "${TITLE}"`);
  assert.equal(calls[1][2], "7");
});
