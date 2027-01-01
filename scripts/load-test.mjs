// Raises the request rate in steps and reports how the deployed sample app copes. See docs/CI.md.
//   TARGET_URL=http://... RATE=300 MINUTES=15 node scripts/load-test.mjs
import { appendFileSync } from 'node:fs';
import { Agent, get } from 'node:http';
import { pathToFileURL } from 'node:url';
import { targetUrl } from './visitor-test.mjs';

const TIMEOUT_MS = 5000;
const MAX_OPEN = 2000; // requests waiting for an answer; protects this computer when the app stops answering
const TICK_MS = 20;

/** One quiet minute before, full load for the time given, and one quiet minute after. */
export const plan = (rate, minutes) => [
  { name: 'Quiet', rate: Math.ceil(rate / 10), minutes: 1 },
  { name: 'Half load', rate: Math.ceil(rate / 2), minutes: 2 },
  { name: 'Full load', rate, minutes },
  { name: 'Quiet', rate: Math.ceil(rate / 10), minutes: 1 },
];

/** Sends at the planned rate whether or not earlier requests were answered, as real visitors do. */
export async function load(url, steps, { minuteMs = 60_000 } = {}) {
  const agent = new Agent({ keepAlive: true, maxSockets: MAX_OPEN });
  const rows = []; // one for each minute
  const open = new Set();
  const send = (row) => {
    row.sent++;
    if (open.size >= MAX_OPEN) {
      row.notSent++;
      return;
    }
    const started = performance.now();
    const request = new Promise((resolve) => {
      const finish = (reason) => {
        if (reason) row.reasons[reason] = (row.reasons[reason] ?? 0) + 1;
        else row.times.push(performance.now() - started);
        resolve();
      };
      const req = get(url, { agent, signal: AbortSignal.timeout(TIMEOUT_MS) }, (res) => {
        res.resume();
        res.on('end', () => finish(res.statusCode === 200 ? null : `HTTP ${res.statusCode}`));
        res.on('error', (err) => finish(err.code ?? err.name));
      });
      req.on('error', (err) => finish(err.name === 'AbortError' || err.name === 'TimeoutError' ? 'timeout' : err.code ?? err.name));
    }).finally(() => open.delete(request));
    open.add(request);
  };
  for (const step of steps) {
    for (let minute = 0; minute < step.minutes; minute++) {
      const row = { at: Date.now(), name: step.name, rate: step.rate, sent: 0, notSent: 0, reasons: {}, times: [] };
      rows.push(row);
      const total = Math.round(step.rate * minuteMs / 1000);
      await new Promise((resolve) => {
        const timer = setInterval(() => {
          const due = Math.min(total, Math.floor((Date.now() - row.at) / 1000 * step.rate));
          while (row.sent < due) send(row);
          if (Date.now() - row.at < minuteMs) return;
          while (row.sent < total) send(row);
          clearInterval(timer);
          resolve();
        }, TICK_MS);
      });
    }
  }
  await Promise.all(open);
  agent.destroy();
  return rows;
}

const percentile = (times, p) => times[Math.max(0, Math.ceil(times.length * p) - 1)];
const ms = (value) => (value === undefined ? '-' : `${Math.round(value)} ms`);

export function report(rows) {
  const line = (r) => {
    const times = r.times.sort((a, b) => a - b);
    const reasons = Object.entries({ ...r.reasons, ...(r.notSent && { 'not sent, too many waiting': r.notSent }) });
    return `| ${new Date(r.at).toISOString().slice(11, 19)} | ${r.name} | ${r.rate} | ${r.sent} | ${r.sent - times.length} | ${ms(percentile(times, 0.5))} | ${ms(percentile(times, 0.95))} | ${reasons.map(([k, n]) => `${k} x${n}`).join(', ') || '-'} |`;
  };
  const sent = rows.reduce((n, r) => n + r.sent, 0);
  const failed = rows.reduce((n, r) => n + r.sent - r.times.length, 0);
  return [
    '## High-traffic test', '', `${sent} requests, ${failed} failed.`, '',
    '| Minute from (UTC) | Step | Requests a second | Sent | Failed | Median | 95th percentile | Reasons |', '|---|---|---|---|---|---|---|---|',
    ...rows.map(line), '',
  ].join('\n');
}

async function main() {
  const url = targetUrl(process.env.TARGET_URL);
  const rate = Number(process.env.RATE);
  const minutes = Number(process.env.MINUTES);
  if (!(Number.isInteger(rate) && rate >= 10 && rate <= 1000)) throw new Error('Choose between 10 and 1000 requests a second');
  if (!(Number.isInteger(minutes) && minutes >= 1 && minutes <= 20)) throw new Error('Choose between 1 and 20 whole minutes');
  const first = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((err) => ({ status: err.cause?.code ?? err.name }));
  if (first.status !== 200) throw new Error(`The app does not answer (${first.status}). Is it switched on?`);

  const steps = plan(rate, minutes);
  console.log(`Running for ${steps.reduce((n, s) => n + s.minutes, 0)} minutes, up to ${rate} requests a second.`);
  const text = report(await load(url, steps));
  // Also as a note on the run page, which can be read without signing in.
  if (process.env.GITHUB_ACTIONS) console.log(`::notice title=High-traffic test::${text.replaceAll('%', '%25').replaceAll('\n', '%0A')}`);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
}

// Failed requests are a result, not an error: the run only fails when the test itself could not be done.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((err) => {
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}${err.message}`);
    process.exitCode = 1;
  });
}
