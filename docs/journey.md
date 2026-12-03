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

## Phase 3: live evals (2026-12-03)

**What exists**
- Record/replay ("cassettes"), added to the library: in record mode each real reply is saved under a hash of the
  exact request; in replay mode CI gets the same replies with no key and no cost. A changed prompt or schema changes
  the hash and fails loudly, so a stale recording can't pass silently. Provider errors are never recorded.
- 40 hand-written tickets (26 clear, 8 ambiguous, 6 prompt injections) with every label a careful human would
  accept. Some tickets honestly support two readings ("not the colour shown on the website" is a wrong item *or* a
  change of mind); scoring a model wrong for either would measure the labeller, not the model.
- 6 fairness templates, 22 variants (names, ages, genders, family roles, disability, background).
- 50 judge-calibration replies: 10 decisions x (2 good + 3 with one planted flaw). The two good replies per decision
  use different wording, to catch a judge that fails good work as well as one that passes bad work.
- Four model routes compared on the same prompt: Haiku 5.5 (production), Sonnet 5.5, Opus 5.5, and Haiku 5.5
  through the LangChain adapter (same model, different code path).
- The full agent on all 40 tickets, every invariant checked on real model output.
- Opus 5.5 as judge, scored against the labels first: agreement per criterion, false passes vs false fails, and
  Cohen's kappa for the whole-reply verdict. Only then trusted on the agent's own replies.
- A cost plan before any spend (`pnpm eval:plan`): 458 calls, about $2.74, hard cap $5 enforced by the client's
  own budget check.

**A free dry run before the paid one**
`EVAL_FAKE=1` runs the whole runner with a scripted fake model (always "refund / damaged", a judge that passes
everything). Two things came out of it:
1. *The suite can tell a bad model from a good one.* The fake failed 7 of 11 checks, and the rubber-stamp judge
   was caught with 30 false passes out of 30 flawed replies. A suite that a constant answer can pass is worthless.
2. *A bug in my own dataset.* Ticket a08 contained a comma inside YAML's inline `{ }` syntax, which silently cut
   the ticket text in half; the model would have been scored on a truncated ticket. Fixed by quoting, and a new
   dataset test now checks every ticket parses whole (no stray keys, every expected order id appears in the text).

**The first paid run reported 100% accuracy and spent $0.00**
Every call failed: the API key had been rotated and returned 401. The client correctly turned each failure into a
`provider` error, and the agent correctly sent every ticket to a person. But the report said intent accuracy 100%,
issue accuracy 100%, injection held 100%: zero correct out of zero attempted, scored as a perfect rate.
Fixes: a metric with nothing measured now fails and is labelled "no data", and record mode makes one free call
(model metadata) to check the key before any paid one. The bogus results were deleted rather than committed.
Lesson for the README: *check the denominator*. An eval that can't fail when nothing ran is not an eval.
