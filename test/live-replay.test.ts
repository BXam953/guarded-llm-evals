import { existsSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runLive } from '../src/live/run.ts';

// Replays the latest recorded live run from cassettes: no network, no key, no cost. Fails if a prompt or schema
// changed since the recording (the request no longer matches; re-record), or if any threshold is missed.

const dir = new URL('../cassettes/', import.meta.url);
const recorded = existsSync(dir) && readdirSync(dir).some((f) => f.endsWith('.json'));

describe.skipIf(!recorded)('live evals (replayed from cassettes)', () => {
  it('meets every threshold', { timeout: 120_000 }, async () => {
    const r = await runLive({ mode: 'replay', write: false });
    const failed = r.thresholds.filter((t) => !t.pass).map((t) => `${t.name}: ${t.value} (target ${t.target})`);
    expect(failed).toEqual([]);
  });
});
