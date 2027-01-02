import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { notes, report, summarise, targetUrl, visit } from '../../scripts/visitor-test.mjs';

test('the visitor test only accepts our kind of address', () => {
  assert.equal(targetUrl('http://x-1.ap-south-1.elb.amazonaws.com'), 'http://x-1.ap-south-1.elb.amazonaws.com/api/version');
  for (const bad of ['', undefined, 'https://github.com', 'http://elb.amazonaws.com.evil.test', 'file:///etc/passwd']) assert.throws(() => targetUrl(bad), /must look like/);
});

test('the visitor test counts failures exactly and notices the switch', async (t) => {
  const started = Date.now();
  const sent = { ok: 0, failed: 0 };
  const server = createServer((req, res) => {
    if (req.url === '/control') return res.end('ok');
    const age = Date.now() - started;
    if (age > 400 && age < 600) {
      sent.failed++;
      if (sent.failed % 2) return req.socket.destroy();
      res.statusCode = 503;
      return res.end('down');
    }
    sent.ok++;
    res.end(JSON.stringify({ commit: age < 900 ? 'aaaaaaaaaa' : 'bbbbbbbbbb' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const samples = await visit(targetUrl(base), { durationMs: 1300, newEveryMs: 20, keptEveryMs: 50, controlEveryMs: 100, control: `${base}/control` });
  const result = summarise(samples);
  const { new: fresh, kept, control } = result.groups;

  assert.equal(fresh.requests + kept.requests, sent.ok + sent.failed);
  assert.equal(fresh.failed + kept.failed, sent.failed);
  assert.ok(fresh.failed > 2 && fresh.longestOutageMs >= 120 && fresh.longestOutageMs < 400, `outage ${fresh.longestOutageMs}`);
  assert.equal(control.failed, 0);
  assert.deepEqual(result.versions.map((v) => v.commit), ['aaaaaaa', 'bbbbbbb']);
  assert.equal(result.outages.length, 1);
  assert.equal(result.outages[0].failed, sent.failed);
  assert.match(report(result), /\| Failures from/);
  assert.match(report(result), /\| New visitors \| \d+ \| \d+ \|/);
});

test('a long report is spread over notes without losing a line', () => {
  const text = Array.from({ length: 200 }, (_, i) => `| line ${i} | ${'x'.repeat(60)} |`).join('\n');
  const parts = notes(text);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 3600));
  assert.equal(parts.join(''), `${text}\n`);
});

test('the visitor test separates a slow switch from a second release', () => {
  const answer = (at, commit) => ({ at, kind: 'new', ok: true, ms: 1, status: 200, commit });
  const { versions } = summarise([
    answer(0, 'a'), answer(100_000, 'b'), answer(105_000, 'a'), answer(128_000, 'a'), answer(129_000, 'b'), // old one seen for 28 s
    answer(400_000, 'a'), answer(401_000, 'a'), // released again
  ]);
  assert.deepEqual(versions.map((v) => [v.commit, v.oldAnsweredForMs]), [['a', 0], ['b', 28_000], ['a', 0]]);

  const crashed = summarise([answer(0, 'a'), answer(100_000, 'b'), answer(100_500, 'a'), answer(101_000, 'b'), answer(130_000, 'b'), answer(150_000, 'a'), answer(151_000, 'a')]);
  assert.deepEqual(crashed.versions.map((v) => [v.commit, v.from, v.oldAnsweredForMs]), [['a', 0, 0], ['b', 100_000, 500], ['a', 150_000, 0]], 'a quick rollback');
});
