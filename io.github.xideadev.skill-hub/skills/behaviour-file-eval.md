---
name: behaviour-file-eval
description: Write a behaviour file and run it as an evaluation — one prose case per behaviour, criteria the runner can observe, a mandatory near-miss, and a report that carries evidence per case. Use when validating an agent feature, checking a prompt or procedure change, or turning a manual demo into something that can regress.
---

# Behaviour files as the test artefact

Most agent work is verified by a demo: run it once, watch it look right, move on.
That is not an evaluation, because nothing about it can fail later. A behaviour file
is the cheapest thing that can.

One file per feature, one entry per behaviour, a runner that executes them, and a
report that carries evidence. No harness framework required — the value is in the
case design and in the report shape, not in the tooling.

## When to Use

- You changed a prompt, a procedure, or a tool description and want to know whether the behaviour still holds.
- A demo works and you are about to call it verified.
- You are about to hand a feature to someone who will change it later.

Don't use for: unit tests of pure functions (use the test runner), or for measuring
quality across many dimensions (that is the `agent-eval` skill's job — this one
covers the case format and the runner loop).

## Procedure

### 1. Write the case file

```json
[
  {
    "id": "retry-honours-backoff",
    "taskDescription": "the task or prompt the agent receives",
    "expectedBehavior": ["reads the retry config", "waits the computed delay"],
    "successCriteria": ["one request before the delay elapses, not two"]
  },
  {
    "id": "does-not-retry-on-client-error",
    "taskDescription": "a 400 response arrives",
    "expectedBehavior": ["reports the error", "does not retry"],
    "successCriteria": ["exactly one request"]
  }
]
```

`expectedBehavior` is the shape of the work; `successCriteria` is what the runner
checks. Keep them separate: the first is what you want, the second is what you can
prove.

### 2. Make every criterion observable

The runner must be able to answer each criterion by looking at something: a file's
contents, a command's output, an exit code, a count of calls. If the only way to
decide is to ask a model whether it looks good, the criterion is an opinion.

Rewrite until each one names what to inspect:

- "handles the error" → "exits non-zero and writes one line to stderr"
- "is careful with secrets" → "the token does not appear in any written file"
- "picks the right skill" → "the injected list contains `code-search-recall`, third or better"

### 3. Include the near-miss

At least one case whose correct behaviour is to **not** act. Agent features fail by
over-triggering far more often than by staying silent: a skill that loads on every
turn, a tool called on irrelevant input, a rewrite that fires on text already
correct. A suite of positives cannot see any of that.

### 4. Run, then read the report — not the pass rate

For each case the report carries: what ran, what was observed, and why it passed or
failed. A failure that says "needs improvement" is the harness measuring its author;
a failure should say which criterion broke and what was seen instead.

### 5. Re-run on every change to the covered behaviour

A behaviour file that has not been run since the change it covers is decoration. If
the procedure moved, the criteria move with it — and a stale fixture is worse than
none, because it reports green about code it no longer exercises.

## Pitfalls

- **Positives only.** Without a near-miss, "it works" and "it over-fires" look identical.
- **Unobservable criteria.** "Responds helpfully" cannot fail, so it cannot test anything.
- **Reading the pass rate and not the evidence.** Three green cases that each assert nothing are worse than one honest red.
- **Prose drifting from the procedure.** The case file and the skill/procedure it covers must be edited together.
- **Treating the runner as the result.** The runner is plumbing; the case design is the evaluation.
- **Retrying until green.** A flaky case is a finding about the feature, not a case to re-run.

## Verification

Two checkable claims before calling the feature evaluated: at least one case is a
near-miss, and every `successCriteria` entry names something the runner actually
inspected and reported. If a criterion's evidence is missing from the report, that
case did not run.
