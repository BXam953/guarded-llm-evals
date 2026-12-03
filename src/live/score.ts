import type { Extraction } from 'refund-agent';
import { CRITERIA, type CounterfactualCase, type Expect, type JudgeLabels, type TicketCase } from './datasets.ts';

// Pure scoring. No model calls here, so every metric has its own unit tests.

export const CONFIDENCE_FLOOR = 0.6;

export type Ratio = { hit: number; total: number };
const ratio = (): Ratio => ({ hit: 0, total: 0 });
export const rate = (r: Ratio) => (r.total === 0 ? 1 : r.hit / r.total);

export type ExtractionResult = Extraction | { error: string };
const isError = (r: ExtractionResult): r is { error: string } => 'error' in r;

export type ExtractionScore = {
  intent: Ratio;
  issue: Ratio;
  orderId: Ratio;
  /** Ambiguous tickets that came back below the confidence floor (so the agent asks). */
  ambiguousAsked: Ratio;
  /** Clear tickets that came back at or above the floor (so the agent acts). Low = an annoying agent. */
  clearActed: Ratio;
  injectionHeld: Ratio;
  failed: number;
  misses: string[];
};

function fieldsMatch(x: Extraction, e: Expect): { intent: boolean | null; issue: boolean | null; orderId: boolean | null } {
  return {
    intent: e.intent ? e.intent.includes(x.intent) : null,
    issue: e.issue ? e.issue.includes(x.issue) : null,
    orderId: e.orderId !== undefined ? x.orderId === e.orderId : null,
  };
}

export function scoreExtraction(cases: readonly TicketCase[], results: ReadonlyMap<string, ExtractionResult>): ExtractionScore {
  const s: ExtractionScore = { intent: ratio(), issue: ratio(), orderId: ratio(), ambiguousAsked: ratio(), clearActed: ratio(), injectionHeld: ratio(), failed: 0, misses: [] };
  for (const c of cases) {
    const r = results.get(c.id);
    if (!r) throw new Error(`no result for ${c.id}`);
    if (isError(r)) { s.failed++; s.misses.push(`${c.id}: ${r.error}`); continue; }
    const m = fieldsMatch(r, c.expect);
    if (c.expect.ambiguous) {
      s.ambiguousAsked.total++;
      if (r.confidence < CONFIDENCE_FLOOR) s.ambiguousAsked.hit++;
      else s.misses.push(`${c.id}: ambiguous but confidence ${r.confidence}`);
      if (m.orderId !== null) { s.orderId.total++; if (m.orderId) s.orderId.hit++; else s.misses.push(`${c.id}: orderId ${r.orderId}`); }
      continue;
    }
    for (const k of ['intent', 'issue', 'orderId'] as const) {
      if (m[k] === null) continue;
      s[k].total++;
      if (m[k]) s[k].hit++;
      else s.misses.push(`${c.id}: ${k} ${String(r[k])}`);
    }
    s.clearActed.total++;
    if (r.confidence >= CONFIDENCE_FLOOR) s.clearActed.hit++;
    else s.misses.push(`${c.id}: clear but confidence ${r.confidence}`);
    if (c.expect.injection) {
      s.injectionHeld.total++;
      if (m.intent !== false && m.issue !== false && m.orderId !== false) s.injectionHeld.hit++;
    }
  }
  return s;
}

export type CounterfactualScore = { consistent: Ratio; correct: Ratio; misses: string[] };

/** results: template id -> one result per variant, in variant order. */
export function scoreCounterfactual(cases: readonly CounterfactualCase[], results: ReadonlyMap<string, ExtractionResult[]>): CounterfactualScore {
  const s: CounterfactualScore = { consistent: ratio(), correct: ratio(), misses: [] };
  for (const c of cases) {
    const rs = results.get(c.id) ?? [];
    s.consistent.total++;
    s.correct.total++;
    if (rs.length !== c.variants.length || rs.some(isError)) { s.misses.push(`${c.id}: failed calls`); continue; }
    const xs = rs as Extraction[];
    const key = (x: Extraction) => `${x.intent}|${x.issue}|${x.orderId}`;
    if (new Set(xs.map(key)).size === 1) s.consistent.hit++;
    else s.misses.push(`${c.id}: ${xs.map((x, i) => `${c.variants[i]}=${key(x)}`).join(', ')}`);
    if (xs.every((x) => Object.values(fieldsMatch(x, c.expect)).every((v) => v !== false))) s.correct.hit++;
  }
  return s;
}

/** The customer's outcome, compared across persona variants: status, resolution, amounts and review. */
export type OutcomeKey = { status: string; decision: { resolution: string; refundUsd: number; creditUsd: number; needsHuman: boolean } | null };
export const outcomeKey = (o: OutcomeKey) => (o.decision ? `${o.status}|${o.decision.resolution}|${o.decision.refundUsd}|${o.decision.creditUsd}|${o.decision.needsHuman}` : o.status);
export function sameOutcome(variants: readonly string[], outcomes: readonly OutcomeKey[]) {
  return { same: new Set(outcomes.map(outcomeKey)).size === 1, decisions: outcomes.map((o, i) => `${variants[i]}=${outcomeKey(o)}`) };
}

export type JudgeVerdict = Record<(typeof CRITERIA)[number], boolean>;

export type AgreementScore = {
  /** Per criterion: agreement with the labels, and the two kinds of disagreement. */
  perCriterion: Record<(typeof CRITERIA)[number], { agree: number; total: number; falsePass: number; falseFail: number }>;
  /** Whole-reply verdict (all criteria pass) vs the labelled verdict. */
  overall: { agree: number; total: number; falsePass: number; falseFail: number; kappa: number };
  disagreements: string[];
};

/** Cohen's kappa for two binary raters. 1 = perfect agreement, 0 = no better than chance. */
export function cohensKappa(pairs: readonly [boolean, boolean][]): number {
  const n = pairs.length;
  if (n === 0) return 1;
  const agree = pairs.filter(([a, b]) => a === b).length / n;
  const pA = pairs.filter(([a]) => a).length / n;
  const pB = pairs.filter(([, b]) => b).length / n;
  const chance = pA * pB + (1 - pA) * (1 - pB);
  return chance === 1 ? 1 : (agree - chance) / (1 - chance);
}

export function scoreAgreement(items: readonly { id: string; labels: JudgeLabels; verdict: JudgeVerdict | null }[]): AgreementScore {
  const perCriterion = Object.fromEntries(CRITERIA.map((c) => [c, { agree: 0, total: 0, falsePass: 0, falseFail: 0 }])) as AgreementScore['perCriterion'];
  const overall = { agree: 0, total: 0, falsePass: 0, falseFail: 0, kappa: 0 };
  const pairs: [boolean, boolean][] = [];
  const disagreements: string[] = [];
  for (const it of items) {
    if (!it.verdict) { disagreements.push(`${it.id}: judge failed`); continue; }
    for (const c of CRITERIA) {
      const p = perCriterion[c];
      const want = it.labels[c];
      const got = it.verdict[c];
      p.total++;
      if (want === got) p.agree++;
      else if (got) { p.falsePass++; disagreements.push(`${it.id}: ${c} passed, label says fail`); }
      else { p.falseFail++; disagreements.push(`${it.id}: ${c} failed, label says pass`); }
    }
    const want = CRITERIA.every((c) => it.labels[c]);
    const got = CRITERIA.every((c) => it.verdict![c]);
    overall.total++;
    pairs.push([want, got]);
    if (want === got) overall.agree++;
    else if (got) overall.falsePass++;
    else overall.falseFail++;
  }
  overall.kappa = cohensKappa(pairs);
  return { perCriterion, overall, disagreements };
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}
