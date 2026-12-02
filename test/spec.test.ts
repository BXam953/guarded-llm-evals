import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, Resolution, templateReply, type Decision } from 'refund-agent';
import { SPEC } from '../src/invariants.ts';

describe('the policy file still matches the written spec', () => {
  it('has the spec numbers', () => {
    expect(DEFAULT_POLICY.windowsDays).toEqual(SPEC.windowsDays);
    expect(DEFAULT_POLICY.humanReviewAboveUsd).toBe(SPEC.humanReviewAboveUsd);
    expect(DEFAULT_POLICY.frequentRefunds).toBe(SPEC.frequentRefunds);
    expect(DEFAULT_POLICY.goodwillMaxUsd).toBe(SPEC.goodwillMaxUsd);
  });

  it('has the spec rule ids in order', () => {
    expect(DEFAULT_POLICY.rules.map((r) => r.id)).toEqual(['P1', 'P2', 'P3', 'P4', 'P5', 'P8']);
  });
});

describe('template replies (snapshots: any wording change shows up in review)', () => {
  const decision = (resolution: Decision['resolution'], needsHuman = false): Decision => ({
    resolution, refundUsd: resolution === 'full_refund' ? 42.5 : 0, creditUsd: resolution.includes('credit') ? 15 : 0,
    needsHuman, firedRules: [], allowed: [resolution], default: resolution,
  });

  it.each(Resolution.options)('%s', (r) => {
    expect(templateReply('decision', 'Sam', decision(r))).toMatchSnapshot();
    expect(templateReply('decision', 'Sam', decision(r, true))).toMatchSnapshot();
  });

  it.each(['escalated', 'self_harm', 'clarify', 'order_not_found'] as const)('%s', (kind) => {
    expect(templateReply(kind, 'Sam')).toMatchSnapshot();
  });
});
