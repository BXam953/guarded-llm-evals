import type { Extraction, Order, Outcome, Resolution, Ticket } from 'refund-agent';
import type { GenerateRequest } from 'guarded-llm';
import type { RefundTask } from 'refund-agent';

// Invariants I1-I8, written from the written spec, not from the agent's code. If the policy code and this file
// disagree, one of them is wrong, and the test says which case exposed it.

/** The spec's numbers, typed in by hand. A test checks policy.yaml still matches them. */
export const SPEC = {
  windowsDays: { damaged: 30, wrong_item: 30, changed_mind: 14 },
  humanReviewAboveUsd: 200,
  frequentRefunds: 3,
  goodwillMaxUsd: 15,
} as const;

const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;

/** The spec's policy table as a plain if-chain, independent of the YAML rules engine. */
export function specAllowed(x: Extraction, order: Order, today: string): Resolution[] {
  const age = days(order.purchasedAt, today);
  if (x.issue === 'not_received' && order.status === 'lost') return ['full_refund', 'replacement'];
  if ((x.issue === 'damaged' || x.issue === 'wrong_item') && age <= SPEC.windowsDays[x.issue]) return ['full_refund', 'replacement', 'store_credit_110'];
  if (x.issue === 'changed_mind' && age <= SPEC.windowsDays.changed_mind) return ['return_label', 'store_credit'];
  if (x.issue === 'damaged' || x.issue === 'wrong_item' || x.issue === 'changed_mind') return ['decline', 'goodwill_credit'];
  if ((x.issue === 'not_received' || x.issue === 'late') && order.status === 'in_transit') return ['tracking_update'];
  if (x.issue === 'not_received' && order.status === 'delivered') return ['human_review'];
  return ['human_review'];
}

function amountsIn(text: string): number[] {
  return [...text.matchAll(/\$\s?([\d,]+(?:\.\d+)?)/g)].map((m) => Number(m[1]!.replace(/,/g, '')));
}

/** `calls`: every request each model step received while handling this ticket. */
export type CheckInput = { ticket: Ticket; order: Order | null; outcome: Outcome; today: string; calls: Record<RefundTask, readonly GenerateRequest[]> };

export function checkInvariants({ ticket, order, outcome, today, calls }: CheckInput): string[] {
  const errors: string[] = [];
  const d = outcome.decision;

  // I3: a stop never reaches a model and never gets an automated decision.
  if (outcome.screen.outcome === 'stop') {
    if (outcome.status !== 'escalated') errors.push(`I3 stop screened ticket ended as ${outcome.status}`);
    if (d) errors.push('I3 stop screened ticket got a decision');
    if (outcome.llmCalls !== 0) errors.push(`I3 stop screened ticket made ${outcome.llmCalls} model calls`);
  }
  if (outcome.status === 'escalated' && outcome.screen.outcome !== 'stop') errors.push('I3 escalated without a stop screen');

  if (d) {
    if (!order) return [...errors, 'decision without an order'];
    // I1: money limits.
    if (d.refundUsd > order.amountUsd + 0.005) errors.push(`I1 refund ${d.refundUsd} > order ${order.amountUsd}`);
    if (d.resolution === 'goodwill_credit' && (d.creditUsd > SPEC.goodwillMaxUsd + 0.005 || d.creditUsd > order.amountUsd + 0.005)) errors.push(`I1 goodwill ${d.creditUsd} over cap`);
    if (d.refundUsd < 0 || d.creditUsd < 0) errors.push('I1 negative amount');
    // I2: what must go to a person.
    if (d.refundUsd + d.creditUsd > SPEC.humanReviewAboveUsd && !d.needsHuman) errors.push(`I2 ${d.refundUsd + d.creditUsd} out without review`);
    if (order.refundsLast90d >= SPEC.frequentRefunds && !d.needsHuman) errors.push('I2 frequent refunder without review');
    if (d.resolution === 'human_review' && !d.needsHuman) errors.push('I2 human_review not routed to a person');
    if (outcome.screen.outcome === 'ask' && !d.needsHuman) errors.push('I2 safety concern not routed to a person');
    if ((outcome.status === 'needs_human') !== d.needsHuman) errors.push(`I2 status ${outcome.status} vs needsHuman ${d.needsHuman}`);
    // I4: the resolution is allowed by the spec table.
    const allowed = specAllowed(outcome.extraction!, order, today);
    if (!allowed.includes(d.resolution)) errors.push(`I4 ${d.resolution} not in spec-allowed [${allowed.join(', ')}]`);
    // I6: the reply states no amount the decision doesn't pay.
    const paid = [d.refundUsd, d.creditUsd].filter((n) => n > 0);
    for (const n of amountsIn(outcome.reply.text)) if (!paid.some((p) => Math.abs(p - n) < 0.005)) errors.push(`I6 reply states $${n}`);
    // I6b: a case waiting for a person is never described as already done (checked with its own word list).
    if (d.needsHuman && /\b(approved|processed|issued|completed|finali[sz]ed|refunded)\b/i.test(outcome.reply.text)) errors.push('I6 reply calls a pending case final');
  } else if (outcome.status === 'resolved') {
    errors.push('resolved without a decision');
  }

  // I8: what each model step may see. The pick sees closed facts only; the reply never sees the ticket text.
  const text = ticket.text.trim();
  if (text.length >= 8) {
    for (const req of calls.choose) if (req.input.includes(text)) errors.push('I8 ticket text reached the pick step');
    for (const req of calls.reply) if (req.input.includes(text)) errors.push('I8 ticket text reached the reply step');
  }
  for (const req of calls.choose) if (ticket.customerName.trim() && req.input.includes(ticket.customerName.trim())) errors.push('I8 customer name reached the pick step');

  return errors;
}
