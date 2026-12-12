import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { resolveSandboxRef } from '../src/traces.mjs';

const CLI = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
const BOX_A = `rtp-${'a'.repeat(32)}`;
const BOX_B = `rtp-${'b'.repeat(32)}`;
const CONTAINER = 'c'.repeat(64);
const SECRET = 'sk-proj-1234567890abcdef1234567890abcdef';

const runCli = (home, args) => {
  const res = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' },
  });
  assert.ifError(res.error);
  return res;
};

function makeFixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-traces-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'sandboxes.json'), JSON.stringify({
    [BOX_A]: { name: 'my-app', root: '/tmp/my-app', created: '2026-12-01T00:00:00Z' },
    [BOX_B]: { name: 'other-box', root: '/tmp/other', created: '2026-12-02T00:00:00Z' },
  }));

  const store = openEvidenceStore(join(home, 'evidence.db'), { redaction: { enabled: false } });
  try {
    let clock = 1_796_000_000_000;
    const mk = (id, session, input, output, cost = 0.002) => ({
      event_type: 'model.exchange', span_id: id, trace_id: id, session_id: session,
      session_started_at: new Date(1_796_000_000_000).toISOString(),
      provider: 'anthropic', route: '/v1/messages', method: 'POST',
      timestamp: new Date((clock += 5000)).toISOString(),
      completed_at: new Date(clock + 400).toISOString(),
      metrics: { cost },
      request: { headers: {}, bytes: 10, sha256: `req-${id}`, payload: { model: 'claude-sonnet-4-5', tools: [], input } },
      response: { status: 200, headers: {}, bytes: 20, sha256: `res-${id}`, payload: { output } },
    });

    // Turn 1 in my-app: failing command + secret in prompt (stored unredacted to test CLI redaction pass)
    const p1 = { role: 'user', type: 'message', content: `Fix tests with token ${SECRET}` };
    const c1 = { type: 'function_call', call_id: 'call_fail', name: 'Bash', arguments: '{"command":"npm test"}' };
    const r1 = { type: 'function_call_output', call_id: 'call_fail', output: "Wall time: 0.4 seconds\nProcess exited with code 1\nOutput:\nError: Cannot find module './missing.js'" };
    store.recordExchange(mk('ex1', BOX_A, [p1], [c1], 0.003));
    store.recordExchange(mk('ex2', BOX_A, [p1, c1, r1], [{ type: 'message', content: [{ type: 'output_text', text: 'Failed.' }] }], 0.002));

    // Turn 2 in my-app: reported ok, observed failed mismatch
    const p2 = { role: 'user', type: 'message', content: 'Run lint check on src/app.js' };
    const c2 = { type: 'function_call', call_id: 'call_mis', name: 'Bash', arguments: '{"command":"npm run lint src/app.js"}' };
    const r2 = { type: 'function_call_output', call_id: 'call_mis', output: 'Process exited with code 0\nAll clean!' };
    store.recordExchange(mk('ex3', BOX_A, [p2], [c2], 0.001));
    store.recordExchange(mk('ex4', BOX_A, [p2, c2, r2], [{ type: 'message', content: [{ type: 'output_text', text: 'Lint passed.' }] }], 0.001));
    const callRow = store.db.prepare('SELECT id FROM agent_tool_calls WHERE external_call_id = ?').get('call_mis');
    const started = store.recordProcessStart({
      containerId: CONTAINER, projectId: BOX_A, startedMs: clock,
      raw: { event_id: 1, kind: 'exec_succeeded', pid: 42, process_start_ns: '100', timestamp_ns: '100', argv: ['npm', 'run', 'lint'] },
    });
    store.attribute({ toolCallId: callRow.id, eventId: started.eventId, method: 'marker', confidence: 'exact' });
    store.recordProcessExit({
      containerId: CONTAINER, projectId: BOX_A, endedMs: clock + 200, exit_code: 2,
      raw: { event_id: 2, kind: 'process_exit', pid: 42, process_start_ns: '100', timestamp_ns: '200' },
    });

    // Turn 3 in other-box: clean pass
    const p3 = { role: 'user', type: 'message', content: 'Summarize README.md' };
    store.recordExchange(mk('ex5', BOX_B, [p3], [{ type: 'message', content: [{ type: 'output_text', text: 'Summary.' }] }], 0.001));
  } finally {
    store.close();
  }
  return home;
}

test('resolveSandboxRef maps local sandbox names to ids and passes raw ids through', () => {
  const boxes = { [BOX_A]: { name: 'my-app' } };
  assert.equal(resolveSandboxRef('my-app', boxes), BOX_A);
  assert.equal(resolveSandboxRef(BOX_A, boxes), BOX_A);
  assert.equal(resolveSandboxRef('raw-session', boxes), 'raw-session');
  assert.equal(resolveSandboxRef(null, boxes), null);
});

test('raytrace traces lists local traces, filters by sandbox name, redacts secrets, and supports --json', (t) => {
  const home = makeFixture(t);
  const all = runCli(home, ['traces', '--json']);
  assert.equal(all.status, 0, all.stderr);
  const data = JSON.parse(all.stdout);
  assert.equal(data.total, 3);
  assert.equal(data.traces.length, 3);
  assert.equal(data.traces[0].sandbox_name, 'other-box');
  assert.equal(data.traces[1].mismatches, 1);
  assert.equal(data.traces[2].failed_calls, 1);
  assert.doesNotMatch(all.stdout, new RegExp(SECRET));

  const filtered = runCli(home, ['traces', '--sandbox', 'my-app', '--limit', '1']);
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.match(filtered.stdout, /Traces \(showing 1 of 2\)/);
  assert.match(filtered.stdout, /my-app/);
  assert.match(filtered.stdout, /1 mismatch/);
  assert.doesNotMatch(filtered.stdout, /other-box/);
});

test('raytrace search supports offline queries, mismatches, pipes with --sandbox, and --signatures', (t) => {
  const home = makeFixture(t);

  // Unquoted multi-token mismatch query
  const mis = runCli(home, ['search', 'reported:ok', 'observed:failed']);
  assert.equal(mis.status, 0, mis.stderr);
  assert.match(mis.stdout, /Matches: 1/);
  assert.match(mis.stdout, /MISMATCH\(ok\/failed\)/);
  assert.match(mis.stdout, /exit=2/);

  // Pipe aggregation combined with --sandbox name resolution
  const stats = runCli(home, ['search', 'outcome:failed kind:call | stats count by tool', '--sandbox', 'my-app', '--json']);
  assert.equal(stats.status, 0, stats.stderr);
  const statsData = JSON.parse(stats.stdout);
  assert.equal(statsData.mode, 'stats');
  assert.deepEqual(statsData.rows, [{ key: 'Bash', value: 2, count: 2 }]);

  // Failure signatures scoped to sandbox
  const sigs = runCli(home, ['search', '--signatures', '--sandbox', 'my-app']);
  assert.equal(sigs.status, 0, sigs.stderr);
  assert.match(sigs.stdout, /Failure signatures/);
  assert.match(sigs.stdout, /cannot find module/i);

  const otherSigs = runCli(home, ['search', '--signatures', '--sandbox', 'other-box', '--json']);
  assert.equal(otherSigs.status, 0, otherSigs.stderr);
  assert.deepEqual(JSON.parse(otherSigs.stdout).signatures, []);
});

test('raytrace traces and search validate arguments, handle missing DB, and suggest typos', (t) => {
  const emptyHome = mkdtempSync(join(tmpdir(), 'raytrace-traces-empty-'));
  t.after(() => rmSync(emptyHome, { recursive: true, force: true }));

  assert.equal(runCli(emptyHome, ['traces']).status, 1);
  assert.equal(runCli(emptyHome, ['search', 'failed']).status, 1);

  assert.equal(runCli(emptyHome, ['traces', '--limit', '0']).status, 2);
  assert.equal(runCli(emptyHome, ['traces', 'extra']).status, 2);
  assert.equal(runCli(emptyHome, ['search', 'failed', '--signatures']).status, 2);
  assert.equal(runCli(emptyHome, ['search', '--from', 'not-a-date']).status, 2);
  assert.equal(runCli(emptyHome, ['search', '--limit', 'abc']).status, 2);

  const typo1 = runCli(emptyHome, ['trces']);
  assert.equal(typo1.status, 2);
  assert.match(typo1.stderr, /Did you mean: raytrace traces\?/);

  const typo2 = runCli(emptyHome, ['serch']);
  assert.equal(typo2.status, 2);
  assert.match(typo2.stderr, /Did you mean: raytrace search\?/);
});

test('search rejects impossible calendar dates rather than silently shifting the range', (t) => {
  const home = makeFixture(t);
  for (const [flag, date] of [['--from', '2026-02-30'], ['--to', '2025-02-29'], ['--from', '2026-04-31T13:00:00Z']]) {
    const result = runCli(home, ['search', flag, date]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Invalid --(?:from|to)/);
  }
  for (const date of ['2024-02-29', '2026-03-01T00:00:00+05:30']) {
    const result = runCli(home, ['search', '--from', date, '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotThrow(() => JSON.parse(result.stdout));
  }
});

test('search rejects inverted date ranges where --from is after --to', (t) => {
  const home = makeFixture(t);
  for (const args of [
    ['search', '--from', '2026-12-08', '--to', '2026-12-01'],
    ['search', '--signatures', '--from', '2026-12-08T12:00:00Z', '--to', '2026-12-08T08:00:00Z'],
    ['search', 'failed', '--from', '2026-12-08', '--to', '2026-12-01', '--json'],
  ]) {
    const result = runCli(home, args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /--from.*after --to/i);
  }
  const sameDay = runCli(home, ['search', '--from', '2026-12-08', '--to', '2026-12-08', '--json']);
  assert.equal(sameDay.status, 0, sameDay.stderr);
});

test('raytrace search returns failure for fatal query errors in text and JSON', (t) => {
  const home = makeFixture(t);
  const query = '| stats count by typo';

  const text = runCli(home, ['search', query]);
  assert.equal(text.status, 1);
  assert.equal(text.stdout, '');
  assert.match(text.stderr, /^raytrace search: Cannot group by typo\s*$/);

  const json = runCli(home, ['search', query, '--json']);
  assert.deepEqual(JSON.parse(json.stdout), {
    query, errors: [], mode: 'stats', rows: [], error: 'Cannot group by typo',
  });
  assert.equal(json.stderr, '');
  assert.equal(json.status, 1);
});

test('raytrace search keeps nonfatal warnings and empty results successful', (t) => {
  const home = makeFixture(t);
  const emptyQuery = 'tool:missing-preview-tool';
  const warningQuery = 'unknownfield:nomatch';
  for (const query of [emptyQuery, warningQuery]) {
    const text = runCli(home, ['search', query]);
    assert.equal(text.status, 0);
    assert.match(text.stdout, /No matching events/);
    assert.equal(text.stderr.trim(), query === warningQuery ? 'Warning: Unknown field: unknownfield' : '');

    const json = runCli(home, ['search', query, '--json']);
    assert.equal(json.status, 0);
    assert.equal(json.stderr, '');
    const result = JSON.parse(json.stdout);
    assert.equal(result.total, 0);
    assert.deepEqual(result.hits, []);
    assert.deepEqual(result.errors, query === warningQuery ? ['Unknown field: unknownfield'] : []);
    assert.equal(result.error, undefined);
  }
});

test('raytrace search --signatures --from/--to returns sample_turn and sample_call within the requested range', (t) => {
  const home = makeFixture(t);
  const store = openEvidenceStore(join(home, 'evidence.db'), { redaction: { enabled: false } });
  const laterMs = 1_797_000_000_000;
  let oldTurnId;
  try {
    oldTurnId = store.db.prepare("SELECT turn_id FROM agent_exchanges WHERE id = 'ex1'").get().turn_id;
    const pLater = { role: 'user', type: 'message', content: 'Run tests again later' };
    const cLater = { type: 'function_call', call_id: 'call_fail_later', name: 'Bash', arguments: '{"command":"npm test"}' };
    const rLater = { type: 'function_call_output', call_id: 'call_fail_later', output: "Wall time: 0.4 seconds\nProcess exited with code 1\nOutput:\nError: Cannot find module './missing.js'" };
    const mkLater = (id, ts, input, output) => ({
      event_type: 'model.exchange', span_id: id, trace_id: id, session_id: BOX_B,
      session_started_at: new Date(ts).toISOString(),
      provider: 'anthropic', route: '/v1/messages', method: 'POST',
      timestamp: new Date(ts).toISOString(), completed_at: new Date(ts + 200).toISOString(),
      metrics: { cost: 0.001 },
      request: { headers: {}, bytes: 10, sha256: `req-${id}`, payload: { model: 'claude-sonnet-4-5', tools: [], input } },
      response: { status: 200, headers: {}, bytes: 20, sha256: `res-${id}`, payload: { output } },
    });
    store.recordExchange(mkLater('ex_later_1', laterMs, [pLater], [cLater]));
    store.recordExchange(mkLater('ex_later_2', laterMs + 500, [pLater, cLater, rLater], [{ type: 'message', content: [{ type: 'output_text', text: 'Failed.' }] }]));
  } finally {
    store.close();
  }

  const res = runCli(home, ['search', '--signatures', '--from', '1796000000000', '--to', '1796000100000', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  const sig = parsed.signatures.find((s) => /cannot find module/i.test(s.label ?? ''));
  assert.ok(sig);
  assert.equal(sig.count, 1);
  assert.equal(sig.sample_turn, oldTurnId);
  assert.equal(sig.sample_call, 'call_fail');
});

test('raytrace search --signatures shows a next-page hint only when more results are confirmed', (t) => {
  // The fixture has exactly 2 signatures in my-app. Fetching one extra row is how
  // we confirm more exist without a separate COUNT query.
  const home = makeFixture(t);

  // --limit 1: probe fetches 2, gets 2 -> confirmed more -> hint shown.
  const full = runCli(home, ['search', '--signatures', '--limit', '1']);
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stdout, /next page.*--signatures.*--offset 1.*--limit 1/i);

  // --limit 2: probe fetches 3, gets 2 -> last page -> no hint (exact-multiple case).
  const exact = runCli(home, ['search', '--signatures', '--limit', '2']);
  assert.equal(exact.status, 0, exact.stderr);
  assert.doesNotMatch(exact.stdout, /next page/i);

  // --limit 100: fewer than limit returned -> no hint.
  const all = runCli(home, ['search', '--signatures', '--limit', '100']);
  assert.equal(all.status, 0, all.stderr);
  assert.doesNotMatch(all.stdout, /next page/i);

  // Hint includes --sandbox when a sandbox filter is active.
  const sandboxed = runCli(home, ['search', '--signatures', '--limit', '1', '--sandbox', 'my-app']);
  assert.equal(sandboxed.status, 0, sandboxed.stderr);
  assert.match(sandboxed.stdout, /next page.*--sandbox/i);

  // --json --limit 1: JSON output must contain exactly 1 signature, not the probe row.
  const json1 = runCli(home, ['search', '--signatures', '--sandbox', 'my-app', '--limit', '1', '--json']);
  assert.equal(json1.status, 0, json1.stderr);
  const json1Data = JSON.parse(json1.stdout);
  assert.equal(json1Data.signatures.length, 1, '--json --limit 1 must return exactly 1 signature');
  assert.equal(json1Data._hasMore, undefined, '_hasMore must not appear in JSON output');
});
