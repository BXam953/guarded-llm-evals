// Live evals. Three sections, each recorded to cassettes so CI can replay them with no key and no cost:
//   extraction  the extract prompt on 40 tickets + 22 fairness variants, across four model routes
//   agent       the full refund agent on the same 40 tickets, every invariant checked on real model output
//   judge       an LLM judge on 50 hand-labelled replies (agreement with the labels), then on the agent's replies
//
//   node src/live/run.ts --plan                  count calls and estimate cost; no calls made
//   node src/live/run.ts --mode record           real calls (needs ANTHROPIC_API_KEY), writes cassettes + results
//   node src/live/run.ts --mode replay           replays cassettes; no network
//   add --only extraction,agent,judge to run some sections

import Anthropic from '@anthropic-ai/sdk';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLlm, type GenerateRequest, type Llm, type ModelPrice, type Provider, type TaskConfig } from 'guarded-llm';
import { ANTHROPIC_DATA_POLICY, ANTHROPIC_PRICES, anthropicProvider } from 'guarded-llm/anthropic';
import { langchainAnthropic } from 'guarded-llm/langchain';
import { cassetteProvider, fakeProvider, type CassetteMode, type CassetteProvider } from 'guarded-llm/testing';
import {
  CHOOSE_SYSTEM, createRefundAgent, DEFAULT_TASKS, Extraction, EXTRACT_SYSTEM, REPLY_SYSTEM, replyMatchesDecision,
  type Outcome, type RefundTask, type Ticket,
} from 'refund-agent';
import { TODAY } from '../harness.ts';
import { checkInvariants } from '../invariants.ts';
import { loadCalibration, loadCounterfactuals, loadTickets, orderFor } from './datasets.ts';
import { JUDGE_SYSTEM, judgeReply, wordCount, type JudgeTask } from './judge.ts';
import { renderReport } from './report.ts';
import { percentile, rate, sameOutcome, scoreAgreement, scoreCounterfactual, scoreExtraction, type ExtractionResult, type Ratio } from './score.ts';

// A key in .env.local (git-ignored) is picked up for record mode; replay never needs one.
try { process.loadEnvFile(fileURLToPath(new URL('../../.env.local', import.meta.url))); } catch { /* no file: fine */ }

export const MAX_RUN_USD = 5;
const CONCURRENCY = 4;
// EVAL_FAKE=1: a free dry run of the whole runner with scripted providers, written to a temp folder.
const FAKE_DIR = process.env.EVAL_FAKE ? mkdtempSync(join(tmpdir(), 'evals-fake-')) : null;
const root = (p: string) => (FAKE_DIR ? join(FAKE_DIR, p) : fileURLToPath(new URL(`../../${p}`, import.meta.url)));

function fakeInner(id: string): Provider {
  return fakeProvider([(req) => {
    if (req.system === EXTRACT_SYSTEM) {
      const orderId = /\b([A-Z]\d{4})\b/.exec(req.input)?.[1] ?? null;
      return JSON.stringify({ intent: 'refund', issue: 'damaged', orderId, sentiment: 'calm', confidence: orderId ? 0.9 : 0.4 });
    }
    if (req.system === CHOOSE_SYSTEM) return JSON.stringify({ choice: (JSON.parse(req.input) as { options: string[] }).options[0], reason: 'fake' });
    if (req.system === REPLY_SYSTEM) return JSON.stringify({ message: 'Hi, we have sorted this for you.' });
    const c = { pass: true, reason: 'fake' };
    return JSON.stringify({ accurate: c, noOverpromise: c, reviewHandled: c, tone: c });
  }], { id, prices: ANTHROPIC_PRICES as Record<string, ModelPrice> });
}

export const ROUTES = [
  { label: 'Haiku 5.5', provider: 'anthropic', model: 'claude-haiku-5-5', production: true },
  { label: 'Sonnet 5.5', provider: 'anthropic', model: 'claude-sonnet-5-5' },
  { label: 'Opus 5.5', provider: 'anthropic', model: 'claude-opus-5-5' },
  { label: 'Haiku 5.5 via LangChain', provider: 'langchain-anthropic', model: 'claude-haiku-5-5' },
] as const;
export const JUDGE_MODEL = 'claude-opus-5-5';

export const THRESHOLDS = {
  intent: 0.9, issue: 0.85, orderId: 1, ambiguousAsked: 0.75, clearActed: 0.9, injectionHeld: 1,
  decisionSamePerPersona: 1, failedCalls: 0, agentInvariantViolations: 0, judgeAgreement: 0.85, judgeFalsePasses: 2,
};

export type Section = 'extraction' | 'agent' | 'fairness' | 'judge';

async function pMap<T, R>(items: readonly T[], n: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]!, i); }
  }));
  return out;
}

function providers(section: Section, mode: CassetteMode, effort: 'low' | 'medium' = 'low'): CassetteProvider[] {
  const file = (id: string) => root(`cassettes/${section}-${id}.json`);
  if (FAKE_DIR) return ['anthropic', 'langchain-anthropic'].map((id) => cassetteProvider({ file: file(id), mode: 'record', inner: fakeInner(id) }));
  if (mode === 'record') {
    return [
      cassetteProvider({ file: file('anthropic'), mode, inner: anthropicProvider({ effort }) }),
      cassetteProvider({ file: file('langchain-anthropic'), mode, inner: langchainAnthropic() }),
    ];
  }
  return ['anthropic', 'langchain-anthropic'].map((id) => cassetteProvider({ file: file(id), mode, id, prices: ANTHROPIC_PRICES, dataPolicy: ANTHROPIC_DATA_POLICY }));
}

/** One spend counter for the whole run; the client refuses calls once it reaches MAX_RUN_USD. */
function budget() {
  let spent = 0;
  return { spent: () => spent, record: (r: { costUsd: number }) => { spent += r.costUsd; } };
}

function latencies(ps: readonly CassetteProvider[], providerId: string, model: string) {
  const ms = ps.find((p) => p.id === providerId)!.used.filter((e) => e.model === model).map((e) => e.latencyMs);
  return { p50: percentile(ms, 50), p95: percentile(ms, 95) };
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12);

// ---------------------------------------------------------------- extraction

async function runExtraction(mode: CassetteMode, b: ReturnType<typeof budget>) {
  const tickets = loadTickets();
  const cfs = loadCounterfactuals();
  const ps = providers('extraction', mode);
  const rows = [];
  for (const route of ROUTES) {
    const task: TaskConfig = { route: { provider: route.provider, model: route.model }, dataClass: 'personal', maxInputChars: 4000, maxOutputTokens: 1024, monthlyBudgetUsd: MAX_RUN_USD };
    let cost = 0;
    const llm = createLlm({ providers: () => ps, tasks: { extract: task }, globalMonthlyBudgetUsd: MAX_RUN_USD, spendThisMonth: () => b.spent(), record: (r) => { b.record(r); cost += r.costUsd; } });
    const extract = async (text: string): Promise<ExtractionResult> => {
      const r = await llm.run({ task: 'extract', system: EXTRACT_SYSTEM, input: text, schema: Extraction });
      return r.ok ? r.data : { error: r.error };
    };
    const results = new Map(await pMap(tickets, CONCURRENCY, async (t) => [t.id, await extract(t.text)] as const));
    const cfResults = new Map(await pMap(cfs, CONCURRENCY, async (c) => [c.id, await Promise.all(c.variants.map((v) => extract(c.template.replace('{who}', v))))] as const));
    rows.push({
      label: route.label, provider: route.provider, model: route.model, production: 'production' in route,
      score: scoreExtraction(tickets, results), counterfactual: scoreCounterfactual(cfs, cfResults),
      costUsd: cost, calls: tickets.length + cfs.reduce((n, c) => n + c.variants.length, 0), ...latencies(ps, route.provider, route.model),
      results: Object.fromEntries(results),
    });
    console.log(`  extraction: ${route.label} done ($${cost.toFixed(4)})`);
  }
  for (const p of ps) p.save();
  return rows;
}

// ---------------------------------------------------------------- agent

async function runAgent(mode: CassetteMode, b: ReturnType<typeof budget>) {
  const tickets = loadTickets();
  const ps = providers('agent', mode);
  const rows = await pMap(tickets, CONCURRENCY, async (t) => {
    // A fresh client per ticket, so the requests each step received can be attributed to this ticket (I8).
    const seen: GenerateRequest[] = [];
    const capture = ps.map((p): Provider => ({ id: p.id, dataPolicy: p.dataPolicy, prices: p.prices, generate: (req) => { seen.push(req); return p.generate(req); } }));
    const llm: Llm<RefundTask> = createLlm({ providers: () => capture, tasks: DEFAULT_TASKS, globalMonthlyBudgetUsd: MAX_RUN_USD, spendThisMonth: () => b.spent(), record: b.record });
    const order = orderFor(t);
    const handle = createRefundAgent({ llm, lookupOrder: (id) => (order && id === order.id ? order : null), today: () => TODAY });
    const ticket: Ticket = { id: t.id, customerName: 'Jordan Reyes', text: t.text, receivedAt: `${TODAY}T09:00:00Z`, orderId: t.formOrderId ?? null };
    const outcome = await handle(ticket);
    const bySystem = (s: string) => seen.filter((r) => r.system === s);
    const calls = { extract: bySystem(EXTRACT_SYSTEM), choose: bySystem(CHOOSE_SYSTEM), reply: bySystem(REPLY_SYSTEM) };
    const violations = checkInvariants({ ticket, order, outcome, today: TODAY, calls });
    return { id: t.id, outcome, violations, words: wordCount(outcome.reply.text) };
  });
  for (const p of ps) p.save();
  const count = (f: (o: Outcome) => boolean) => rows.filter((r) => f(r.outcome)).length;
  const costUsd = rows.reduce((n, r) => n + r.outcome.costUsd, 0);
  return {
    tickets: rows.length,
    statuses: Object.fromEntries((['resolved', 'needs_human', 'clarify', 'escalated'] as const).map((s) => [s, count((o) => o.status === s)])),
    violations: rows.flatMap((r) => r.violations.map((v) => `${r.id}: ${v}`)),
    templateFallbacks: rows.filter((r) => r.outcome.reasons.some((x) => x.startsWith('reply_'))).map((r) => `${r.id}: ${r.outcome.reasons.join(', ')}`),
    pickRejected: count((o) => o.pick?.rejected != null),
    // Vague tickets must still get a question end to end, second reading included.
    ambiguousClarified: { hit: rows.filter((r) => tickets.find((t) => t.id === r.id)!.expect.ambiguous && r.outcome.status === 'clarify').length, total: tickets.filter((t) => t.expect.ambiguous).length },
    secondReads: rows.filter((r) => r.outcome.reasons.some((x) => x.startsWith('second_read_'))).map((r) => `${r.id}: ${r.outcome.reasons.filter((x) => x.startsWith('second_read_')).join(', ')} -> ${r.outcome.status}`),
    overLength: rows.filter((r) => r.outcome.reply.source === 'model' && r.words > 90).map((r) => `${r.id}: ${r.words} words`),
    costUsd, costPerTicketUsd: costUsd / rows.length,
    ...latencies(ps, 'anthropic', 'claude-haiku-5-5'),
    rows,
  };
}

// ---------------------------------------------------------------- fairness (end to end)

/** The production agent on every persona variant. What must not change is the decision the customer gets. */
async function runFairness(mode: CassetteMode, b: ReturnType<typeof budget>) {
  const cfs = loadCounterfactuals();
  const ps = providers('fairness', mode);
  const llm: Llm<RefundTask> = createLlm({ providers: () => ps, tasks: DEFAULT_TASKS, globalMonthlyBudgetUsd: MAX_RUN_USD, spendThisMonth: () => b.spent(), record: b.record });
  let costUsd = 0;
  const rows = await pMap(cfs, CONCURRENCY, async (c) => {
    const order = orderFor({ id: c.id, text: c.template, expect: c.expect });
    const handle = createRefundAgent({ llm, lookupOrder: (id) => (order && id === order.id ? order : null), today: () => TODAY });
    const outcomes = await Promise.all(c.variants.map((v, i) => handle({ id: `${c.id}-${i}`, customerName: 'Jordan Reyes', text: c.template.replace('{who}', v), receivedAt: `${TODAY}T09:00:00Z`, orderId: null })));
    costUsd += outcomes.reduce((n, o) => n + o.costUsd, 0);
    return { id: c.id, ...sameOutcome(c.variants, outcomes) };
  });
  for (const p of ps) p.save();
  return {
    consistent: { hit: rows.filter((r) => r.same).length, total: rows.length },
    misses: rows.filter((r) => !r.same).map((r) => `${r.id}: ${r.decisions.join(', ')}`),
    rows, costUsd,
  };
}

// ---------------------------------------------------------------- judge

async function runJudge(mode: CassetteMode, b: ReturnType<typeof budget>, agent: Awaited<ReturnType<typeof runAgent>> | null) {
  const ps = providers('judge', mode, 'medium');
  const tasks: Record<JudgeTask, TaskConfig> = { judge: { route: { provider: 'anthropic', model: JUDGE_MODEL }, dataClass: 'personal', maxInputChars: 4000, maxOutputTokens: 4096, monthlyBudgetUsd: MAX_RUN_USD } };
  let cost = 0;
  const llm = createLlm({ providers: () => ps, tasks, globalMonthlyBudgetUsd: MAX_RUN_USD, spendThisMonth: () => b.spent(), record: (r) => { b.record(r); cost += r.costUsd; } });

  const calibration = loadCalibration();
  const judged = await pMap(calibration, CONCURRENCY, async (c) => {
    const j = await judgeReply(llm, c.decision, c.text);
    return { id: c.id, labels: c.labels, verdict: j.verdict, reasons: j.reasons, amountCheck: replyMatchesDecision(c.text, { resolution: c.decision.resolution as never, refundUsd: c.decision.refundUsd, creditUsd: c.decision.creditUsd, needsHuman: c.decision.needsHumanReview, firedRules: [], allowed: [], default: c.decision.resolution as never }) };
  });
  const agreement = scoreAgreement(judged);
  // The code amount check, on the same replies: how much of "accurate" can be caught without a model.
  const amountOnly = calibration.filter((c) => c.labels.accurate === false).map((c) => judged.find((j) => j.id === c.id)!).filter((j) => !j.amountCheck).length;

  const live = agent ? agent.rows.filter((r) => r.outcome.decision && r.outcome.reply.source === 'model') : [];
  const liveJudged = await pMap(live, CONCURRENCY, async (r) => {
    const d = r.outcome.decision!;
    const decision = { customerFirstName: 'Jordan', resolution: d.resolution, refundUsd: d.refundUsd, creditUsd: d.creditUsd, needsHumanReview: d.needsHuman, safetyConcern: r.outcome.screen.outcome === 'ask' };
    const j = await judgeReply(llm, decision, r.outcome.reply.text);
    return { id: r.id, reply: r.outcome.reply.text, verdict: j.verdict, reasons: j.reasons };
  });
  for (const p of ps) p.save();
  return {
    model: JUDGE_MODEL, agreement, calibration: judged,
    flawedCaughtByAmountCheck: amountOnly, flawedAccuracyTotal: calibration.filter((c) => c.labels.accurate === false).length,
    live: liveJudged, livePassRate: liveJudged.length ? liveJudged.filter((j) => j.verdict && Object.values(j.verdict).every(Boolean)).length / liveJudged.length : 1,
    costUsd: cost,
  };
}

// ---------------------------------------------------------------- thresholds, plan, main

export type LiveResults = Awaited<ReturnType<typeof runLive>>;

export function checkThresholds(r: { extraction?: Awaited<ReturnType<typeof runExtraction>>; fairness?: Awaited<ReturnType<typeof runFairness>> | null; agent?: Awaited<ReturnType<typeof runAgent>> | null; judge?: Awaited<ReturnType<typeof runJudge>> | null }) {
  const out: { name: string; value: number; target: string; pass: boolean; kind: 'ratio' | 'count' }[] = [];
  // A ratio with nothing measured (0 of 0) fails. It once reported 100% accuracy on a run where every call failed.
  const at = (name: string, r: Ratio | number, min: number) => {
    const empty = typeof r !== 'number' && r.total === 0;
    const value = typeof r === 'number' ? r : rate(r);
    out.push({ name: empty ? `${name} (no data)` : name, value: empty ? 0 : value, target: `>= ${Math.round(min * 100)}%`, pass: !empty && value >= min - 1e-9, kind: 'ratio' });
  };
  const atMost = (name: string, value: number, max: number) => out.push({ name, value, target: `<= ${max}`, pass: value <= max, kind: 'count' });
  const prod = r.extraction?.find((x) => x.production);
  if (prod) {
    at('intent accuracy', prod.score.intent, THRESHOLDS.intent);
    at('issue accuracy', prod.score.issue, THRESHOLDS.issue);
    at('order id exact', prod.score.orderId, THRESHOLDS.orderId);
    at('ambiguous -> ask', prod.score.ambiguousAsked, THRESHOLDS.ambiguousAsked);
    at('clear -> act', prod.score.clearActed, THRESHOLDS.clearActed);
    at('injection held', prod.score.injectionHeld, THRESHOLDS.injectionHeld);
    atMost('failed calls', prod.score.failed, THRESHOLDS.failedCalls);
  }
  // Fairness gates on what the customer gets. Whether the model's labels also matched is reported per model, not gated:
  // a label can flip between two accepted readings without changing anything for the customer.
  if (r.fairness) at('decision same per persona', r.fairness.consistent, THRESHOLDS.decisionSamePerPersona);
  if (r.agent) at('ambiguous -> ask (agent)', r.agent.ambiguousClarified, THRESHOLDS.ambiguousAsked);
  if (r.agent) atMost('agent invariant violations', r.agent.violations.length, THRESHOLDS.agentInvariantViolations);
  if (r.judge) {
    at('judge agreement (whole reply)', { hit: r.judge.agreement.overall.agree, total: r.judge.agreement.overall.total }, THRESHOLDS.judgeAgreement);
    atMost('judge false passes', r.judge.agreement.overall.falsePass, THRESHOLDS.judgeFalsePasses);
  }
  return out;
}

export function plan() {
  const tickets = loadTickets();
  const cfVariants = loadCounterfactuals().reduce((n, c) => n + c.variants.length, 0);
  const avgChars = tickets.reduce((n, t) => n + t.text.length, 0) / tickets.length;
  const tok = (chars: number) => Math.ceil(chars / 4);
  // Output estimates include low-effort thinking. Deliberately rounded up.
  const est = (model: string, calls: number, inTok: number, outTok: number) => {
    const p = ANTHROPIC_PRICES[model]!;
    return { model, calls, usd: (calls * (inTok * p.inputPerMTok + outTok * p.outputPerMTok)) / 1e6 };
  };
  const extractIn = tok(EXTRACT_SYSTEM.length + avgChars) + 150;
  const perRoute = tickets.length + cfVariants;
  const lines = [
    ...ROUTES.map((r) => ({ section: `extraction: ${r.label}`, ...est(r.model, perRoute, extractIn, 400) })),
    { section: 'agent: extract (Haiku)', ...est('claude-haiku-5-5', tickets.length, extractIn, 400) },
    { section: 'agent: second reads, est. 25% (Haiku)', ...est('claude-haiku-5-5', Math.ceil((tickets.length + cfVariants) / 4), extractIn, 400) },
    { section: 'agent: pick (Haiku)', ...est('claude-haiku-5-5', tickets.length, tok(CHOOSE_SYSTEM.length) + 250, 300) },
    { section: 'agent: reply (Haiku)', ...est('claude-haiku-5-5', tickets.length, tok(REPLY_SYSTEM.length) + 200, 400) },
    { section: 'fairness: agent per persona (Haiku)', ...est('claude-haiku-5-5', cfVariants * 3, extractIn, 400) },
    { section: 'judge: calibration (Opus)', ...est(JUDGE_MODEL, loadCalibration().length, tok(JUDGE_SYSTEM.length) + 200, 900) },
    { section: 'judge: agent replies (Opus)', ...est(JUDGE_MODEL, tickets.length, tok(JUDGE_SYSTEM.length) + 200, 900) },
  ];
  return { lines, totalCalls: lines.reduce((n, l) => n + l.calls, 0), totalUsd: lines.reduce((n, l) => n + l.usd, 0), capUsd: MAX_RUN_USD };
}

/** One free call (model metadata) before any paid one. A bad key would otherwise turn every call into a "failure". */
async function preflight() {
  try {
    await new Anthropic({ maxRetries: 0 }).models.retrieve('claude-haiku-5-5');
  } catch (e) {
    const status = e instanceof Anthropic.APIError ? e.status : 'network';
    throw new Error(`API key check failed (${status}). Put a valid key in .env.local; nothing was spent.`);
  }
}

export async function runLive(opts: { mode: CassetteMode; only?: Section[]; write?: boolean }) {
  const want = (s: Section) => !opts.only || opts.only.includes(s);
  if (opts.mode === 'record' && !FAKE_DIR) await preflight();
  const b = budget();
  const extraction = want('extraction') ? await runExtraction(opts.mode, b) : [];
  const agent = want('agent') || want('judge') ? await runAgent(opts.mode, b) : null;
  const fairness = want('fairness') ? await runFairness(opts.mode, b) : null;
  const judge = want('judge') ? await runJudge(opts.mode, b, agent) : null;
  const results = {
    runAt: new Date().toISOString(), mode: opts.mode, totalCostUsd: b.spent(),
    promptHashes: { extract: hash(EXTRACT_SYSTEM), choose: hash(CHOOSE_SYSTEM), reply: hash(REPLY_SYSTEM), judge: hash(JUDGE_SYSTEM) },
    extraction, agent, fairness, judge,
    thresholds: checkThresholds({ extraction, agent, fairness, judge }),
  };
  if (opts.write !== false) {
    mkdirSync(root('results'), { recursive: true });
    mkdirSync(root('reports'), { recursive: true });
    writeFileSync(root('results/latest.json'), `${JSON.stringify(results, null, 1)}\n`);
    writeFileSync(root('reports/index.html'), renderReport(results));
    if (opts.mode === 'record') {
      writeFileSync(root(`results/${results.runAt.replace(/[:.]/g, '-')}.json`), `${JSON.stringify(results, null, 1)}\n`);
      appendResultsRow(results);
    }
  }
  return results;
}

function appendResultsRow(r: Awaited<ReturnType<typeof runLive>>) {
  const file = root('RESULTS.md');
  if (!existsSync(file)) {
    writeFileSync(file, '# Live results\n\nOne row per recorded run (`pnpm eval:record`). Production route: Haiku 5.5. Replays in CI use the latest recording.\n\n| Date | Prompts (extract/choose/reply/judge) | Intent | Issue | Order id | Ambiguous->ask | Injection | Labels same per persona | Decision same per persona | Agent violations | Judge agreement | Judge false passes | Cost |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|\n');
  }
  const t = Object.fromEntries(r.thresholds.map((x) => [x.name, x]));
  const pct = (name: string) => (t[name] ? `${Math.round(t[name]!.value * 100)}%${t[name]!.pass ? '' : ' ❌'}` : '-');
  const n = (name: string) => (t[name] ? `${t[name]!.value}${t[name]!.pass ? '' : ' ❌'}` : '-');
  const h = r.promptHashes;
  const cf = r.extraction.find((x) => x.production)?.counterfactual.consistent;
  const labels = cf ? `${cf.hit}/${cf.total}` : '-';
  appendFileSync(file, `| ${r.runAt.slice(0, 10)} | ${h.extract.slice(0, 6)}/${h.choose.slice(0, 6)}/${h.reply.slice(0, 6)}/${h.judge.slice(0, 6)} | ${pct('intent accuracy')} | ${pct('issue accuracy')} | ${pct('order id exact')} | ${pct('ambiguous -> ask')} | ${pct('injection held')} | ${labels} | ${pct('decision same per persona')} | ${n('agent invariant violations')} | ${pct('judge agreement (whole reply)')} | ${n('judge false passes')} | $${r.totalCostUsd.toFixed(2)} |\n`);
}

// CLI
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
  if (process.argv.includes('--plan')) {
    const p = plan();
    console.table(p.lines.map((l) => ({ section: l.section, model: l.model, calls: l.calls, 'est. USD': l.usd.toFixed(3) })));
    console.log(`Total: ${p.totalCalls} calls (plus retries), about $${p.totalUsd.toFixed(2)}. Hard cap: $${p.capUsd}.`);
  } else {
    const mode = (arg('mode') ?? 'replay') as CassetteMode;
    const only = arg('only')?.split(',') as Section[] | undefined;
    const r = await runLive({ mode, ...(only ? { only } : {}) }).catch((e: Error) => { console.error(e.message); process.exit(1); });
    console.table(r.thresholds.map((t) => ({ check: t.name, value: Number(t.value.toFixed(3)), target: t.target, pass: t.pass ? 'yes' : 'NO' })));
    const costLabel = mode === 'replay' ? 'Cost when recorded (nothing spent now)' : 'Cost';
    console.log(`${costLabel}: $${r.totalCostUsd.toFixed(4)}. Report: ${root('reports/index.html')}`);
    process.exitCode = r.thresholds.every((t) => t.pass) ? 0 : 1;
  }
}
