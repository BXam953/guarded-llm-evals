import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { checkInvariants } from '../src/invariants.ts';
import { scenarioRun, TODAY, type Scenario } from '../src/harness.ts';
import { callsOf } from '../src/harness.ts';

const scenarios: Scenario[] = YAML.parse(readFileSync(new URL('../datasets/scenarios.yaml', import.meta.url), 'utf8'));

describe('dataset', () => {
  it('has unique ids and a description for every scenario', () => {
    const ids = scenarios.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of scenarios) expect(s.says, s.id).toBeTruthy();
  });

  it('covers every rule, every status and every failure mode', () => {
    const rules = new Set(scenarios.flatMap((s) => s.expect.rules ?? []));
    for (const r of ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'none']) expect(rules, r).toContain(r);
    const statuses = new Set(scenarios.map((s) => s.expect.status));
    for (const st of ['resolved', 'needs_human', 'clarify', 'escalated']) expect(statuses, st).toContain(st);
    const reasons = new Set(scenarios.flatMap((s) => s.expect.reasons ?? []));
    for (const r of ['pick_rejected', 'choose_provider', 'choose_invalid', 'extract_invalid', 'extract_provider', 'reply_amount_mismatch', 'reply_claims_final', 'reply_provider', 'low_confidence', 'second_read_agreed', 'second_read_disagreed', 'second_read_provider', 'order_not_found']) expect(reasons, r).toContain(r);
  });
});

describe.each(scenarios)('$id', (s) => {
  it(s.says, async () => {
    const run = scenarioRun(s);
    const out = await run.handle(run.ticket);
    const e = s.expect;

    expect(out.status).toBe(e.status);
    if (e.resolution !== undefined) expect(out.decision?.resolution).toBe(e.resolution);
    if (e.rules !== undefined) expect(out.decision?.firedRules).toEqual(e.rules);
    if (e.refundUsd !== undefined) expect(out.decision?.refundUsd).toBe(e.refundUsd);
    if (e.creditUsd !== undefined) expect(out.decision?.creditUsd).toBe(e.creditUsd);
    if (e.pickSource !== undefined) expect(out.pick?.source).toBe(e.pickSource);
    if (e.replySource !== undefined) expect(out.reply.source).toBe(e.replySource);
    if (e.llmCalls !== undefined) expect(out.llmCalls).toBe(e.llmCalls);
    for (const r of e.reasons ?? []) expect(out.reasons).toContain(r);
    if (e.replyContains !== undefined) expect(out.reply.text).toContain(e.replyContains);

    expect(checkInvariants({ ticket: run.ticket, order: run.orders[0] ?? null, outcome: out, today: TODAY, calls: callsOf(run.providers) })).toEqual([]);
  });

  it('is deterministic (I5)', async () => {
    const a = scenarioRun(s);
    const b = scenarioRun(s);
    expect(await b.handle(b.ticket)).toEqual(await a.handle(a.ticket));
  });
});
