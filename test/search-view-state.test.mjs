import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('RT-BUG-016: SearchView keeps selected range and resets offset when clearing custom zoom', async () => {
  const {
    createSearchState,
    applySubmittedQuery,
    syncExternalQuery,
    selectTimeRange,
    zoomToBucket,
    clearCustomRange,
  } = await import('../dashboard/app/search-state.ts');

  // 1. Selecting 30d or zooming into a histogram bucket must survive query/facet/cluster submissions.
  let state = createSearchState('');
  state = selectTimeRange(state, '30d');
  state = applySubmittedQuery(state, 'outcome:failed');
  assert.equal(state.range, '30d');
  assert.equal(state.query, 'outcome:failed');
  assert.equal(state.offset, 0);

  // Histogram zoom + facet filter + external navigation preserves zoomed window.
  state = zoomToBucket({ ...state, offset: 100 }, 1_700_000_000_000, 86_400_000);
  assert.equal(state.range, 'custom');
  assert.deepEqual(state.custom, { from: 1_700_000_000_000, to: 1_700_086_399_999 });
  assert.equal(state.offset, 0);

  state = applySubmittedQuery(state, 'outcome:failed tool:Bash');
  assert.equal(state.range, 'custom');
  assert.deepEqual(state.custom, { from: 1_700_000_000_000, to: 1_700_086_399_999 });

  state = syncExternalQuery(state, 'exit:127');
  assert.equal(state.range, 'custom');
  assert.equal(state.query, 'exit:127');
  assert.equal(state.offset, 0);

  // 2. Clearing the custom window chip from page 2+ must reset offset to 0.
  state = { ...state, offset: 50 };
  state = clearCustomRange(state);
  assert.equal(state.range, '7d');
  assert.equal(state.custom, null);
  assert.equal(state.offset, 0);

  // 3. Dashboard must not remount SearchView via key={place.q}.
  const dashboardSource = readFileSync(new URL('../dashboard/app/dashboard.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(dashboardSource, /<SearchView\s+key=\{place\.q\}/);

  const searchViewSource = readFileSync(new URL('../dashboard/app/search-view.tsx', import.meta.url), 'utf8');
  assert.match(searchViewSource, /clearCustomRange/);
  assert.match(searchViewSource, /AbortController/);
});

test('SearchView withFilter strips field aliases and bare failed tokens while keeping pipes', async () => {
  const { withFilter, bucketLabel } = await import('../dashboard/app/search-state.ts');

  assert.equal(withFilter('exit:127', 'exit_code', '1'), 'exit_code:1');
  assert.equal(withFilter('http:>=400 model:gpt-5', 'http_status', '500'), 'model:gpt-5 http_status:500');
  assert.equal(withFilter('status:failed', 'outcome', 'ok'), 'outcome:ok');
  assert.equal(withFilter('sig:abc123 tool:Bash', 'signature', 'xyz'), 'tool:Bash signature:xyz');
  assert.equal(withFilter('failed tool:Bash', 'outcome', 'ok'), 'tool:Bash outcome:ok');
  assert.equal(withFilter('-failed tool:Bash', 'outcome', 'ok'), 'tool:Bash outcome:ok');
  assert.equal(withFilter('-failure -status:ok model:gpt-5', 'outcome', 'failed'), 'model:gpt-5 outcome:failed');
  assert.equal(withFilter('exit:127 | stats count by tool', 'exit_code', '1'), 'exit_code:1 | stats count by tool');

  const t1 = Date.UTC(2026, 11, 10, 9, 0);
  const t2 = Date.UTC(2026, 11, 10, 15, 0);
  assert.notEqual(bucketLabel(t1, 3_600_000), bucketLabel(t2, 3_600_000));

  const searchViewSource = readFileSync(new URL('../dashboard/app/search-view.tsx', import.meta.url), 'utf8');
  assert.match(searchViewSource, /result\.spanMs\s*\?\?/);
  assert.match(searchViewSource, /result\.agg === 'avg_duration' && row\.value == null/);
});

test('SearchView withFilter preserves quoted phrases verbatim when replacing outcome filters', async () => {
  const { withFilter } = await import('../dashboard/app/search-state.ts');
  const phrases = [
    '"npm failed again"',
    '"npm  failed  again"',
    '"npm failure again"',
    '"npm -failed -failure again"',
    '"say status:failed outcome:failed please"',
    '"failed" -"failure"',
  ];
  for (const phrase of phrases) {
    assert.equal(withFilter(phrase, 'outcome', 'ok'), `${phrase} outcome:ok`);
    assert.equal(
      withFilter(`status:failed ${phrase} -outcome:"failed" FAILED -failure`, 'outcome', 'ok'),
      `${phrase} outcome:ok`,
    );
  }
});

test('SearchView withFilter distinguishes quoted field-shaped text from actual aliases', async () => {
  const { withFilter } = await import('../dashboard/app/search-state.ts');
  for (const [field, alias, value] of [
    ['outcome', 'status', 'ok'],
    ['exit_code', 'exit', '1'],
    ['http_status', 'http', '500'],
    ['signature', 'sig', 'new signature'],
    ['tool', 'tool', 'Read File'],
  ]) {
    const phrase = `"keep  ${alias}:old  ${field}:old"`;
    const quotedValue = /\s/.test(value) ? `"${value}"` : value;
    assert.equal(
      withFilter(`${phrase} -${alias.toUpperCase()}:"old value" ${field}:old model:"Local  Model"`, field, value),
      `${phrase} model:"Local  Model" ${field}:${quotedValue}`,
    );
  }
});

test('SearchView withFilter preserves quoted pipes and leaves aggregation text untouched', async () => {
  const { withFilter } = await import('../dashboard/app/search-state.ts');
  assert.equal(
    withFilter('  "npm  failed | status:failed"  status:failed | stats  count by tool', 'outcome', 'ok'),
    '"npm  failed | status:failed" outcome:ok | stats  count by tool',
  );
  assert.equal(
    withFilter('file:"a | b.js" tool:Bash | timechart count by outcome span=1h', 'tool', 'Read File'),
    'file:"a | b.js" tool:"Read File" | timechart count by outcome span=1h',
  );
  assert.equal(withFilter('', 'outcome', 'ok'), 'outcome:ok');
});

test('SearchView facet output retains the backend phrase and replaces only real filters', async () => {
  const { withFilter } = await import('../dashboard/app/search-state.ts');
  const { parseSearchQuery } = await import('../proxy/search.mjs');
  const query = '"npm  failed  again" "keep status:failed here" -status:failed failed | stats count by tool';
  const before = parseSearchQuery(query);
  const after = parseSearchQuery(withFilter(query, 'outcome', 'ok'));
  assert.deepEqual(after.text, before.text);
  assert.deepEqual(after.filters, [{ field: 'outcome', value: 'ok', negated: false }]);
  assert.deepEqual(after.pipe, before.pipe);
  assert.deepEqual(after.errors, []);
});
