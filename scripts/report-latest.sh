#!/bin/sh
# The `report` job of latest.yml (#573, #575): a failed nightly run opens an
# issue, or comments on the one still open; a passing run closes it. Any other
# result (cancelled, skipped) does nothing. Kept out of the workflow so
# test/report-latest.test.ts can run it against a fake `gh`.
#
# Environment: TITLE (the issue title, matched exactly), RUN (the run's URL),
# RESULT (the `test` job's result), and what `gh` reads (GH_REPO, GH_TOKEN).
set -eu

open=$(gh issue list --state open --search "in:title \"$TITLE\"" --json number,title \
  --jq "map(select(.title == env.TITLE)) | .[0].number // empty")

case "$RESULT" in
  success)
    if [ -n "$open" ]; then
      gh issue close "$open" --comment "The [latest runtimes run]($RUN) passed, so this is closed. A later failure opens a new issue."
    fi
    ;;
  failure)
    if [ -n "$open" ]; then
      gh issue comment "$open" --body "Failed again: $RUN"
    else
      gh issue create --title "$TITLE" \
        --body "The [latest runtimes run]($RUN) failed. Its summary lists the runtime versions it tested."
    fi
    ;;
esac
