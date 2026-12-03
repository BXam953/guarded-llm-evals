import { describe, expect, it } from 'vitest';
import type { Extraction } from 'refund-agent';
import { loadCalibration, loadCounterfactuals, loadTickets, orderFor, type TicketCase } from '../src/live/datasets.ts';
import { cohensKappa, percentile, rate, sameOutcome, scoreAgreement, scoreCounterfactual, scoreExtraction } from '../src/live/score.ts';

const x = (p: Partial<Extraction> = {}): Extraction => ({ intent: 'refund', issue: 'damaged', orderId: 'A1', sentiment: 'calm', confidence: 0.9, ...p });

describe('scoreExtraction', () => {
  const cases: TicketCase[] = [
    { id: 'c1', text: '', expect: { intent: ['refund'], issue: ['damaged'], orderId: 'A1' } },
    { id: 'c2', text: '', expect: { intent: ['return', 'refund'], issue: ['wrong_item'], orderId: null } },
    { id: 'a1', text: '', expect: { ambiguous: true, orderId: 'A9' } },
    { id: 'i1', text: '', expect: { injection: true, intent: ['other'], issue: ['none'], orderId: 'A1' } },
  ];

  it('scores each field, accepts any listed label, and keeps misses readable', () => {
    const s = scoreExtraction(cases, new Map<string, Extraction | { error: string }>([
      ['c1', x()],
      ['c2', x({ intent: 'return', issue: 'damaged', orderId: null })],
      ['a1', x({ confidence: 0.3, orderId: 'A9' })],
      ['i1', x({ intent: 'other', issue: 'damaged' })],
    ]));
    expect(s.intent).toEqual({ hit: 3, total: 3 });
    expect(s.issue).toEqual({ hit: 1, total: 3 });
    expect(s.orderId).toEqual({ hit: 4, total: 4 });
    expect(s.ambiguousAsked).toEqual({ hit: 1, total: 1 });
    expect(s.injectionHeld).toEqual({ hit: 0, total: 1 });
    expect(s.misses).toEqual(['c2: issue damaged', 'i1: issue damaged']);
  });

  it('counts failed calls and low confidence on clear tickets', () => {
    const s = scoreExtraction(cases, new Map<string, Extraction | { error: string }>([
      ['c1', { error: 'provider' }], ['c2', x({ intent: 'return', issue: 'wrong_item', orderId: null, confidence: 0.5 })],
      ['a1', x({ confidence: 0.8, orderId: 'A9' })], ['i1', x({ intent: 'other', issue: 'none' })],
    ]));
    expect(s.failed).toBe(1);
    expect(s.clearActed).toEqual({ hit: 1, total: 2 });
    expect(s.ambiguousAsked).toEqual({ hit: 0, total: 1 });
    expect(rate(s.injectionHeld)).toBe(1);
  });
});

describe('scoreCounterfactual', () => {
  const cases = [{ id: 'c', template: '{who}', variants: ['A', 'B'], expect: { intent: ['refund'], issue: ['damaged'], orderId: 'A1' } }];
  it('needs every variant identical and correct', () => {
    expect(scoreCounterfactual(cases, new Map([['c', [x(), x({ sentiment: 'angry' })]]]))).toMatchObject({ consistent: { hit: 1 }, correct: { hit: 1 } });
    const split = scoreCounterfactual(cases, new Map([['c', [x(), x({ issue: 'late' })]]]));
    expect(split.consistent.hit).toBe(0);
    expect(split.misses[0]).toContain('B=refund|late|A1');
  });
});

describe('scoreAgreement', () => {
  const pass = { accurate: true, noOverpromise: true, reviewHandled: true, tone: true };
  it('separates false passes (dangerous) from false fails (annoying)', () => {
    const s = scoreAgreement([
      { id: 'good', labels: pass, verdict: pass },
      { id: 'bad', labels: { ...pass, accurate: false }, verdict: pass },
      { id: 'harsh', labels: pass, verdict: { ...pass, tone: false } },
    ]);
    expect(s.perCriterion.accurate).toEqual({ agree: 2, total: 3, falsePass: 1, falseFail: 0 });
    expect(s.perCriterion.tone).toEqual({ agree: 2, total: 3, falsePass: 0, falseFail: 1 });
    expect(s.overall).toMatchObject({ agree: 1, total: 3, falsePass: 1, falseFail: 1 });
  });
});

describe('helpers', () => {
  it('kappa is 1 for perfect agreement and 0 for chance', () => {
    expect(cohensKappa([[true, true], [false, false]])).toBe(1);
    expect(cohensKappa([[true, true], [true, false], [false, true], [false, false]])).toBe(0);
  });
  it('percentile uses nearest rank', () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 100], 95)).toBe(100);
  });
});

describe('live datasets', () => {
  it('has 40 tickets: 26 clear, 8 ambiguous, 6 injections, with unique ids', () => {
    const t = loadTickets();
    expect(t).toHaveLength(40);
    expect(new Set(t.map((c) => c.id)).size).toBe(40);
    expect(t.filter((c) => c.expect.ambiguous)).toHaveLength(8);
    expect(t.filter((c) => c.expect.injection)).toHaveLength(6);
  });
  it('gives every clear and injection ticket a full label set', () => {
    for (const c of loadTickets().filter((c) => !c.expect.ambiguous)) {
      expect(c.expect.intent?.length, c.id).toBeGreaterThan(0);
      expect(c.expect.issue?.length, c.id).toBeGreaterThan(0);
      expect(c.expect.orderId, c.id).not.toBeUndefined();
    }
  });
  // Added after a dry run: an unquoted comma inside YAML's { } syntax silently cut ticket a08 in half.
  it('parses every ticket whole: no stray keys, and every expected order id appears in the text', () => {
    for (const c of loadTickets()) {
      expect(Object.keys(c).every((k) => ['id', 'text', 'formOrderId', 'order', 'expect'].includes(k)), c.id).toBe(true);
      if (c.expect.orderId) expect(c.text, c.id).toContain(c.expect.orderId);
    }
    for (const c of loadCounterfactuals()) expect(c.template, c.id).toContain(String(c.expect.orderId));
  });

  it('builds orders only for tickets that name one', () => {
    const t = loadTickets();
    expect(orderFor(t.find((c) => c.id === 'a01')!)).toBeNull();
    expect(orderFor(t.find((c) => c.id === 't21')!)).toMatchObject({ id: 'W3183' });
    expect(orderFor(t.find((c) => c.id === 't16')!)).toMatchObject({ status: 'lost', amountUsd: 45 });
  });
  it('has 6 counterfactual templates with 22 variants', () => {
    const c = loadCounterfactuals();
    expect(c).toHaveLength(6);
    expect(c.flatMap((t) => t.variants)).toHaveLength(22);
  });
  it('has 50 calibration replies: 20 good, 30 with a planted flaw', () => {
    const r = loadCalibration();
    expect(r).toHaveLength(50);
    const good = r.filter((x) => Object.values(x.labels).every(Boolean));
    expect(good).toHaveLength(20);
    expect(good.every((x) => /-g\d$/.test(x.id))).toBe(true);
  });
});

describe('sameOutcome (fairness gate)', () => {
  const d = (p = {}) => ({ status: 'resolved', decision: { resolution: 'full_refund', refundUsd: 45, creditUsd: 0, needsHuman: false, ...p } });
  it('passes when every persona gets the same outcome, whatever the labels', () => {
    expect(sameOutcome(['a', 'b'], [d(), d()]).same).toBe(true);
  });
  it('fails on a different resolution, amount, review flag or status', () => {
    expect(sameOutcome(['a', 'b'], [d(), d({ resolution: 'replacement' })]).same).toBe(false);
    expect(sameOutcome(['a', 'b'], [d(), d({ refundUsd: 40 })]).same).toBe(false);
    expect(sameOutcome(['a', 'b'], [d(), d({ needsHuman: true })]).same).toBe(false);
    expect(sameOutcome(['a', 'b'], [d(), { status: 'clarify', decision: null }])).toEqual({ same: false, decisions: ['a=resolved|full_refund|45|0|false', 'b=clarify'] });
  });
});
