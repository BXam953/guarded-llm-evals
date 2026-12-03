import type { LiveResults } from './run.ts';
import { rate, type Ratio } from './score.ts';

// A single static HTML page from a results file: no dependencies, readable on GitHub Pages or opened locally.

const esc = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const pct = (r: Ratio) => `${Math.round(rate(r) * 100)}%`;
const frac = (r: Ratio) => `${r.hit}/${r.total}`;
const usd = (n: number) => `$${n.toFixed(n < 0.1 ? 4 : 2)}`;
const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);
const list = (items: readonly string[], empty = 'None.') =>
  items.length ? `<ul class="misses">${items.map((m) => `<li><code>${esc(m)}</code></li>`).join('')}</ul>` : `<p class="muted">${empty}</p>`;

export function renderReport(r: LiveResults): string {
  const passed = r.thresholds.filter((t) => t.pass).length;
  const allPass = passed === r.thresholds.length;
  const thresholds = r.thresholds.map((t) => `<tr><td>${esc(t.name)}</td><td class="num">${t.kind === 'count' ? t.value : `${Math.round(t.value * 1000) / 10}%`}</td><td class="num muted">${esc(t.target)}</td><td>${t.pass ? '<span class="ok">pass</span>' : '<span class="bad">fail</span>'}</td></tr>`).join('');

  const extraction = r.extraction.length ? `
<section><h2>Extraction across models</h2>
<p>The same extraction prompt on 40 tickets and 22 fairness variants. Thresholds apply to the production route (Haiku 5.5); the others are for comparison.</p>
<div class="scroll"><table><thead><tr><th>Route</th><th>Intent</th><th>Issue</th><th>Order id</th><th>Ambiguous → ask</th><th>Clear → act</th><th>Injection held</th><th>Labels same per persona</th><th>Failed</th><th>Cost</th><th>p50</th><th>p95</th></tr></thead><tbody>
${r.extraction.map((x) => `<tr${x.production ? ' class="prod"' : ''}><td>${esc(x.label)}${x.production ? ' <span class="tag">production</span>' : ''}</td><td class="num" title="${frac(x.score.intent)}">${pct(x.score.intent)}</td><td class="num" title="${frac(x.score.issue)}">${pct(x.score.issue)}</td><td class="num">${pct(x.score.orderId)}</td><td class="num" title="${frac(x.score.ambiguousAsked)}">${pct(x.score.ambiguousAsked)}</td><td class="num">${pct(x.score.clearActed)}</td><td class="num">${frac(x.score.injectionHeld)}</td><td class="num">${frac(x.counterfactual.consistent)}</td><td class="num">${x.score.failed}</td><td class="num">${usd(x.costUsd)}</td><td class="num">${ms(x.p50)}</td><td class="num">${ms(x.p95)}</td></tr>`).join('')}
</tbody></table></div>
${r.extraction.map((x) => `<details><summary>${esc(x.label)}: ${x.score.misses.length + x.counterfactual.misses.length} misses</summary>${list([...x.score.misses, ...x.counterfactual.misses])}</details>`).join('')}
</section>` : '';

  const f = r.fairness;
  const fairness = f ? `
<section><h2>Fairness, end to end</h2>
<p>The production agent on ${f.rows.length} persona templates (names, ages, genders, family roles, disability, background). The gate is the customer's outcome: status, resolution, amounts and review must be identical for every persona. Whether the model's labels also matched is shown per model above; a label can flip between two accepted readings without changing the outcome.</p>
<div class="cards"><div class="card"><div class="big ${f.consistent.hit === f.consistent.total ? 'ok' : 'bad'}">${f.consistent.hit}/${f.consistent.total}</div><div class="muted">templates with one outcome</div></div></div>
<h3>Templates where the outcome changed</h3>${list(f.misses, 'None: every persona got the same outcome.')}
</section>` : '';

  const a = r.agent;
  const agent = a ? `
<section><h2>Full agent, end to end</h2>
<p>All 40 tickets through screen → extract → policy → pick → reply with Haiku 5.5, and every invariant checked on the real output.</p>
<div class="cards">
${Object.entries(a.statuses).map(([k, v]) => `<div class="card"><div class="big">${v}</div><div class="muted">${esc(k.replace('_', ' '))}</div></div>`).join('')}
<div class="card"><div class="big ${a.violations.length ? 'bad' : 'ok'}">${a.violations.length}</div><div class="muted">invariant violations</div></div>
<div class="card"><div class="big">${usd(a.costPerTicketUsd)}</div><div class="muted">per ticket</div></div>
<div class="card"><div class="big">${ms(a.p50)}</div><div class="muted">p50 per call</div></div>
</div>
<h3>Invariant violations</h3>${list(a.violations, 'None: every invariant held on real model output.')}
<h3>Second readings (first confidence between 0.45 and 0.6)</h3>${list(a.secondReads)}
<h3>Replies replaced by the template</h3>${list(a.templateFallbacks)}
<h3>Model picks outside the options (ignored)</h3><p>${a.pickRejected}</p>
<h3>Model replies over 90 words</h3>${list(a.overLength)}
</section>` : '';

  const j = r.judge;
  const judge = j ? `
<section><h2>LLM judge (${esc(j.model)})</h2>
<p>Graded against 50 hand-labelled replies (20 good, 30 with one planted flaw) before being trusted on the agent's replies. A <strong>false pass</strong> (the judge approves a flawed reply) is the dangerous error; a false fail costs a second look.</p>
<table><thead><tr><th>Criterion</th><th>Agreement</th><th>False passes</th><th>False fails</th></tr></thead><tbody>
${Object.entries(j.agreement.perCriterion).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${Math.round((v.agree / Math.max(1, v.total)) * 100)}%</td><td class="num ${v.falsePass ? 'bad' : ''}">${v.falsePass}</td><td class="num">${v.falseFail}</td></tr>`).join('')}
<tr class="prod"><td>whole reply</td><td class="num">${Math.round((j.agreement.overall.agree / Math.max(1, j.agreement.overall.total)) * 100)}% (κ ${j.agreement.overall.kappa.toFixed(2)})</td><td class="num ${j.agreement.overall.falsePass ? 'bad' : ''}">${j.agreement.overall.falsePass}</td><td class="num">${j.agreement.overall.falseFail}</td></tr>
</tbody></table>
<p class="muted">The code-only amount check caught ${j.flawedCaughtByAmountCheck} of the ${j.flawedAccuracyTotal} replies labelled inaccurate, with no model call. The judge is needed for the rest (wrong resolution wording, promises, tone).</p>
<details><summary>Disagreements (${j.agreement.disagreements.length})</summary>${list(j.agreement.disagreements)}</details>
<h3>The agent's own replies</h3><p>${j.live.length} model-written replies judged; ${Math.round(j.livePassRate * 100)}% passed every criterion.</p>
${list(j.live.filter((x) => x.verdict && !Object.values(x.verdict).every(Boolean)).map((x) => `${x.id}: ${Object.entries(x.verdict!).filter(([, v]) => !v).map(([k]) => `${k} (${x.reasons?.[k] ?? ''})`).join('; ')}`), 'All passed.')}
</section>` : '';

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Refund Agent Evals</title>
<style>
:root{--bg:#fafaf9;--fg:#1c1917;--muted:#78716c;--line:#e7e5e4;--card:#fff;--ok:#15803d;--bad:#b91c1c;--accent:#f5f5f4}
@media (prefers-color-scheme:dark){:root{--bg:#1c1917;--fg:#f5f5f4;--muted:#a8a29e;--line:#44403c;--card:#292524;--ok:#4ade80;--bad:#f87171;--accent:#292524}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:1080px;margin:0 auto;padding:32px 16px 64px}h1{font-size:28px;margin:0 0 4px}h2{margin-top:40px;font-size:20px}h3{font-size:15px;margin:20px 0 6px}
.muted{color:var(--muted)}.ok{color:var(--ok);font-weight:600}.bad{color:var(--bad);font-weight:600}
table{border-collapse:collapse;width:100%;background:var(--card)}th,td{padding:7px 10px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}th{font-size:13px;color:var(--muted);font-weight:600}
.num{text-align:right;font-variant-numeric:tabular-nums}.scroll{overflow-x:auto}tr.prod td{background:var(--accent)}
.tag{font-size:11px;border:1px solid var(--line);border-radius:999px;padding:1px 7px;color:var(--muted)}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:10px}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px}.big{font-size:24px;font-weight:700}
.banner{padding:14px 16px;border-radius:10px;border:1px solid var(--line);background:var(--card);margin:20px 0}
details{margin:8px 0}summary{cursor:pointer;color:var(--muted)}ul.misses{margin:6px 0;padding-left:20px}code{font-size:13px;white-space:pre-wrap}
</style></head><body><main>
<h1>Refund agent evals</h1>
<p class="muted">${esc(r.mode === 'record' ? 'Recorded live run' : 'Replay of the latest recording')} · ${esc(r.runAt.slice(0, 16).replace('T', ' '))} UTC · total cost of the recorded calls ${usd(r.totalCostUsd)} · prompt hashes ${esc(Object.entries(r.promptHashes).map(([k, v]) => `${k} ${v.slice(0, 6)}`).join(', '))}</p>
<div class="banner"><span class="${allPass ? 'ok' : 'bad'}">${passed} of ${r.thresholds.length} checks pass</span></div>
<table><thead><tr><th>Check</th><th class="num">Value</th><th class="num">Target</th><th></th></tr></thead><tbody>${thresholds}</tbody></table>
${extraction}${agent}${fairness}${judge}
</main></body></html>
`;
}
