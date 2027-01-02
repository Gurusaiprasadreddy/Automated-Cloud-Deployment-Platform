// Acts as steady visitors of a deployed sample app and reports what they experienced. See docs/CI.md.
//   TARGET_URL=http://... MINUTES=10 node scripts/visitor-test.mjs
import { appendFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const CONTROL = 'http://example.com/'; // fails too when the problem is this computer's connection
const TIMEOUT_MS = 5000;

/** Only our own load balancers, or this computer: the test must not be usable against other people's sites. */
export function targetUrl(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  const allowed = url?.protocol === 'http:' && (url.hostname.endsWith('.elb.amazonaws.com') || url.hostname === '127.0.0.1');
  if (!allowed) throw new Error('The address must look like http://NAME.REGION.elb.amazonaws.com');
  return new URL('/api/version', url).href;
}

export async function visit(url, { durationMs, newEveryMs = 100, keptEveryMs = 250, controlEveryMs = 2000, control = CONTROL }) {
  const samples = []; // { at, kind, ok, status, ms, commit, error }, in the order they were sent
  const open = new Set();
  const send = (kind, address, headers) => {
    const sample = { at: Date.now(), kind, ok: false };
    samples.push(sample);
    const request = fetch(address, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'manual', headers })
      .then(async (res) => {
        const body = await res.text();
        sample.status = res.status;
        if (kind !== 'control' && res.status === 200) sample.commit = String(JSON.parse(body).commit).replace(/\W/g, '').slice(0, 7);
        sample.ok = res.status === 200;
      })
      .catch((err) => { sample.error = err.cause?.code ?? err.name; })
      .finally(() => {
        sample.ms = Date.now() - sample.at;
        open.delete(request);
      });
    open.add(request);
  };
  const timers = [
    setInterval(send, newEveryMs, 'new', url, { Connection: 'close' }), // a new visitor each time
    setInterval(send, keptEveryMs, 'kept', url), // visitors whose connection stays open
    setInterval(send, controlEveryMs, 'control', control, { Connection: 'close' }),
  ];
  await new Promise((resolve) => setTimeout(resolve, durationMs));
  timers.forEach(clearInterval);
  await Promise.all(open);
  return samples;
}

/** From the first failed request to the next one that worked. */
function longestOutage(samples) {
  let longest = 0;
  let since = null;
  for (const { at, ok, ms } of samples) {
    if (!ok) since ??= at;
    if (since !== null) longest = Math.max(longest, ok ? at - since : at + ms - since);
    if (ok) since = null;
  }
  return longest;
}

export function summarise(samples) {
  const groups = Object.fromEntries(['new', 'kept', 'control'].map((kind) => {
    const all = samples.filter((s) => s.kind === kind);
    const times = all.filter((s) => s.ok).map((s) => s.ms).sort((a, b) => a - b);
    const reasons = {};
    for (const s of all) if (!s.ok) reasons[s.error ?? `HTTP ${s.status}`] = (reasons[s.error ?? `HTTP ${s.status}`] ?? 0) + 1;
    return [kind, {
      requests: all.length, failed: all.filter((s) => !s.ok).length, reasons, longestOutageMs: longestOutage(all),
      medianMs: times[Math.floor((times.length - 1) / 2)] ?? null, p95Ms: times[Math.ceil(times.length * 0.95) - 1] ?? null,
    }];
  }));

  // One entry each time visitors start to get another version.
  const answers = samples.filter((s) => s.commit);
  const versions = [];
  for (const [i, s] of answers.entries()) {
    const current = versions.at(-1);
    if (current?.commit === s.commit) continue;
    // During a switch the old version still answers for a while, and then the new one again. After a rollback the new one does not return.
    const returns = () => answers.slice(i + 1).some((a) => a.commit === current.commit && a.at - s.at < 60_000);
    if (versions.at(-2)?.commit === s.commit && s.at - current.from < 60_000 && returns()) {
      versions.at(-1).oldAnsweredForMs = s.at - versions.at(-1).from;
      continue;
    }
    versions.push({ commit: s.commit, from: s.at, oldAnsweredForMs: 0 });
  }

  // Failures less than five seconds apart belong to one outage. Shows which release caused which failures.
  const outages = [];
  for (const s of samples) {
    if (s.ok || s.kind === 'control') continue;
    const last = outages.at(-1);
    if (last && s.at - last.to < 5000) Object.assign(last, { to: s.at, failed: last.failed + 1 });
    else outages.push({ from: s.at, to: s.at, failed: 1 });
  }
  return { groups, versions, outages };
}

const time = (ms) => new Date(ms).toISOString().slice(11, 23);

export function report({ groups, versions, outages }) {
  const row = (name, g) => `| ${name} | ${g.requests} | ${g.failed} | ${(g.longestOutageMs / 1000).toFixed(1)} s | ${g.medianMs ?? '-'} ms | ${g.p95Ms ?? '-'} ms | ${Object.entries(g.reasons).map(([r, n]) => `${r} x${n}`).join(', ') || '-'} |`;
  return [
    '## Visitor test', '',
    '| Requests | Sent | Failed | Longest outage | Median | 95th percentile | Reasons |', '|---|---|---|---|---|---|---|',
    row('New visitors', groups.new), row('Open connections', groups.kept), row('Control: example.com', groups.control), '',
    ...(groups.control.failed ? ['**The control site failed too.** Some failures may come from the network of this test, not from the app.', ''] : []),
    '| Version | First answer (UTC) | Old version still answered for |', '|---|---|---|',
    ...versions.map((v, i) => `| \`${v.commit}\` | ${time(v.from)} | ${i ? `${(v.oldAnsweredForMs / 1000).toFixed(1)} s` : '-'} |`), '',
    ...(outages.length ? ['| Failures from (UTC) | To | Failed requests |', '|---|---|---|',
      ...outages.slice(0, 60).map((o) => `| ${time(o.from)} | ${time(o.to)} | ${o.failed} |`), ''] : []),
  ].join('\n');
}

/** GitHub cuts a note after 4096 characters and shows at most 10, so a long report is spread over several. */
export function notes(text, size = 3500) {
  const parts = [''];
  for (const line of text.split('\n')) {
    if (parts.at(-1).length + line.length > size) parts.push('');
    parts[parts.length - 1] += `${line}\n`;
  }
  return parts.slice(0, 10);
}

async function main() {
  const url = targetUrl(process.env.TARGET_URL);
  const minutes = Number(process.env.MINUTES);
  if (!(minutes > 0 && minutes <= 150)) throw new Error('Choose between 1 and 150 minutes');
  const first = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((err) => ({ status: err.cause?.code ?? err.name }));
  if (first.status !== 200) throw new Error(`The app does not answer (${first.status}). Is it switched on?`);

  console.log(`Sending requests for ${minutes} minutes. Start the releases now.`);
  const samples = await visit(url, { durationMs: minutes * 60_000 });
  const text = report(summarise(samples));
  // Also as a note on the run page, which can be read without signing in.
  if (process.env.GITHUB_ACTIONS) for (const note of notes(text)) console.log(`::notice title=Visitor test::${note.replaceAll('%', '%25').replaceAll('\n', '%0A')}`);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  writeFileSync('visitor-test.csv', ['time,kind,ok,status,ms,commit,error',
    ...samples.map((s) => [new Date(s.at).toISOString(), s.kind, s.ok, s.status, s.ms, s.commit, s.error].join()), ''].join('\n'));
}

// Failed requests are a result, not an error: the run only fails when the test itself could not be done.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((err) => {
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}${err.message}`);
    process.exitCode = 1;
  });
}
