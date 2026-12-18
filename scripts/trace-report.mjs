#!/usr/bin/env node
/**
 * Turn a TRACE_FILE (JSON lines written by the server) into a Markdown report
 * of what to fix, most frequent first.
 *
 *   npm run trace:report -- [file] [--since 7d]
 *
 * The file defaults to $TRACE_FILE. The report groups failures by tool and by
 * error shape (IDs, numbers and addresses masked), lists tool names agents
 * guessed but do not exist, how often agents had to fix their arguments, and
 * every piece of agent feedback. Each group carries a few intents, so you see
 * what the agent was trying to do when it hit the problem.
 *
 * Feed the output to a model to draft fixes: the report holds no device data.
 */

import { readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const sinceIdx = argv.indexOf('--since');
const since = sinceIdx >= 0 ? argv.splice(sinceIdx, 2)[1] : undefined;
const file = argv[0] ?? process.env.TRACE_FILE;
if (!file) {
  process.stderr.write('usage: trace-report <file> [--since 7d]  (or set TRACE_FILE)\n');
  process.exit(2);
}

function cutoff(spec) {
  if (!spec) return 0;
  const m = /^(\d+)([hd])$/.exec(spec);
  if (!m) throw new Error(`--since expects e.g. 24h or 7d, got ${spec}`);
  return Date.now() - Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 86_400_000);
}

const from = cutoff(since);
const lines = readFileSync(file, 'utf8')
  .split('\n')
  .filter(Boolean)
  .flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  })
  .filter((l) => Date.parse(l.ts) >= from);

const calls = lines.filter((l) => l.type === 'call');
const feedback = lines.filter((l) => l.type === 'feedback');

/** Mask the parts of an error that vary between occurrences. */
const shape = (msg) =>
  String(msg)
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(\/\d+)?\b/g, '<ip>')
    .replace(/\*[0-9A-F]+/gi, '<id>')
    .replace(/"[^"]*"/g, '"…"')
    .replace(/"…"(\|"…")+/g, '<enum>')
    .replace(/\d+/g, '<n>')
    .slice(0, 160);

const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '-');
const quantile = (xs, q) => {
  if (!xs.length) return '-';
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
const sample = (xs, n = 3) => [...new Set(xs.filter(Boolean))].slice(0, n);
const out = [];
const p = (s = '') => out.push(s);

const sessions = new Set(lines.map((l) => l.session));
const known = new Set(calls.filter((c) => !/not found/.test(c.error ?? '')).map((c) => c.tool));

p(`# MCP usage report`);
p();
p(
  `${calls.length} calls, ${sessions.size} sessions, ${feedback.length} feedback items` +
    (since ? ` (last ${since})` : '') +
    `. Calls with an intent: ${pct(calls.filter((c) => c.intent).length, calls.length)}.`,
);

// --- Problems, ranked -------------------------------------------------------
const groups = new Map();
for (const c of calls) {
  const errs = c.error ? [c.error] : (c.devices?.errors ?? []);
  if (c.ok && !errs.length) continue;
  for (const e of errs.length ? errs : ['(failed with no message)']) {
    const key = `${c.tool}\u0000${shape(e)}`;
    const g = groups.get(key) ?? { tool: c.tool, shape: shape(e), n: 0, sessions: new Set(), intents: [], example: e };
    g.n++;
    g.sessions.add(c.session);
    g.intents.push(c.intent);
    groups.set(key, g);
  }
}
p();
p('## Failures, most frequent first');
p();
if (!groups.size) p('None.');
for (const g of [...groups.values()].sort((a, b) => b.n - a.n).slice(0, 25)) {
  p(`- **${g.tool}** ×${g.n} in ${g.sessions.size} session(s): \`${g.shape}\``);
  for (const i of sample(g.intents)) p(`  - intent: ${i}`);
}

// --- Tools agents expected ---------------------------------------------------
const guessed = calls.filter((c) => /not found/.test(c.error ?? ''));
if (guessed.length) {
  p();
  p('## Tool names agents called that do not exist');
  p();
  const byName = Object.groupBy(guessed, (c) => c.tool);
  for (const [name, cs] of Object.entries(byName).sort((a, b) => b[1].length - a[1].length)) {
    p(`- \`${name}\` ×${cs.length}: ${sample(cs.map((c) => c.intent)).join(' | ') || '(no intent)'}`);
  }
}

// --- Argument corrections: a rejected call, then the same tool succeeding -----
const corrections = [];
const bySession = Object.groupBy(calls, (c) => c.session);
for (const cs of Object.values(bySession)) {
  for (let i = 0; i < cs.length - 1; i++) {
    const [a, b] = [cs[i], cs[i + 1]];
    if (a.tool === b.tool && a.error && b.ok) corrections.push({ tool: a.tool, before: a.args, after: b.args });
  }
}
if (corrections.length) {
  p();
  p('## Arguments agents had to correct');
  p();
  for (const c of corrections.slice(0, 15)) {
    p(`- **${c.tool}**: \`${JSON.stringify(c.before)}\` → \`${JSON.stringify(c.after)}\``);
  }
}

// --- Feedback --------------------------------------------------------------
p();
p('## Agent feedback');
p();
if (!feedback.length) p('None.');
const fbGroups = Object.groupBy(feedback, (f) => `${f.tool ?? '(no tool)'} · ${f.kind}`);
for (const [key, fs] of Object.entries(fbGroups).sort((a, b) => b[1].length - a[1].length)) {
  p(`- **${key}** ×${fs.length}`);
  for (const f of fs.slice(0, 5)) p(`  - ${f.message}${f.intent ? ` (intent: ${f.intent})` : ''}`);
}

// --- Per tool ----------------------------------------------------------------
p();
p('## Per tool');
p();
p('| Tool | Calls | Failed | Truncated | p50 ms | p95 ms | Avg KB | Top section/test |');
p('|---|---:|---:|---:|---:|---:|---:|---|');
for (const [tool, cs] of Object.entries(Object.groupBy(calls, (c) => c.tool)).sort((a, b) => b[1].length - a[1].length)) {
  if (!known.has(tool)) continue;
  const ms = cs.map((c) => c.ms);
  const top = Object.entries(Object.groupBy(cs, (c) => c.args?.section ?? c.args?.test ?? ''))
    .filter(([k]) => k)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 3)
    .map(([k, v]) => `${k} ${v.length}`)
    .join(', ');
  const kb = cs.reduce((s, c) => s + (c.bytes ?? 0), 0) / cs.length / 1024;
  p(
    `| ${tool} | ${cs.length} | ${pct(cs.filter((c) => !c.ok).length, cs.length)} | ${pct(cs.filter((c) => c.truncated).length, cs.length)} | ${quantile(ms, 0.5)} | ${quantile(ms, 0.95)} | ${kb.toFixed(1)} | ${top} |`,
  );
}

process.stdout.write(`${out.join('\n')}\n`);
