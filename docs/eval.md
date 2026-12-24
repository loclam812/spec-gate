# The evaluation harness

`spec-gate eval` measures how many real, already-fixed bugs a way of writing tests catches: it
replays each bug's requirement against the tree as it was before the fix, lets a candidate write
tests there, and runs those tests on both sides of the fix. The skills and the rest of the CLI are
described in the [README](../README.md).

## Store

Samples and their runs live in the store (`$SPEC_GATE_HOME`, default `~/.spec-gate`), never inside
the repositories being measured:

```
projects/<slug>/eval/<id>/sample.yaml     the bug
projects/<slug>/eval/<id>/answers.yaml    clarifying answers, written before any run
projects/<slug>/eval/<id>/spec/*.md       the requirement as it read before the bug
projects/<slug>/eval/<id>/truth.yaml      where the bug sits in the spec; never shown to a candidate
projects/<slug>/eval/<id>/runs/<candidate>-<n>/   collected tests, logs, verdict.json
candidates/<name>/                        your own candidates
```

`<slug>` is the repository's normalised remote URL, e.g. `github.com-acme-shop`, or `local-<path>` when it has no `origin` remote.
`spec-gate eval where <id> --repo <path>` prints a sample's directory.

## Writing a sample

Pick a bug that was fixed in one commit whose parent still has the bug.

```yaml
id: shop-1234                       # must equal the directory name
pre_fix: "a1b2c3d…"                 # quote shas: YAML turns 1234567 into a number
post_fix: "e4f5a6b…"
setup: pnpm install --frozen-lockfile   # optional; runs in each exported tree
test_command: npx vitest run {file}     # {file} = one test file, {dir} = ./its directory
test_globs: ["**/*.test.ts"]
timeout_s: 600                          # optional
report: junit                           # optional: go-json | junit | trx — judge each test, not each file
report_file: report.xml                 # junit and trx: where test_command writes the report
support_globs: ["**/__tests__/fixtures/**"]  # optional: helpers copied into every run, never scored
feature: order totals on the checkout page   # optional: the pointer a spec writer gets
```

- `spec/` holds the requirement as it was **before** the bug: feature docs, the original ticket or
  PR text. Start each file with a line naming its source and date. Never paste the bug report or
  the fix.
- `answers.yaml` holds the answers a reviewer could have given **before** the bug was known.
  Write it before the first run and do not edit it afterwards.
- A spec can be written blind: give the sample a `feature:` pointer, `prepare` it before `spec/`
  exists, and `generate` with a candidate that has `needs_spec: false`. It sees the pointer and the
  pre-fix tree, never the fix. Give that candidate `applies_to: []` so `batch` leaves it out.
- `truth.yaml` (optional) labels the bug for the report's breakdown. Either the spec states the
  broken behaviour, quoted verbatim (quote the one sentence that states it: a quote spanning several
  sentences counts as planned only when each of them has a case), or the spec is silent or `unknown` about it:

  ```yaml
  bug_quote: "the toast hides after 5 seconds"   # a substring of spec/*.md, checked by validate
  reviewed: true                                  # a label counts only once its owner has read it
  ```

  ```yaml
  bug_gap:
    kind: knowledge          # knowledge: a person could answer it; reality: only a probe could
    about: Which title a group chat toast shows.
    keywords: [group chat]   # a question or assumed case containing one touches the gap
    answers_ref: "answers.yaml:36"   # optional
  reviewed: true
  ```
- Run `spec-gate eval validate <id> --repo <path>` until it prints `ok`.
- Run `spec-gate eval prepare <id> --repo <path>`, then `spec-gate eval canary <id> --repo <path>`,
  and keep the sample only if it prints `ok` (see Running).

## Candidates

`single-prompt` is built in. A candidate is a prompt template, plus optional settings:

```yaml
# ~/.spec-gate/candidates/<name>/candidate.yaml
prompt: prompt.md
model: opus
```

`prompt.md` uses `{{spec}}`, `{{answers}}`, `{{feature}}`, `{{test_globs}}` and `{{skill}}`.

To measure a repository's own test-writing skill, do **not** copy it from today's checkout: that
copy postdates every fix and may already encode the lesson of the bug it is measured on. The
exported pre-fix tree already carries the repository's skills as they were at `pre_fix`, and every
candidate run loads them. Write a candidate whose prompt names the skill, for example "Use the
<skill> skill on the requirement below. Stop once the tests are written; do not change non-test
code." A sample whose `pre_fix` predates the skill measures its absence.

`skill_dir` is for a skill from outside the repository; freeze it at a date before every sample.

`spec-to-tests` is built in too: instead of one prompt it runs spec-gate's own `spec-gate tests` flow
headlessly in the pre-fix tree, until the tests are written. The spec files are the request, QC
questions are answered from `answers.yaml` (a question it does not settle gets `unknown — assumed:
…`), Ready is approved, and each run keeps the flow's cases, decisions, report and event log (every line names the spec-gate
version that wrote it) under `spec-to-tests/`, the cost of every agent in `cost.json` (with the model alias, the model it
resolved to as `model_id`, and the Claude Code version; `unknown` when the session did not report them). The QC step is the
blind QC the skill runs (`spec-gate tests qc`): outside the tree, with read access to its run folder only. Before 0.9.15 the
driver ran the QC inside the pre-fix tree with the candidate's tools, so `spec-to-tests` results from then were measured with a
QC that could open the code; each of those runs lists the source files it read in `qc-reads.json`. A request the QC splits is driven part by part in the same tree, as a
user would run them; each part keeps its artifacts under `spec-to-tests/part-<n>/` and gets its own
deadline, and a part that ends stuck is named in `stuck.json` while the others still run. A
sample's `knowledge.md`, when present, is placed as the repository's
`.claude/testing.md` before the run. A candidate directory may hold `knowledge/<sample-id>.md`, which takes
its place for that sample, so two candidates can differ only in their knowledge file. `batch` runs it only when named with `--candidate spec-to-tests`.

`~/.spec-gate/candidates/LOG.tsv` keeps one row per concept tried, so a dropped idea is not
tried again: `id`, `date`, `source`, `hypothesis`, `target` (the miss group it aims at),
`derived_from` (the samples whose misses suggested it; `-` when not recorded), `pair` (the two
candidates compared), `result` (with where it comes from) and `status` (`kept`, `kept (shipped,
not proven)`, `dropped`, `pending` while its runs are ordered, `waiting` while it needs data). Read
it before proposing a candidate, and add the row, with its stop rule, when the pair is ordered.
Whatever the stop rule, `kept` needs at least 3 runs per sample on both sides, more paired wins
than losses, and at least one win on a sample outside `derived_from`, since a candidate built from
some samples' misses can win there by fitting them; a candidate shipped without that is
`kept (shipped, not proven)`.

## Running

```bash
spec-gate eval canary shop-1234 --repo ../shop   # can the harness catch on this sample at all?
spec-gate eval batch --runs 3                 # every sample in the store × every candidate
spec-gate eval batch --candidate plain --sample shop-1234
spec-gate eval report
spec-gate eval report --candidate plain --candidate spec-to-tests   # those two, compared per sample
```

The report gives each candidate's catch rate, its `broken` count (red on both sides: a wrong test,
the closest thing to a false positive here), and what a run costs: dollars and minutes per run,
summed over every `claude` result in the run's transcript.

Each candidate also gets a breakdown of its runs per bucket: `specified` (a reviewed `bug_quote`),
`spec_gap` (a reviewed `bug_gap`) and `unlabelled`. A run lands in one group: `caught`, `broken`,
`incomplete@<step>` (any other run of a `spec-to-tests` driver that never reached `done`; a split
run is read from its `part-N/` directories, and one with fewer parts than it planned is
`incomplete@split`), `empty` or `missed@done` (`missed`, `inverted` and `caught-below-layer`).
`spec_gap: QC touched the gap` leaves out runs that never got past QC. For driver candidates,
each `missed@done` run gets a layer:
`qc-no-case` (no case planned for the quoted sentence), `writer-missed` (a case was planned),
`qc-gap-unasked` / `qc-gap-unprobed` (no question or assumed case names the gap's keywords),
`gap-touched` (one does, and the bug was still missed) or `unattributed` (no reviewed label).
`Explained` is the share of driver misses with a group other than `unattributed`.

With two `--candidate` names it adds a paired comparison: on each sample both have a conclusive
run on, which one caught the bug in a larger share of its runs (a `broken` run counts as a miss),
the count of samples each wins and ties, and the samples it could not pair. A name with no verdicts
is refused. On a few samples two catch rates can differ by luck alone; a candidate that only
wins as often as it loses is not better.

Each run records the spec-gate version that wrote it: `collected.json` has `version` (the copy that
generated or collected the run) and `verdict.json` has `scored_by` (the copy that scored it), both
read from the code that was loaded, not from the repository's HEAD. The report prints them per
candidate (`Versions: generated by 0.7.10 ×3, unknown ×1 · scored by …`; runs from before 0.7.10
read `unknown`). A paired comparison whose two sides were scored by different versions says so:
scoring changed between versions, so rescore both from one checkout before reading the result.

`canary` proves the harness can catch on a sample before any candidate is scored there. It makes
two checks. First, the test files the fix itself added or changed are scored like a candidate's
(only those files: no other file of the fix is copied, so the fix is never planted in the pre-fix
tree), and the result must be `caught`. Second, each test stack of the profile discovered in the
pre-fix tree runs test files the repository already has, up to three, those the sample's
`test_globs` match first, until one loads: it reports a test, red or green, or, for a runner
without a per-test report (jest), exits green (a stack with no such file is `unchecked`). A stack
is required when it runs files the sample scores (its `test_globs` match them); a sample failing
the first check or a required stack is `harness-broken`: a broken install, a fix test that passes
before the fix. Another stack that fails (the JS packages of a Go repository, a Playwright
`webServer` outside the sample's `test_globs`) is only a warning: a `spec-to-tests` run that writes
tests for it may end stuck, which the report shows as `incomplete@stuck`.
The result, with the reasons, the warnings, the scorer's verdict per file and each stack's check, is kept in
`<sample>/canary/canary.json`, apart from `runs/`, so it is never read as a candidate's run. A
canary counts while the sample's `pre_fix`, `post_fix`, `test_command`, `setup`, `report`,
`report_file`, `timeout_s` and `test_globs` are unchanged; after editing any of them, or repairing
the environment, run `eval canary` again to replace it. When you have checked a `harness-broken`
result and found the canary wrong, not the harness (a Go fix that only edits an existing test can
score `inconclusive`), keep the sample with `eval canary <id> --accept "<why>"`: `batch` and
`report` then treat it as `ok`, the report lists it under `Kept by owner ruling`, and the ruling
lasts until the canary is run again.

`batch` prepares each sample once, runs its canary if it has none, skips every run of a
`harness-broken` sample (printing the reasons once), skips runs that already have a verdict (so it
can be rerun after an interruption without paying again), and stops after two `leaked` runs.
`report` leaves `harness-broken` samples out of every rate and comparison, names them under
`Left out as harness-broken`, and counts the samples whose canary has not run; those stay in. It finds each
repository through `repo.json`, written by any eval command that was given `--repo`. A candidate
can be limited to some repositories with `applies_to: [<slug>, …]` in its `candidate.yaml`.

`generate` clears the run directory, then runs `claude -p` inside the exported pre-fix tree with
user settings, MCP servers, session history and auto memory switched off. It keeps the full
transcript in `transcript.jsonl`. A new non-test file the candidate wrote is a helper when a test,
or another helper, names it in an import or a path string (through an alias such as `@/` too), or
when it sits beside a test with the same extension (a Go package file). Helpers go under `helpers/`
and are copied into both trees when scoring, except where the fix added a file at the same path.
Other new files (notes such as `ASSUMPTIONS.md`) and edits to existing files go under `ignored/` and
are never scored.

To drive a candidate by hand instead, open
`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 claude --setting-sources project --strict-mcp-config` in the
`pre:` directory `prepare` printed, then run `spec-gate eval collect` with the same `--candidate`
and `--run`. `collect` refuses a run that is already collected unless you pass `--fresh`.

Editing `pre_fix`, `post_fix` or `setup` invalidates the workspace: `generate` and `score` refuse
until `prepare` rebuilds it. Workspaces live in `~/.cache/spec-gate/work/` (`SPEC_GATE_WORK`
overrides it), not in the system temp directory, which macOS purges of files unused for three days.
A test that fails on a missing file under `node_modules` or a missing npm package is a broken
install: the check step refuses it rather than counting it as code not written yet.

## Verdicts

Each collected test file is run alone on both trees. With `report` set, every test the file adds
is judged on its own and the file takes its best test verdict — a test that is missing from one
side, because it did not compile there, counts as failing on that side. Go subtests are judged
like any other test, except one renamed between the trees under a parent that ran on both. A
directory runner builds every collected file in a directory together, so when no test is reported
on either side the file is scored again without its collected neighbours (`alone: true` in
`verdict.json`). Without `report`, the file is judged by the command's exit code. A run takes its
best file verdict.

Set `report` whenever the runner can produce it: `go test -json {dir}` with `report: go-json`;
`vitest run {file} --reporter=junit --outputFile=report.xml` or
`node --test --test-reporter=junit --test-reporter-destination=report.xml {file}` with
`report: junit` and `report_file: report.xml`;
`dotnet test --logger "trx;LogFileName=report.trx" --results-directory . --filter FullyQualifiedName~{stem}`
with `report: trx` and `report_file: report.trx` (`{stem}` is the file name without its extension). A
sample command runs at the tree root, so a solution with several test projects needs `cd <project> &&`
in front, or the projects overwrite each other's report.

| Verdict | Meaning | In the rate |
|---|---|---|
| `caught` | Failed before the fix, passed after it | caught |
| `caught-below-layer` | Caught, but only by tests of `e2e` cases run outside a browser (with `report`, by case id in the test name, from the `spec-to-tests` run's `cases.yaml`) | miss, counted apart |
| `missed` | Passed on both sides | miss |
| `inverted` | Passed before the fix, failed after it: the test pins the buggy behaviour | miss |
| `empty` | The candidate wrote no test file | miss |
| `broken` | Failed on both sides: a wrong test, or one that no longer compiles | bracketed |
| `inconclusive` | Timed out after the fix, a control run of the directory was red, or, with `report`, no test of the file ran on either side (a broken install, a file the runner's config leaves out) or every new test was skipped on a side (a skipped test checks nothing) | excluded |
| `leaked` | The candidate's tools touched the fixed tree, the store or the source checkout | excluded |

The report gives the catch rate as caught ÷ (caught + caught-below-layer + missed + inverted +
empty), and again with `broken` counted as a miss; the truth lies between the two. A sample
`test_command` that runs Playwright counts every case at its layer.

## Leak control

- Trees are exported with `git archive`: no history, so the fix cannot be read from the log.
- The fixed tree is unreadable while a candidate runs.
- Auto memory is off for every candidate run. Work directory names reveal neither the repository
  nor the sample, but the path is stable across runs, so memory must stay off.
- Every tool path in the transcript is checked; a run that touched the fixed tree, the store or
  the source checkout is `leaked` and left out of the rate. This detects a leak after the fact; it does not stop
  a candidate from opening the store or the source checkout.
- Ignored files a run writes, such as `CLAUDE.local.md`, are removed before the next run; ignored
  files that existed when the workspace was prepared (installed dependencies) stay. A new file
  inside an ignored directory that already existed then is not removed.
- The candidate gets no stdin.
- Answers are fixed in advance and fed to the candidate; nobody answers live.

## Known limits

- A sample's `test_command` and `setup` run as every test command does, so the limits on test
  commands in the README's Known limits (process groups, `NODE_TEST_CONTEXT`) apply to them too.
- Submodules and LFS objects are not exported; `setup` must fetch them.
- On Windows the evaluation harness refuses to run; use WSL.
- A hang before the fix counts as a failing test.
- Without `report`, verdicts are per test file: one wrong assertion in a file that also catches the
  bug makes the file `broken`.
- A test that only edits an existing test function, keeping its name, is not counted as the
  candidate's test under `report`.
