// `raytrace traces` & `raytrace search`: offline trace listing and Splunk-style
// search over the local evidence store (~/.raytrace/evidence.db).
import { existsSync } from 'node:fs';
import { loadEgressPolicy } from './egress-policy.mjs';
import { loadFilePolicy } from './file-policy.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { promptAsWritten } from '../proxy/prompt-traces.mjs';
import { redactionSettings, redactValue } from '../proxy/redact.mjs';
import { registry } from './local-sandbox.mjs';
import { paths } from './paths.mjs';
import { safeOneLine as oneLine } from './text-safe.mjs';

const SANDBOX_ID = /^rt[pf]-[a-f0-9]{32}$/;

export class TracesUsageError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}

function parseIntFlag(raw, name, { fallback, min = 0, max = 200 }) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(String(raw).trim())) throw new TracesUsageError(`Invalid --${name} "${raw}": expected an integer (${min}-${max}).`);
  const n = Number(raw);
  if (n < min || n > max) throw new TracesUsageError(`Invalid --${name} "${raw}": must be between ${min} and ${max}.`);
  return n;
}

function parseDateBound(raw, name, upper) {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = String(raw).trim();
  const ms = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
  // Date.parse normalizes impossible dates such as February 30 to March 2.
  // Reject those inputs instead of silently searching a different time range.
  const isoDay = /^(\d{4}-\d{2}-\d{2})(?:$|[Tt ])/u.exec(text)?.[1];
  const dayMs = isoDay == null ? null : Date.parse(`${isoDay}T00:00:00Z`);
  if (!Number.isFinite(ms) || (isoDay != null && (!Number.isFinite(dayMs) || new Date(dayMs).toISOString().slice(0, 10) !== isoDay))) {
    throw new TracesUsageError(`Invalid --${name} "${raw}": use ISO date (YYYY-MM-DD) or epoch ms.`);
  }
  return upper && /^\d{4}-\d{2}-\d{2}$/.test(text) ? ms + 86_399_999 : ms;
}

/** Resolves a local sandbox name or id to its session id; unknown refs pass through for raw session matching. */
export function resolveSandboxRef(ref, boxes = registry()) {
  if (!ref) return null;
  const clean = String(ref).trim();
  if (!clean) return null;
  if (boxes[clean]) return clean;
  const matched = Object.keys(boxes).find((id) => boxes[id]?.name === clean);
  return matched ?? clean;
}

/** The file policy each trace is judged by, for `readTraces`' policyForSandbox:
 * a registered local sandbox's run by its project's policy as it is now (not
 * as it was when the run was recorded), as the dashboard does
 * (proxy/raytace-proxy.mjs), wherever the command runs; any other run (no
 * sandbox, a removed sandbox, a fork) by the policy of the current folder. */
export function localPolicyResolver({ boxes = registry(), cwd = process.cwd() } = {}) {
  const load = (projectRoot) => { try { return loadFilePolicy({ projectRoot }); } catch { return null; } };
  return async (sandboxId) => {
    const root = sandboxId ? boxes[sandboxId]?.root : null;
    return root ? { policy: load(root), workspaceRoot: '/workspace', homeDir: '/home/node' } : load(cwd);
  };
}

/** The egress policy each trace is judged by, for `readTraces`' egressForSandbox:
 * a registered local sandbox's run by its project's `.raytrace/egress.yaml` as
 * it is now, wherever the command runs; any other run by the current folder. */
export function localEgressResolver({ boxes = registry(), cwd = process.cwd() } = {}) {
  // The error is kept rather than dropped: a policy that will not parse means
  // the run is judged by nothing, and a trace that reports "no violations" for
  // that reason is worse than one that says why.
  const load = (projectRoot, env) => {
    try { return loadEgressPolicy({ projectRoot, ...(env ? { env } : {}) }); }
    catch (error) { return { error: error?.message ?? String(error) }; }
  };
  return (sandboxId) => {
    const root = sandboxId ? boxes[sandboxId]?.root : null;
    return root ? load(root, {}) : load(cwd);
  };
}

function openReadStore(dbPath = paths.database) {
  if (!existsSync(dbPath)) {
    throw new Error(`No evidence database found at ${dbPath}. Start RayTrace or run an agent in a local sandbox first.`);
  }
  return openEvidenceStore(dbPath, { readOnly: true });
}

function redactorOptions(env = process.env) {
  const settings = redactionSettings(env);
  for (const warning of settings.warnings) console.error(`[raytace] ${warning}`);
  return settings.options;
}

const shortTime = (iso) => (iso ? iso.replace('T', ' ').slice(0, 16) : '-');

export function tracesCommand({ sandbox = null, limit = 20, json = false, dbPath = paths.database, boxes = registry() } = {}) {
  const boundedLimit = parseIntFlag(limit, 'limit', { fallback: 20, min: 1, max: 200 });
  const sessionFilter = resolveSandboxRef(sandbox, boxes);
  const store = openReadStore(dbPath);
  let total = 0;
  let rows = [];
  try {
    const where = sessionFilter ? 'WHERE (s.external_session_id = ? OR s.id = ?)' : '';
    const params = sessionFilter ? [sessionFilter, sessionFilter] : [];
    total = store.db.prepare(`SELECT COUNT(*) AS n FROM agent_turns t JOIN agent_sessions s ON s.id = t.session_id ${where}`).get(...params).n;
    rows = store.db.prepare(`SELECT t.id, t.session_id, t.started_at_ms, t.ended_at_ms, t.status,
        s.external_session_id, p.content AS prompt_json,
        (SELECT e.model FROM agent_exchanges e WHERE e.turn_id = t.id ORDER BY e.started_at_ms DESC LIMIT 1) AS model,
        (SELECT e.provider FROM agent_exchanges e WHERE e.turn_id = t.id ORDER BY e.started_at_ms DESC LIMIT 1) AS provider,
        (SELECT COUNT(*) FROM agent_exchanges e WHERE e.turn_id = t.id) AS exchanges,
        (SELECT SUM(CAST(json_extract(e.metrics_json, '$.cost') AS REAL)) FROM agent_exchanges e WHERE e.turn_id = t.id) AS cost_usd,
        (SELECT COUNT(*) FROM agent_tool_calls c JOIN agent_exchanges e ON e.id = c.exchange_id WHERE e.turn_id = t.id) AS tool_calls,
        (SELECT COUNT(*) FROM search_events se WHERE se.turn_id = t.id AND se.kind = 'call' AND se.outcome = 'failed') AS failed_calls,
        (SELECT COUNT(*) FROM search_events se WHERE se.turn_id = t.id AND se.kind = 'call'
          AND ((se.outcome_reported != 'unknown' AND se.outcome_observed != 'unknown'
            AND se.outcome_reported != se.outcome_observed)
            OR (se.reported_check IS NOT NULL AND se.reported_check != 'agrees'))) AS mismatches
      FROM agent_turns t
      JOIN agent_sessions s ON s.id = t.session_id
      LEFT JOIN agent_payloads p ON p.sha = t.user_prompt_sha
      ${where}
      ORDER BY t.started_at_ms DESC, t.sequence_number DESC
      LIMIT ?`).all(...params, boundedLimit);
  } finally {
    store.close();
  }

  const redactOpts = redactorOptions();
  const traces = rows.map((row) => {
    let promptRaw = null;
    if (row.prompt_json) {
      try { promptRaw = JSON.parse(row.prompt_json); } catch { promptRaw = row.prompt_json; }
    }
    const sandboxId = SANDBOX_ID.test(row.external_session_id || '') ? row.external_session_id : null;
    const item = {
      id: row.id,
      started_at: new Date(row.started_at_ms).toISOString(),
      ended_at: row.ended_at_ms != null ? new Date(row.ended_at_ms).toISOString() : null,
      status: row.status ?? 'unknown',
      sandbox_id: sandboxId,
      sandbox_name: sandboxId && boxes[sandboxId]?.name ? boxes[sandboxId].name : null,
      session_id: row.external_session_id || row.session_id,
      provider: row.provider ?? null,
      model: row.model ?? null,
      exchanges: row.exchanges ?? 0,
      tool_calls: row.tool_calls ?? 0,
      failed_calls: row.failed_calls ?? 0,
      mismatches: row.mismatches ?? 0,
      cost_usd: Number.isFinite(row.cost_usd) ? Number(row.cost_usd.toFixed(6)) : null,
      title: oneLine(promptAsWritten(promptRaw) || '(no prompt)', 120),
    };
    return redactValue(item, redactOpts).value;
  });

  const payload = { total, limit: boundedLimit, sandbox: sessionFilter, traces };
  if (json) {
    console.log(JSON.stringify(payload, null, 2));
    return payload;
  }
  if (!traces.length) {
    console.log(sessionFilter ? `No traces found for "${sandbox}".` : 'No traces recorded yet.');
    return payload;
  }
  console.log(`Traces (showing ${traces.length} of ${total}):\n`);
  for (const t of traces) {
    const scope = t.sandbox_name || (t.sandbox_id ? t.sandbox_id.slice(0, 14) : 'local');
    const flags = [
      t.failed_calls ? `${t.failed_calls} failed` : null,
      t.mismatches ? `${t.mismatches} mismatch${t.mismatches === 1 ? '' : 'es'}` : null,
    ].filter(Boolean);
    const callSummary = `${t.tool_calls} call${t.tool_calls === 1 ? '' : 's'}${flags.length ? ` (${flags.join(', ')})` : ''}`;
    const cost = t.cost_usd != null ? `  $${t.cost_usd.toFixed(4)}` : '';
    console.log(`${t.id}  ${shortTime(t.started_at)}  ${scope}  ${t.model || '-'}  ${callSummary}${cost}`);
    console.log(`  ${oneLine(t.title, 100)}`);
  }
  console.log('\nInspect one: raytrace report <trace-id> | raytrace export <trace-id> --format json');
  return payload;
}

export function searchCommand(query = '', {
  sandbox = null,
  signatures = false,
  from = null,
  to = null,
  limit = null,
  offset = 0,
  json = false,
  dbPath = paths.database,
  boxes = registry(),
} = {}) {
  const qText = String(query ?? '').trim();
  if (signatures && qText) throw new TracesUsageError('--signatures cannot be combined with a query string; filter with --sandbox, --from, or --to.');
  const boundedLimit = parseIntFlag(limit, 'limit', { fallback: signatures ? 20 : 25, min: 1, max: signatures ? 100 : 200 });
  const boundedOffset = parseIntFlag(offset, 'offset', { fallback: 0, min: 0, max: 1_000_000 });
  const fromMs = parseDateBound(from, 'from', false);
  const toMs = parseDateBound(to, 'to', true);
  if (fromMs != null && toMs != null && fromMs > toMs) {
    throw new TracesUsageError(`Invalid date range: --from (${from}) is after --to (${to}).`);
  }
  const sessionFilter = resolveSandboxRef(sandbox, boxes);
  const redactOpts = redactorOptions();

  const store = openReadStore(dbPath);
  let result;
  try {
    if (signatures) {
      // Fetch one extra row so we can distinguish "last page" from "more exist".
      const list = store.failureSignatures({ fromMs, toMs, session: sessionFilter, limit: boundedLimit + 1, offset: boundedOffset });
      result = redactValue({ mode: 'signatures', signatures: list }, redactOpts).value;
      // Determine hasMore and trim here, before the store closes, so both the
      // text and JSON paths see the same page-sized array.
      // The store clamps its SQL LIMIT to 100, so when boundedLimit === 100 the
      // extra-row probe is silently dropped; fall back to a single-row query at
      // the next offset to confirm whether more results exist.
      const hasMoreDirect = result.signatures.length > boundedLimit;
      const hasMoreProbe = !hasMoreDirect && result.signatures.length === boundedLimit
        && store.failureSignatures({ fromMs, toMs, session: sessionFilter, limit: 1, offset: boundedOffset + boundedLimit }).length > 0;
      result._hasMore = hasMoreDirect || hasMoreProbe;
      result.signatures = result.signatures.slice(0, boundedLimit);
    } else {
      const sessionClause = sessionFilter
        ? `session:${/\s/.test(sessionFilter) ? `"${sessionFilter.replace(/"/g, '')}"` : sessionFilter}`
        : '';
      const effectiveQuery = sessionClause ? (qText ? `${sessionClause} ${qText}` : sessionClause) : qText;
      result = redactValue(store.search({ q: effectiveQuery, fromMs, toMs, limit: boundedLimit, offset: boundedOffset }), redactOpts).value;
    }
  } finally {
    store.close();
  }

  if (json) {
    const { _hasMore: _, ...jsonResult } = result;
    console.log(JSON.stringify(jsonResult, null, 2));
    return jsonResult;
  }
  if (result.errors?.length) {
    for (const err of result.errors) console.error(`Warning: ${err}`);
  }
  if (result.error) {
    throw new Error(result.error);
  }
  if (result.mode === 'signatures') {
    const hasMore = result._hasMore;
    const page = result.signatures;
    if (!page.length) { console.log('No failure signatures found.'); return result; }
    console.log(`Failure signatures (${page.length}):\n`);
    for (const sig of page) {
      const meta = [
        sig.tools?.length ? `tools: ${sig.tools.join(', ')}` : null,
        sig.exit_codes?.length ? `exits: ${sig.exit_codes.join(', ')}` : null,
        sig.sample_turn ? `trace: ${sig.sample_turn}` : null,
      ].filter(Boolean).join(' · ');
      console.log(`  ${String(sig.count).padStart(3)}x  [${sig.signature.slice(0, 8)}]  ${oneLine(sig.label, 84)}`);
      if (meta) console.log(`        ${meta}`);
    }
    // Only print the hint when the extra-row probe confirmed more results exist.
    // Include any active filters so the hint reproduces the same scoped query.
    if (hasMore) {
      const nextOffset = boundedOffset + page.length;
      const parts = ['--signatures', '--offset', String(nextOffset)];
      if (sandbox) parts.push('--sandbox', sandbox);
      if (from) parts.push('--from', from);
      if (to) parts.push('--to', to);
      if (limit != null) parts.push('--limit', String(boundedLimit));
      console.log(`\n(next page: ${parts.join(' ')})`);
    }
    return result;
  }
  if (result.mode === 'stats') {
    if (!result.rows.length) { console.log('No matching events.'); return result; }
    console.log(`Stats (${result.agg}${result.by ? ` by ${result.by}` : ''}):`);
    for (const row of result.rows) {
      const value = row.value == null ? 'n/a' : row.value;
      console.log(`  ${String(row.key).padEnd(28)}  ${value}${result.agg !== 'count' ? ` (${row.count} events)` : ''}`);
    }
    return result;
  }
  if (result.mode === 'timechart') {
    if (!result.rows.length) { console.log('No matching events.'); return result; }
    console.log(`Timechart (${result.series.join(', ')}):`);
    for (const row of result.rows) {
      const counts = result.series.map((label, i) => `${label}=${row[result.seriesKeys[i]] ?? 0}`).join('  ');
      console.log(`  ${shortTime(new Date(row.t).toISOString())}  ${counts}`);
    }
    return result;
  }

  const { summary, hits, total } = result;
  if (!hits.length) { console.log('No matching events.'); return result; }
  console.log(`Matches: ${total}  (failed: ${summary.failed}, mismatched: ${summary.mismatched}, http errors: ${summary.http_errors})\n`);
  for (const hit of hits) {
    const outcomeMismatch = hit.outcome_reported !== 'unknown' && hit.outcome_observed !== 'unknown' && hit.outcome_reported !== hit.outcome_observed;
    // The exit code can agree while the agent was told a different run time
    // (reported_check, migration 007); the dashboard and the exports call that
    // out, so the offline view must not print it as a clean OK.
    const differs = hit.reported_check && hit.reported_check !== 'agrees'
      ? (hit.reported_check === 'exit_code_differs' ? 'exit code' : hit.reported_check === 'duration_differs' ? 'duration' : hit.reported_check.replace(/_/g, ' '))
      : null;
    const badge = outcomeMismatch ? `MISMATCH(${hit.outcome_reported}/${hit.outcome_observed})` : differs ? `DIFFERS(${differs})` : String(hit.outcome || 'unknown').toUpperCase();
    const label = hit.tool_name || hit.kind;
    const exitPart = hit.exit_code != null ? ` exit=${hit.exit_code}` : '';
    const tracePart = hit.turn_id ? `  trace:${hit.turn_id}` : '';
    console.log(`${shortTime(hit.ts)}  ${badge.padEnd(10)}  ${label}${exitPart}${tracePart}`);
    const detail = hit.snippet || hit.command_text || hit.error_excerpt || hit.prompt_excerpt;
    if (detail) console.log(`  ${oneLine(detail, 108)}`);
  }
  if (total > boundedOffset + hits.length) {
    console.log(`\nShowing ${boundedOffset + 1}-${boundedOffset + hits.length} of ${total} (next page: --offset ${boundedOffset + hits.length})`);
  }
  return result;
}
