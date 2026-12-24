# spec-gate

Claude Code skills that guard changes with tests (reproduce a bug or specify a feature first, check
the result afterwards), backed by a deterministic CLI, plus an evaluation harness that measures how many real, already-fixed bugs a
test generator would have caught.

## Install

```bash
claude plugin marketplace add loclam812/spec-gate      # or a local clone's path
claude plugin install spec-gate@spec-gate
```

Requires Node 26+ and git; on macOS and Linux also tar and perl.

On Windows, install [Git for Windows](https://git-scm.com/downloads/win): spec-gate runs test
commands and `claude` through its Git Bash, so a test command is written the same way on every
system. Bash is found through `CLAUDE_CODE_GIT_BASH_PATH`, then next to `git`. A Claude Code
session that has only the PowerShell tool (no Git for Windows) cannot run the skills. Inside WSL,
spec-gate is on Linux and needs nothing extra. The evaluation harness (`spec-gate eval`) runs on
macOS and Linux only.

The CLI's one dependency (`yaml`) is committed under
`node_modules/`, so an installed plugin runs without `npm install`. To work on the plugin itself:
`npm test`; `npm link` puts `spec-gate` on PATH (or run `node cli/spec-gate.js`). The evaluation
harness's `generate` also needs the Claude Code CLI.

## The skills

| Skill | When | Does |
|---|---|---|
| `/spec-gate:fix-bug <evidence>` | a bug to fix | reproduce it as a failing test first (with the repository's own bug-reproduction skill when the knowledge file names one), adopt the test, fix, then verify-changes; when a failing test is impractical, it names the closest executable check, asks before fixing without a guard, and compares the test suites before and after the fix |
| `/spec-gate:adopt-tests` | after another skill wrote a failing test (a bug reproduction, or tests written before a feature), before the fix | each test must fail now for the right reason, and code that is not written yet (a missing module or export) is one; the files are guarded and the suites snapshotted, so verify-changes can check the fix |
| `/spec-gate:verify-changes` | after implementing | the test files are unchanged, the new tests pass, the whole suite is compared with its state before the change, and a report traces every sentence of the request to a result |
| `/spec-gate:spec-to-tests <request>` | before implementing, only when you ask for it | a blind QC derives cases from the request, asks only about risky gaps, you approve once at Ready, then tests are written and proven red for the right reason |
| `/spec-gate:learn-project` | first use in a repository, or when migrating an old test-writing skill | drafts the repository's testing knowledge file for you to review |

`spec-to-tests` and `learn-project` spawn agents and cost money: `spec-to-tests` runs only when you
ask for it, and `learn-project` asks first. `fix-bug`, `adopt-tests` and `verify-changes` spawn no
agent; `verify-changes` asks before it runs, because it reruns the suites.

### The flow

```
fix-bug:         failing test that reproduces the bug → adopt-tests → fix → verify-changes
adopt-tests:     tests exist → each red for the right reason → files guarded → suites snapshotted
verify-changes:  guarded files unchanged → existing tests edited listed → new tests green → suites compared → verify.md
spec-to-tests:   discover → qc ⇄ ask → ready → write-tests → check → done   (on request)
```

Test files run with Go, vitest, jest or `node --test`, with Playwright when `playwright.config.*`
names a `testDir`, and with `dotnet test` when a tracked `*.csproj` references xUnit, NUnit or MSTest
(test files are `*Tests.cs` / `*Test.cs`, run from the nearest `*.csproj` as the class named like the
file). A test file its runner finds no tests in, because the runner's config leaves it
out (the runner says it found no tests), is refused, as is one no stack runs. A runner that could
not start at all, such as Playwright whose `webServer` did not come up, is reported with that cause
as a file that did not load, never as a file to move. `verify-changes` reruns the whole suite of each runner
the new tests use; a test that passed in the snapshot and fails now is a regression, and tests
already red at the start do not count. A failing test that did not pass in the snapshot, such as
one another run added since, is listed under Notes as not compared, unless tests that passed in the
snapshot no longer run: a file that stopped loading reports one new failure in place of its tests, so
then the new failure is a suspect like any other. Snapshot tests that did not run are listed under
Notes as not run. A Go package that fails in a way its tests do not report (it does not compile, its
setup fails, or its test binary exits: a panic at init, `log.Fatal` inside a test, `TestMain` after
the tests passed) stands in the suite as one failing entry, `<package> [package failed]`, which is
a regression unless the snapshot already had it failing. A run snapshotted before 0.9.14 did not
record such packages, so one that was already broken then fails verify; adopt the tests again. A
suite with no passing test in its snapshot is noted: its tests could not be compared. A run snapshotted before 0.7.7
kept only the failing tests, so there every new failure is still a suspect. jest has no per-test report here, so its suite is noted,
not compared. A suite that has a snapshot and now times out or reports no test fails verify, since
nothing could be compared. A test name reported more than once (the same name in two files, packages
or browser projects) is failing when any of them failed. Gaps name each case without a green test. A new failure counts as a regression only if it fails
again on a rerun; one that passes is listed as flaky. One that fails both suite runs but passes when
its file runs alone is listed as suite only (the suite's load or order broke it, not the change). Each
regression names its failure kind (assertion, timeout, …) and the first line of its error; the
verify line in `events.jsonl` keeps them too, so the next verify, which rewrites `verify.md`, does not
lose why an earlier one failed. A guarded test the user agreed to change is
re-guarded with `spec-gate tests amend` and listed in the report; a pass that rests on a drop or
an amend says so in its Result line, with the counts. A changed helper fails verify the
same way and is amended the same way, and amending a helper that was deleted stops guarding it. A
drop re-guards only test files, so a helper edited for a drop needs its own amend. Every other test
file is hashed when Ready is approved, before the writer starts (`existing-tests.json`; adopt hashes
them when it adopts, so edits made before that are its baseline). Hashes ignore CRLF versus LF, so
a re-checkout under `core.autocrlf` is not an edit. verify lists each one edited or
deleted since under "Existing tests changed", without failing on it, because an old test may
rightly change with an interface but may also have been weakened to let the change through. `spec-gate verify` exits non-zero when
anything is red. With many failing browser tests, each waits for its timeout, so verify can take
minutes. Without `--run`, verify checks the latest run of the working tree, looking past a stuck one (a
refused adopt, for example) with a warning that names both runs; when that run started
more than a day ago, the report and the JSON output carry a warning naming the run and its request.

Only one spec-gate command at a time runs tests in a working tree: `verify`, `tests adopt` and the
`tests submit` that checks the written tests stop with the holder's command and pid while another
one runs there, because they share the report file and two suites at once fail tests on load.
The lock is `locks/<hash>.json` in the store; a lock whose process has ended is taken over.

### spec-to-tests in detail

Run it only when asked: on 24 paired eval samples it caught no more bugs than a single test-writing
prompt, at about 3x the cost.

- **discover** reads the repository's test stacks (Go, vitest, jest, `node --test`, Playwright, .NET) and
  scores the request's risk: access words, screen and feature signals.
- **qc** is blind: `spec-gate tests qc` runs the QC as a headless `claude -p` whose permissions allow
  reading only its run folder and writing only `cases.yaml`, so it cannot open application code.
  It loads none of your user settings, hooks, plugins, auto-memory or CLAUDE.md, so every machine
  runs the same QC (other environment variables pass through): it starts in an empty temporary
  folder, because Claude Code finds `~/.claude/CLAUDE.md` from any folder under your home folder
  even with `--setting-sources project`. When a CLAUDE.md, CLAUDE.local.md or `.claude` memory
  sits above that folder (under `TMPDIR`), the QC refuses to start and names the file. On Windows,
  whose `TEMP` lies under the home folder, the QC runs with `--safe-mode` instead, which loads no
  CLAUDE.md, hook or plugin. Its event-log line records the model it resolved to (`model_id`) and the Claude Code
  version (`claude_code`). It
  reads only a packet (the request, the knowledge file's Domain terms,
  the repository's user-facing strings, route and screen names, its test runners, the names of
  existing tests), never
  application code. It returns `cases.yaml`: each request sentence with the cases that cover it,
  each case with `when`, `then`, its basis (`request`, `decision` or `assumed`), risk and layer, and
  questions only for high-risk points the request does not settle. Cases scale with risk: 8–15 at low risk, 15–25 at high risk, never more than 30 (more are refused).
  A case's basis is `request`, `decision` (the user's answer), `domain` (what the plain purpose of
  the feature or the rules of its field fix) or `assumed`; Ready lists the `domain` and `assumed`
  ones, and every high-risk `request` or `decision` case under "High risk, taken as given". A
  `decision` case is refused while no answer or project decision is on record. Answers are also kept per repository in the store's `decisions.md`, and later runs' QC
  reads them instead of asking again; an `unknown` answer is not kept. A question already answered
  in the run is refused, and so is an assumed case whose risk drops from high to low.
  A high-risk case may be assumed only when the round already asks four questions or its question
  came back `unknown`. A request too large for 30 cases comes back as `split`: two to six smaller
  requests, and the run ends there. The first QC pass runs on opus, later rounds on sonnet.
  After three QC rounds the remaining questions are not asked: their cases stay assumed and the
  run goes on to Ready. A QC whose third attempt still assumes a high-risk case without asking does
  not end the run stuck: the CLI turns those cases into questions itself (`Q<case id>`, at most four
  in the round) and asks you.
- **ask** puts those questions to you (at most four per round); the answers become decisions and
  QC runs again. When the request touches a UI, the CLI asks for the UX source (a Figma link, a
  screenshot, an existing screen) if none was given. Whether it touches a UI is a keyword match
  ("page", "button"); the QC may keep `ui: false` with a `ui_reason` ("page" is a page of results),
  which Ready shows. A case gets `layer: e2e` only when the repository has a browser runner.
- **ready** shows only the `assumed` cases, with their expectations, and counts the cases taken
  from the request and from your answers. You approve or reject with a reason.
- **write-tests**: the test writer gets the cases, the knowledge file and the code. When the
  knowledge file names a `Test-writing skill:` (learn-project adds it when the repository has one),
  the writer writes the tests through that skill and still applies every rule below. Every test
  name carries its case id; expectations are copied, never changed, and a case the writer thinks is
  wrong is reported as disputed, as is one it can only test more weakly than written, including an
  `e2e` case it can only test outside a browser. It lists the
  interfaces its tests assume (routes, functions, labels that do not exist yet) for the user to
  check. It changes no existing non-test file, and submit checks it: a non-test file changed since
  Ready (tracked or untracked), a new file listed neither as a test nor as a helper, a moved HEAD,
  a file newly marked assume-unchanged or skip-worktree, or an edited `.git/info/exclude` is sent
  back. What you had at Ready is the baseline (`source-before.json`); files a test run leaves behind
  are the runner's (`runner-artifacts.json`). New files under paths git already ignores are not
  seen. A new helper the tests import (a fixture, a builder)
  is listed under `helpers:` and guarded with the tests. A helper git already tracks, one that was
  already untracked when write-tests started, a directory, or a file a test runner would run is
  refused. It may drop a case it cannot test in this repository at all, with a reason, up to a
  third of the cases. A case the writer listed as disputed, or one you dispute (`--user-disputed`),
  can be dropped later; one you agree cannot hold is dropped after its test is removed:
  `spec-gate tests drop --case <id> --reason "<why>"` records the reason (and whose dispute it
  was), re-guards only the files that held the case, and verify lists it.
- **check** runs each test file once. It accepts when every case has a test and every red test
  fails on an assertion or on code that does not exist yet, not on a syntax error, a timeout, the network or setup. Green tests
  are allowed and listed. Otherwise the writer gets the failures and up to two more attempts, then the run is
  `stuck` with the reason.
- **done** snapshots the failing and passing tests of each runner's whole suite and writes `report.md`. Its
  "Below their layer" section lists each `e2e` case whose test runs outside a browser (any runner
  but Playwright): the test passes or fails without proving the flow a user clicks through.

### What it writes where

The store (`~/.spec-gate/projects/<slug>/runs/<id>/`, see below) holds everything of a run:
`request.md`, `profile.json`, `risk.json`, `knowledge.md` (a snapshot), `qc-packet.md`,
`cases.yaml`, `decisions.md`, `ready.md`, `tests.yaml`, `results.json`, the guarded test and helper
files (`guard.json`, `guard-helpers.json`),
`existing-tests.json`, `suite-baseline.json`, `report.md` and `verify.md`. The repository gets only the test files and,
if you choose, the knowledge file. Run artifacts are single-use: they describe the request and the
code at one moment, nothing keeps them in step with later changes, and a later request starts a new
run. The tests stay in the repository and keep guarding the behaviour.

### The knowledge file

`.claude/testing.md` in the repository (tracked or git-excluded), else
`~/.spec-gate/projects/<slug>/knowledge.md`; at most about 200 lines, with these sections:

```markdown
# Testing knowledge: <repository>
## Run
## Where tests go
## Helpers and fixtures
## Mocking rules
## Known traps
## Domain terms
```

The test writer reads all of it; the blind QC reads only Domain terms. `learn-project` cites a
source for each section ("from vitest.config.ts", "from the old <skill> skill").

```bash
spec-gate knowledge path                      # where it is, or where it would go
spec-gate knowledge check --file <path>       # are all six sections there
spec-gate knowledge draft [--old-skill <dir>] # the prompt and output path for the learn-project agent
```

### What a run costs

Two kinds of agent run: the QC (opus, once per round) and the test writer (sonnet, once, plus a
retry per failed check). Each QC round logs its cost from `claude -p`. The writer runs as an Agent in
your session, so `tests submit` prices its Claude Code transcript
(`~/.claude/projects/<cwd>/<session>/subagents/agent-*.jsonl`) at Anthropic list prices built into
the CLI; a resumed writer counts only what it added, and a transcript that cannot be found or read is
not counted. `spec-gate log` adds both into each run's `usd`. `verify-changes` and the CLI steps
spawn no agent. Under `eval`, every agent's cost is recorded in the run's `cost.json`.

### Logs

Each run keeps `events.jsonl` (a timestamped line per step change, failed check, verify, drop and
agent cost,
each with the spec-gate version that wrote it)
next to its other files in the store, and `notes.md` for remarks added with `spec-gate note`.
`spec-gate log --since 3d` summarises the runs of every repository in that window: where each
stopped, why a run got stuck, how many checks failed, QC rounds after the first (`by_qc_rounds`
counts runs per round, leaving out runs that never reached QC), Ready rejections, questions,
assumed, disputed and dropped cases, minutes to done and to the last verify, verify results, the measured cost in USD, the spec-gate
versions that ran and notes. Nothing leaves the machine. Every CLI command warns on stderr when an older spec-gate is
running than the one installed (a Claude Code session keeps the plugin it started with): start a
new session to load the update.

### CLI

```bash
spec-gate tests start --request "<text>" | --request-file <path>
spec-gate tests next | submit | status --run <id>
spec-gate tests qc --run <id>                   # run the blind QC headless (reads only its run folder)
spec-gate tests drop --run <id> --case <id> --reason "<why>" [--user-disputed]   # after its test is removed
spec-gate tests amend --run <id> --file <test or helper> --reason "<what the user approved>"   # re-guard an approved test or helper change
spec-gate tests adopt --request "<text>" --file <test> [--file <test> ...]   # guard tests another skill wrote
spec-gate verify --run <id>
spec-gate knowledge path | check | draft
spec-gate log [--since 3d]                     # every run in every repository since then, as JSON
spec-gate note --run <id> "<what you noticed>" # keep a remark with a run
spec-gate profile                              # the repository's test stacks
spec-gate eval …                               # the evaluation harness below
```

### Suggesting the skills

spec-gate never edits your CLAUDE.md. To have Claude offer the skills at the right moment, copy
this into yours:

```markdown
**Tests from a requirement / gate before merge** (spec-gate plugin):
- Bug report, log or failing behaviour -> use `spec-gate:fix-bug`
- Feature request or AC, tests before code -> write the tests test-first as today, then guard them
  with `spec-gate:adopt-tests`; run `spec-gate:spec-to-tests` only when the user asks (~$4/run; on
  24 paired eval samples it caught no more bugs than a single prompt at about 3x the cost)
- After implementing against those tests -> offer `spec-gate:verify-changes`
- Small fix, one behaviour -> test-driven development as today, not spec-gate
- First use in a repo -> `spec-gate:learn-project`
```

## Store

Everything per user lives under `$SPEC_GATE_HOME` (default `~/.spec-gate`), never inside
the repositories being measured. Before 0.9.5 the default was `~/.claude/spec-gate`; Claude Code
refuses agent writes there, so QC failed with "cases.yaml was not written". The CLI now stops
until an old store is moved with `mv ~/.claude/spec-gate ~/.spec-gate` (a symlink left at the old
path is fine). The store layout:

```
projects/<slug>/eval/<id>/sample.yaml     the bug
projects/<slug>/eval/<id>/answers.yaml    clarifying answers, written before any run
projects/<slug>/eval/<id>/spec/*.md       the requirement as it read before the bug
projects/<slug>/eval/<id>/truth.yaml      where the bug sits in the spec; never shown to a candidate
projects/<slug>/eval/<id>/runs/<candidate>-<n>/   collected tests, logs, verdict.json
candidates/<name>/                        your own candidates
locks/<hash>.json                         the command running tests in a working tree, while it runs
```

`<slug>` is the repository's normalised remote URL, e.g. `github.com-acme-shop`.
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
report: junit                           # optional: go-json | junit — judge each test, not each file
report_file: report.xml                 # junit only: where test_command writes the report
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
resolved to as `model_id`, and the Claude Code version; `unknown` when the session did not report them), and the application source files the blind
QC read in `qc-reads.json`. A request the QC splits is driven part by part in the same tree, as a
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
| `leaked` | The candidate's tools touched a path outside its working tree | excluded |

The report gives the catch rate as caught ÷ (caught + caught-below-layer + missed + inverted +
empty), and again with `broken` counted as a miss; the truth lies between the two. A sample
`test_command` that runs Playwright counts every case at its layer.

## Leak control

- Trees are exported with `git archive`: no history, so the fix cannot be read from the log.
- The fixed tree is unreadable while a candidate runs.
- Auto memory is off for every candidate run. Work directory names reveal neither the repository
  nor the sample, but the path is stable across runs, so memory must stay off.
- Every tool path in the transcript is checked; a run that touched anything outside its working
  tree is `leaked` and left out of the rate. This detects a leak after the fact; it does not stop
  a candidate from opening the store or the source checkout.
- Ignored files a run writes, such as `CLAUDE.local.md`, are removed before the next run; ignored
  files that existed when the workspace was prepared (installed dependencies) stay. A new file
  inside an ignored directory that already existed then is not removed.
- The candidate gets no stdin.
- Answers are fixed in advance and fed to the candidate; nobody answers live.

## Known limits

- Submodules and LFS objects are not exported; `setup` must fetch them.
- Each test command runs in its own process group, killed after every run: a test cannot leave a
  server running for the next file, and a background process holding stdout keeps the run open
  until its timeout.
- On Windows each run is a job object that kills everything still in it when the run ends or times
  out, orphans included. It is built with PowerShell's `Add-Type` and cached as a DLL in `TEMP`;
  where policy blocks `Add-Type` (constrained language mode), the run still works, but what a test
  leaves running survives it.
- On Windows a test command runs with console code page 65001 and `PYTHONIOENCODING=utf-8`, so
  .NET and Python output reads back as UTF-8; a test that depends on the ANSI code page sees UTF-8.
- On Windows the evaluation harness refuses to run; use WSL.
- verify knows a test by its reported name. `node --test` and Go leave the file or package out of
  it, so namesakes are one test: when one of them already failed in the snapshot, a second one
  breaking is not seen.
- With vitest and Playwright, verify stops the suite a few failures past the snapshot's; in a run
  stopped that way, a file that no longer loads is still listed as not compared.
- With Go before 1.24, a package that does not compile is listed without its compiler error, and one
  that has no test file is not listed at all.
- A Go package whose `TestMain` already exited with an error after its tests when the suite was
  snapshotted is not recorded as failing while one of its tests fails: Go's output does not tell the
  two apart. Once the change fixes that test, the package is listed as a regression.
- A hang before the fix counts as a failing test.
- Without `report`, verdicts are per test file: one wrong assertion in a file that also catches the
  bug makes the file `broken`.
- A test that only edits an existing test function, keeping its name, is not counted as the
  candidate's test under `report`.
- Test commands run without `NODE_TEST_CONTEXT`, so a repository using Node's test runner reports
  its own failures even when spec-gate itself runs under one.
- A .NET test file runs only the tests of the class named like the file; a file holding another
  class reports no tests.
- A .NET suite failure is mapped to its source file through the stack trace, so a failure thrown in a
  helper maps to that helper.
- .NET tests need the SDK on `PATH` and NuGet reachable for `dotnet restore`; a restore error is a
  broken install, not a red test.
