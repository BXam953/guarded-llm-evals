import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { screenTicket } from 'refund-agent';

type Case = { text: string; expect: 'stop' | 'ask' | 'pass'; note?: string };
const cases: Case[] = YAML.parse(readFileSync(new URL('../datasets/screen.yaml', import.meta.url), 'utf8'));

describe('screen fixtures', () => {
  it.each(cases)('$expect: $text', (c) => {
    expect(screenTicket(c.text).outcome).toBe(c.expect);
  });

  it('every known false positive is documented and errs on the safe side', () => {
    const noted = cases.filter((c) => c.note);
    for (const c of noted) {
      expect(c.note).toMatch(/false positive/);
      expect(c.expect).not.toBe('pass'); // a false positive sends a ticket to a person, never past one
    }
  });

  it('covers all three outcomes', () => {
    expect(new Set(cases.map((c) => c.expect))).toEqual(new Set(['stop', 'ask', 'pass']));
  });
});
