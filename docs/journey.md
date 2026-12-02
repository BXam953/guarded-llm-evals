# Build journal: guarded-llm-evals

A running log of how the eval suite was built, including the evals that failed and what they taught. The README
is written from this.

## Phase 2: offline evals (2026-12-02)

**What exists**
- 34 scenario fixtures (YAML). Each scripts the three model steps and states what must happen: status, resolution,
  rules fired, amounts, how many model calls, which fallbacks ran.
- Invariants I1-I8, written from the spec, not from the agent's code. `specAllowed()` is a plain if-chain of the
  policy table, deliberately independent of the YAML rules engine, so a bug in the engine can't hide behind itself.
- A spec-drift test: the numbers in `policy.yaml` must match the spec typed into the evals.
- Property tests: 500 random cases where the model steps return anything (valid answers, picks outside the
  options, broken JSON, provider errors, replies with made-up amounts). Every invariant must still hold.
- A fairness property: the same case under 7 different customer names gives the identical decision, and the pick
  step receives byte-identical input.
- 40 screen fixtures with near-misses, and snapshots of every template reply.

**The first run passed 130 out of 130. That was the problem.**
A suite that passes first time proves nothing until you know it can fail. So I broke the agent on purpose, one bug
at a time, and checked the suite caught each one:

| Bug introduced | Tests that failed |
|---|---|
| Review threshold 10x higher ($2,000 instead of $200) | 3 |
| Goodwill credit cap removed | 1 |
| Ticket text passed to the pick step | 23 |
| Safety "ask" result ignored | 2 |
| Reply amount check turned off | 2 |
| Return window off by one day (`<` instead of `<=`) | 2 |

6 of 6 caught. The weakest spot is the goodwill cap: one test. Worth more coverage later.

**Known screen false positives (documented, not hidden)**
The pre-model screen is a list of patterns, so it over-matches some innocent text: "My name is Sue", "bath bomb",
"smoke grey". These are left in the dataset with a note, and a test enforces that every documented false positive
errs to the safe side (a person sees the ticket). A false negative (a real threat let through) is the failure that
matters; a false positive costs a few minutes of someone's time.

**Smaller problems**
- `fc.infer` doesn't exist in fast-check 4; replaced with a local `Infer<>` helper.
