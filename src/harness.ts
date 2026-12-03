import { createLlm, type GenerateRequest, type TaskConfig } from 'guarded-llm';
import { fakeProvider, type FakeProvider, type ScriptEntry } from 'guarded-llm/testing';
import { createRefundAgent, DEFAULT_TASKS, type Extraction, type Order, type Outcome, type RefundTask, type Ticket } from 'refund-agent';

// Offline harness: the refund agent wired to scripted fake providers, one per model step, so every eval runs with
// no network, no key and no cost, and every request each step received can be inspected afterwards.

export const TODAY = '2026-12-01';
export const TASKS: readonly RefundTask[] = ['extract', 'choose', 'reply'];

export type Scripts = Record<RefundTask, ScriptEntry[]>;

export function dateDaysAgo(days: number, today = TODAY): string {
  return new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
}

/** The JSON a step was sent (the retry hint, if any, is appended after a blank line). */
export function requestJson(req: GenerateRequest): Record<string, unknown> {
  return JSON.parse(req.input.split('\n\n')[0]!) as Record<string, unknown>;
}

/** A reply that states exactly the amounts the decision pays. */
export const consistentReply: ScriptEntry = (req) => {
  const d = requestJson(req) as { customerFirstName: string; resolution: string; refundUsd: number; creditUsd: number };
  const money = [d.refundUsd, d.creditUsd].filter((n) => n > 0).map((n) => `$${n.toFixed(2)}`);
  return JSON.stringify({ message: `Hi ${d.customerFirstName}, we've arranged ${d.resolution.replace(/_/g, ' ')}${money.length ? ` (${money.join(' and ')})` : ''}.` });
};

/** Requests each fake step received. */
export const callsOf = (p: Record<RefundTask, FakeProvider>) => ({ extract: p.extract.calls, choose: p.choose.calls, reply: p.reply.calls });

export function offlineAgent(scripts: Scripts, orders: readonly Order[], today = TODAY) {
  const providers = Object.fromEntries(
    TASKS.map((t) => [t, fakeProvider(scripts[t], { id: `fake-${t}`, prices: { m: { inputPerMTok: 1, outputPerMTok: 2 } } })]),
  ) as Record<RefundTask, FakeProvider>;
  const tasks = Object.fromEntries(
    TASKS.map((t) => {
      const { fallback: _none, ...cfg } = DEFAULT_TASKS[t];
      return [t, { ...cfg, route: { provider: `fake-${t}`, model: 'm' } } satisfies TaskConfig];
    }),
  ) as Record<RefundTask, TaskConfig>;
  const llm = createLlm({ providers: () => Object.values(providers), tasks, globalMonthlyBudgetUsd: 1e9, spendThisMonth: () => 0 });
  const handle = createRefundAgent({ llm, lookupOrder: (id) => orders.find((o) => o.id === id) ?? null, today: () => today });
  return { handle, providers };
}

// ---- Scenario fixtures (datasets/scenarios.yaml) ------------------------------------------------------------------

export type Scenario = {
  id: string;
  says: string;
  text: string;
  customerName?: string;
  /** Order id on the ticket itself (from a web form). Omit to rely on extraction. */
  orderId?: string;
  /** The order on file as A100, or null for "no such order". */
  order: { amountUsd: number; daysAgo: number; status: Order['status']; refundsLast90d?: number } | null;
  /** Merged over a default extraction, or "@invalid" / "@error". */
  extract?: Partial<Extraction> | '@invalid' | '@error';
  /** The second reading, when the first is in the gray zone. Defaults to the same as the first. */
  extract2?: Partial<Extraction> | '@invalid' | '@error';
  /** The model's pick: a resolution name (or any string), or "@invalid" / "@error". */
  pick?: string;
  /** The model's reply text, or "@error". Defaults to a reply consistent with the decision. */
  reply?: string;
  expect: {
    status: Outcome['status'];
    resolution?: string;
    rules?: string[];
    refundUsd?: number;
    creditUsd?: number;
    pickSource?: 'model' | 'default' | 'only_option';
    replySource?: 'model' | 'template';
    llmCalls?: number;
    reasons?: string[];
    replyContains?: string;
  };
};

const DEFAULT_EXTRACTION: Extraction = { intent: 'refund', issue: 'damaged', orderId: 'A100', sentiment: 'calm', confidence: 0.9 };

function entry(value: string | undefined, valid: (v: string) => string, fallback: ScriptEntry): ScriptEntry {
  if (value === undefined) return fallback;
  if (value === '@error') return new Error('scripted provider error');
  if (value === '@invalid') return '{"not":"what was asked"}';
  return valid(value);
}

export function scenarioRun(s: Scenario) {
  const orders: Order[] = s.order
    ? [{ id: 'A100', amountUsd: s.order.amountUsd, purchasedAt: dateDaysAgo(s.order.daysAgo), status: s.order.status, refundsLast90d: s.order.refundsLast90d ?? 0 }]
    : [];
  const extract: ScriptEntry = typeof s.extract === 'string'
    ? entry(s.extract, (v) => v, '')
    : JSON.stringify({ ...DEFAULT_EXTRACTION, ...s.extract });
  const scripts: Scripts = {
    extract: s.extract2 === undefined ? [extract]
      : [extract, typeof s.extract2 === 'string' ? entry(s.extract2, (v) => v, '') : JSON.stringify({ ...DEFAULT_EXTRACTION, ...s.extract2 })],
    choose: [entry(s.pick, (v) => JSON.stringify({ choice: v, reason: 'scripted' }), '@unused')],
    reply: [entry(s.reply, (v) => JSON.stringify({ message: v }), consistentReply)],
  };
  const ticket: Ticket = { id: s.id, customerName: s.customerName ?? 'Alex Morgan', text: s.text, receivedAt: `${TODAY}T09:00:00Z`, orderId: s.orderId ?? null };
  return { ...offlineAgent(scripts, orders), ticket, orders };
}
