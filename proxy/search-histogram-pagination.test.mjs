import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runSearch } from './search.mjs';

test('all-time search histogram keeps the same interval across result pages', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./schema/search.sql', import.meta.url), 'utf8'));
  const insert = db.prepare(`INSERT INTO search_events
    (id, kind, ts_ms, outcome, outcome_reported, outcome_observed, indexed_at_ms)
    VALUES (?, 'call', ?, 'unknown', 'unknown', 'unknown', 0)`);
  const day = 86_400_000;
  const now = Date.now();
  for (let i = 0; i < 500; i += 1) {
    const timestamp = now - (500 - i) * day;
    insert.run(String(i), timestamp);
  }

  const firstPage = runSearch(db, { limit: 10, offset: 0 });
  const lastPage = runSearch(db, { limit: 10, offset: 490 });
  assert.equal(firstPage.total, 500);
  assert.equal(lastPage.total, 500);
  assert.equal(firstPage.histogramBucketMs, lastPage.histogramBucketMs,
    'the all-time histogram resolution must describe all matching events, not the current page');
  assert.deepEqual(firstPage.histogram, lastPage.histogram,
    'pagination must not change the global histogram');
});
