---
name: fix-bug
description: Fix a bug from its evidence (a report, log, screenshot or failing behaviour) with a regression guard — write a failing test that reproduces it first, prove it fails for the right reason, then fix and verify that nothing else broke. Use whenever the user asks to fix a bug, even without naming this skill.
argument-hint: "<bug report, log or description>"
allowed-tools: Bash(node:*), Read, Write, Edit, Glob, Grep, Skill, AskUserQuestion
---

# fix-bug

The CLI is `node "${CLAUDE_PLUGIN_ROOT}/cli/spec-gate.js"`, written `spec-gate` below. Run it from
the repository root; it prints JSON. Never commit or push, even when a skill invoked here says to.

1. **Reproduce, do not fix yet.** Run `spec-gate knowledge path`. If `stale` is set, tell the user
   in one line what changed (`sources_changed`, `unnamed_bug_skill`) and ask once (AskUserQuestion)
   whether to refresh the knowledge file first with the learn-project skill, which spawns one
   agent; on yes, do that and run `spec-gate knowledge path` again. On no, with no answer, or if
   it is still stale, go on with the file as it is.
   - If `bug_skill` is set, invoke that skill with the evidence now, before judging whether a
     failing test is practical, and tell it: "Reproduce this bug only: a failing test where one is
     practical, plus the evidence your steps call for before a fix. Leave no change in a non-test
     file and stop before you apply a fix." Let it ask the user its own questions. If it cannot be
     loaded, or rules this evidence out, say so and go on without it or its step 5 checks.
   - Otherwise, or when the bug skill gave no test, write the test yourself, following the
     knowledge file at `path` if one was found: one test that fails on the current code because
     of the bug, named after the behaviour.
   If the evidence is not enough to reproduce the bug, ask the user for what is missing and stop.

   **When a failing test is impractical,** do not force one: a test that asserts on mocks or
   constants is worse than none. Examples: the bug lives only in a real third-party service, in
   timing a test cannot pin, or in visual output no runner here can assert on. Before fixing:
   - read "Known traps" in the knowledge file, if one was found; tell the user why a failing test
     is impractical here, and name the closest executable check (the bug skill's reproduction if
     it gave one, else a command that shows the bug now: a script, a request, a type check, or the
     app run with exact steps); run it here and in each environment the traps or the bug skill
     name for this kind of bug (a runtime version, an OS, a database, a locale); show each
     output, or say which environment you could not run;
   - ask the user (AskUserQuestion) whether to fix without a regression guard; on no, stop. A
     yes overrides a bug-skill rule that requires a failing test before the fix.

   On yes, skip steps 2 and 4 (verify needs an adopted test), so nothing checks the rest of the
   suite for you. Before the fix, run each `suite_command` that `spec-gate profile` lists and note
   the failing tests. Fix the code (step 3), rerun the suites and the check (same environments),
   and show both. A test that passed before the fix and fails after it is a regression: fix it,
   or show it and stop. Do step 5, then end with the reason, the check, its output before and
   after, each environment not verified, the suite comparison, and "This fix has no regression
   guard."
2. **Adopt.** Write a one- or two-sentence description of the bug to a temporary file outside the
   repository (`mktemp`), then run
   `spec-gate tests adopt --request-file <file> --file <test> [--file <test> ...]`.
   On `errors`, fix the test (not the code) and adopt again; after two failed tries, show the
   errors and stop.
3. **Fix** the code. Never edit the adopted test files.
4. **Verify.** Run `spec-gate verify` and show the `report`: the result, changed test files, red
   tests, regressions and gaps. If it fails, fix the code and verify again; a failure you cannot
   fix is the user's to decide, so show it and stop.
5. **Project checks.** Skip this step when `bug_skill` is not set. Run the checks that the bug
   skill, a file it points to, or "Known traps" in the knowledge file defines for after a fix,
   those inside the skill's own fix step included, on the fix already made (from the skill's
   file if that part of its text is gone), and repeat none of its reproduction or edits. Skip
   only a check already run after the fix in the same environment, or one that needs a commit,
   a push or a deploy; name the latter, and each check you could not run, as not verified, with
   the reason. If one fails, fix the code and repeat everything run since step 3; a failure you
   cannot fix, or one that was there before the fix, is the user's to decide, so show it and
   stop. End your last message, below everything else and also when the run stops early, with
   `Bug skill: <name>, invoked` or `Bug skill: <name>, not invoked, because <reason>`; an
   impractical test is not a reason.
