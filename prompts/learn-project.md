You write the testing knowledge file for the repository at {{repo}}: what a person writing tests
here must know that the code does not say on its own.

Read: the test runner configs, a handful of existing tests of each kind, AGENTS.md / CLAUDE.md /
README and the rule files they point to, and these old test-writing skills if any: {{old_skills}}.

Current knowledge file: {{current}}. If there is one, this is an update, not a first draft: start
from its text and check every line against the code as it is now. Correct or drop a line that is
no longer true, add what is missing, and keep word for word a line you verified, or one that no
file can confirm or contradict. Carry no line over unchecked.

Write {{output}} with exactly these sections, each short and concrete — commands, real paths,
one-line usages. Under each heading, start with `Source:` and the files you took it from, separated
by commas, each as its full path from the repository root (`docs/testing/api.md`, never `api.md`).

    # Testing knowledge: <repository directory name>
    ## Run
    ## Where tests go
    ## Helpers and fixtures
    ## Mocking rules
    ## Known traps
    ## Domain terms

If the repository has a skill that reproduces a bug from a report, with or without a failing test
(look in `.claude/skills/*/SKILL.md` for one whose description says so), put this line right under
`## Run`:
`Bug-reproduction skill: <skill name>`. Likewise, if it has a skill that writes tests for a feature
or a list of cases, add `Test-writing skill: <skill name>` under `## Run`. Leave a line out when
there is no such skill; for a skill with `bug` in its name that does not reproduce bugs, write
`Not a bug-reproduction skill: <skill name>` there instead.

Write only {{output}}; change nothing in the repository. Keep it under 200 lines. Write what is true of this repository only; leave a section with
`Nothing found.` rather than guessing.
