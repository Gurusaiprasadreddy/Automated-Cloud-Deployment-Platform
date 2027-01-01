import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { load, plan, report } from '../../scripts/load-test.mjs';

test('the high-traffic test keeps its rate and counts every failure', async (t) => {
  let seen = 0;
  let broken = 0;
  const server = createServer((req, res) => {
    seen++;
    if (seen % 10 === 0) {
      broken++;
      if (broken % 2) return req.socket.destroy();
      res.statusCode = 503;
    }
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const rows = await load(`http://127.0.0.1:${server.address().port}/`, plan(200, 1), { minuteMs: 300 });
  assert.deepEqual(rows.map((r) => r.sent), [6, 30, 30, 60, 6], 'every planned request is sent');
  const failures = rows.flatMap((r) => Object.values(r.reasons)).reduce((a, b) => a + b, 0);
  const worked = rows.reduce((n, r) => n + r.times.length, 0);
  assert.equal(seen, 132);
  assert.equal(failures, broken);
  assert.equal(worked + failures, seen);
  assert.match(report(rows), new RegExp(`132 requests, ${broken} failed`));
});
