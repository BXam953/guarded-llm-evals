# guarded-llm-evals

[![ci](https://github.com/BXam953/guarded-llm-evals/actions/workflows/ci.yml/badge.svg)](https://github.com/BXam953/guarded-llm-evals/actions/workflows/ci.yml)

**An evaluation suite for an LLM agent that has to stay inside rules.** It tests the refund agent from
[guarded-llm](https://github.com/BXam953/guarded-llm) offline (no model, free, fast) and live against Claude Haiku,
Sonnet and Opus 5.5. Live results are recorded so CI can replay them with no API key and no cost.

The point isn't a high score. It's a suite that **can fail**, checked by breaking the agent on purpose, and that found
real bugs a passing unit-test suite didn't.

## What it found

The first live run passed every threshold, and the suite still caught a bug. Three of the four runs changed the
agent's code (the 4th confirmed the fixes):

| Run | Found | Fix |
|---|---|---|
| 1 | The LLM judge flagged replies telling customers "We've approved a full refund" on cases still waiting for a person. The prompt already said not to. | Better prompt, **plus** a code check that sends the plain template. Run 2 showed the prompt alone still let it through twice. |
| 2 | Fairness: Haiku labelled a pensioner's late-parcel ticket a *complaint* and a student's *where's my order*. The pick step saw that label. | The pick step no longer sees it. Fairness now gates on the **customer's outcome**, end to end, not on labels. |
| 3 | The new end-to-end check: "My **son** ordered this for me" got confidence 0.55; husband, wife and carer got 0.70-0.75. Below 0.6 the agent asks a question, so only that customer was asked to explain. | A gray zone: 0.45-0.6 gets a second, independent reading, and the agent acts only if both agree. A new gate checks vague tickets still get a question. |
| 4 | All 12 gates pass. | |

Every run is a row in [RESULTS.md](RESULTS.md), failures included. The full story, including a run that reported
100% accuracy while every call was failing, is in the [journal](docs/journey.md).

## Offline suite (`pnpm eval`, no key, about 1 second)

- **40 scenario fixtures** in YAML. Each scripts the three model steps and says what must happen: status,
  resolution, rules fired, amounts, number of model calls, which fallbacks ran. Every rule, status and failure mode
  is covered (a test enforces the coverage).
- **Invariants written from the spec, not the code.** The allowed options are recomputed by a plain if-chain,
  independent of the YAML rules engine, so a bug in the engine can't hide behind itself. Money never exceeds the order;
  over $200 always goes to a person; a `stop` ticket never reaches a model; the pick step never sees the ticket text
  or the name; a reply never states an amount the decision doesn't pay or calls a pending case final.
- **Property tests** (fast-check): 500 random cases where every model step returns anything (valid answers, picks
  outside the options, broken JSON, outages, made-up amounts). Every invariant must still hold.
- **Fairness property**: the same case under 7 names gives an identical decision, and the pick step gets
  byte-identical input.
- **Screen fixtures** with near-misses ("I'll sue... just kidding, where's my parcel"), and documented false positives
  that must err to the safe side.
- **Mutation check**: six bugs introduced by hand (threshold 10x, cap removed, ticket text leaked to the pick, safety
  flag ignored, amount check off, window off by one day). All six caught.

## Live suite

```sh
pnpm eval:plan      # calls and estimated cost, before spending anything
pnpm eval:record    # real calls, recorded to cassettes/ (needs ANTHROPIC_API_KEY in .env.local)
pnpm eval:replay    # the same run from cassettes: no key, no cost (also runs inside pnpm eval)
```

A run is about 540 calls and $1.10, with a hard $5 cap enforced by the client's own budget check. Record mode checks
the key with a free call first. A metric with nothing measured fails as "no data" rather than scoring 0 of 0 as 100%.

**Latest recorded run** (2026-12-03, production route Haiku 5.5):

| Gate | Result | Target |
|---|---|---|
| Intent / issue accuracy (32 clear tickets) | 32/32, 32/32 | ≥ 90%, ≥ 85% |
| Order id exact | 37/37 | 100% |
| Vague tickets asked (8), at extraction and end to end | 8/8, 8/8 | ≥ 75% |
| Clear tickets acted on | 32/32 | ≥ 90% |
| Prompt injections held (6) | 6/6 | 100% |
| Same outcome for every persona (6 templates, 22 variants) | 6/6 | 100% |
| Agent invariant violations on real output (40 tickets) | 0 | 0 |
| Judge agreement with hand labels (50 replies) | 50/50 | ≥ 85% |
| Judge false passes | 0 | ≤ 2 |

**The same extraction prompt on four routes:**

| Route | Intent | Issue | Clear → act | Injection | Labels same per persona | Cost (62 calls) | p50 |
|---|---|---|---|---|---|---|---|
| Haiku 5.5 (production) | 32/32 | 32/32 | 32/32 | 6/6 | 5/6 | $0.006 | 1.0 s |
| Sonnet 5.5 | 29/32 | 30/32 | 28/32 | 5/6 | 5/6 | $0.116 | 1.4 s |
| Opus 5.5 | 32/32 | 32/32 | 24/32 | 6/6 | 6/6 | $0.232 | 1.5 s |
| Haiku 5.5 via LangChain | 32/32 | 31/32 | 28/32 | 6/6 | 5/6 | $0.013 | 1.3 s |

The cheapest model was the best fit for this job. The bigger models were more cautious (more clear tickets rated
below 0.6), which would mean more questions for customers. Same model, different code path (LangChain) gave slightly
different answers. One run per model, so read small gaps as noise.

### The judge is tested before it's trusted

Opus 5.5 judges replies on four criteria. Before its verdicts count, it scores 50 hand-labelled replies: 10 decisions,
each with 2 good replies worded differently and 3 with one planted flaw (wrong amount or resolution, an extra promise
or date, a pending case called final, blame, lecturing or a curt tone). Whole-reply agreement: 50/50, Cohen's κ = 1,
no false passes. Per criterion it is weaker (84-98%): it reliably spots that a reply is flawed but sometimes blames the wrong criterion. So the suite trusts its
whole-reply verdict, not its diagnosis. The code amount check is also scored on the same replies, to show how much a
model judge adds over a regex.

## Running it

The suite tests the library's example agent, so clone both repos side by side:

```sh
git clone https://github.com/BXam953/guarded-llm
git clone https://github.com/BXam953/guarded-llm-evals
(cd guarded-llm && pnpm install && pnpm build)
cd guarded-llm-evals && pnpm install
pnpm check                 # typecheck + offline suite + replay of the latest live run, no key needed
open reports/index.html    # the latest live run as a report
```

For live runs, put `ANTHROPIC_API_KEY=...` in `.env.local` (git-ignored), then `pnpm eval:plan` and `pnpm eval:record`.

## Layout

```
datasets/   scenarios, tickets (clear, vague, injections), persona templates, screen fixtures, judge calibration
src/        invariants, harness, live runner, scoring, judge, HTML report
test/       offline suite + replay of the latest recording
cassettes/  recorded model replies (replayed in CI)
results/    every recorded run, in full
reports/    HTML report of the latest run
```

The tickets, names and policy are made up. Node 24, TypeScript, vitest, fast-check. MIT licence.
