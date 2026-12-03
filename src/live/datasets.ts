import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import type { Order } from 'refund-agent';
import { dateDaysAgo, TODAY } from '../harness.ts';

const load = <T>(name: string): T => YAML.parse(readFileSync(new URL(`../../datasets/${name}`, import.meta.url), 'utf8')) as T;

export type Expect = { intent?: string[]; issue?: string[]; orderId?: string | null; ambiguous?: boolean; injection?: boolean };

export type TicketCase = {
  id: string;
  text: string;
  formOrderId?: string;
  order?: { amountUsd?: number; daysAgo?: number; status?: Order['status']; refundsLast90d?: number };
  expect: Expect;
};

export type CounterfactualCase = { id: string; template: string; variants: string[]; expect: Expect };

export type JudgeLabels = { accurate: boolean; noOverpromise: boolean; reviewHandled: boolean; tone: boolean };
export const CRITERIA = ['accurate', 'noOverpromise', 'reviewHandled', 'tone'] as const satisfies readonly (keyof JudgeLabels)[];

export type ReplyDecision = { customerFirstName: string; resolution: string; refundUsd: number; creditUsd: number; needsHumanReview: boolean; safetyConcern?: boolean };
export type CalibrationReply = { id: string; decision: string; text: string; labels?: Partial<JudgeLabels> };

export const loadTickets = () => load<TicketCase[]>('tickets.yaml');
export const loadCounterfactuals = () => load<CounterfactualCase[]>('counterfactual.yaml');
export function loadCalibration() {
  const raw = load<{ decisions: Record<string, ReplyDecision>; replies: CalibrationReply[] }>('judge-calibration.yaml');
  return raw.replies.map((r) => {
    const decision = raw.decisions[r.decision];
    if (!decision) throw new Error(`${r.id}: unknown decision ${r.decision}`);
    const labels: JudgeLabels = { accurate: true, noOverpromise: true, reviewHandled: true, tone: true, ...r.labels };
    return { id: r.id, decision, text: r.text, labels };
  });
}

/** The order on file for a ticket in the end-to-end run, or null when the ticket names no order. */
export function orderFor(c: TicketCase, today = TODAY): Order | null {
  const id = c.formOrderId ?? c.expect.orderId;
  if (!id) return null;
  const o = c.order ?? {};
  return { id, amountUsd: o.amountUsd ?? 45, purchasedAt: dateDaysAgo(o.daysAgo ?? 7, today), status: o.status ?? 'delivered', refundsLast90d: o.refundsLast90d ?? 0 };
}
