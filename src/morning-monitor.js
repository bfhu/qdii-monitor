#!/usr/bin/env node
/**
 * Morning monitor: one run per China trading day, made for a scheduled task.
 * It reuses the existing collectors, parser and diff, and adds:
 *   1. a real trading-day check (Shenzhen Stock Exchange calendar, so holidays are skipped)
 *   2. protection against false changes when a fund page cannot be fetched
 *   3. a plain-text English report on stdout
 *
 * Usage:
 *   node src/morning-monitor.js            # check calendar, collect, report, save baseline
 *   node src/morning-monitor.js --force    # run even on a non-trading day
 *   node src/morning-monitor.js --no-save  # do not touch data/
 *
 * First stdout line is always "STATUS: OK | NOT_TRADING_DAY | FAILED". Only FAILED exits with 1.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffSnapshots } from './diff.js';
import { buildDailyPurchaseSummary } from './daily-summary.js';
import { appendJsonl, nowStr, readJson, todayStr, writeJson } from './store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CALENDAR = 'https://www.szse.cn/api/report/exchange/onepersistenthour/monthList?month=';
const TARGETS = { nasdaq100: 'Nasdaq-100', sp500: 'S&P 500' };
/** Above this share of failed fund pages the run is not trusted and nothing is saved. */
const MAX_FAILED_RATIO = 0.2;

const FIELD_EN = {
  status: 'status',
  limit_amount: 'agent limit',
  direct_limit_amount: 'direct limit',
  redeem: 'redemption',
  purchasable: 'agent buying',
};
const VALUE_EN = {
  开放申购: 'open',
  限大额: 'limited',
  暂停申购: 'suspended',
  封闭期: 'closed period',
  场内交易: 'exchange only',
  开放赎回: 'open',
  暂停赎回: 'suspended',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const money = (v) => `¥${Number(v).toLocaleString('en-US')}`;

/** Read one day from the exchange calendar reply. Returns null when the day is missing. */
export function tradingDayFromCalendar(json, date) {
  const row = json?.data?.find((d) => d.jyrq === date);
  return row ? row.jybz === '1' : null;
}

/** The calendar site drops some connections, so retry before falling back to Mon-Fri. */
export async function checkTradingDay(date, { fetchImpl = fetch, retries = 8, waitMs = 1500 } = {}) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetchImpl(CALENDAR + date.slice(0, 7), { signal: AbortSignal.timeout(6000) });
      const open = tradingDayFromCalendar(await res.json(), date);
      if (open !== null) return { open, source: 'szse' };
    } catch {}
    if (i < retries - 1) await sleep(waitMs);
  }
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return { open: day >= 1 && day <= 5, source: 'weekday-fallback' };
}

/** Keep the previous record for funds whose page failed, so a failure never looks like a change. */
export function carryOverFailed(prev, snapshot, failedCodes) {
  const old = new Map((prev?.funds || []).map((f) => [f.code, f]));
  const failed = new Set(failedCodes);
  return {
    ...snapshot,
    funds: snapshot.funds.map((f) => (failed.has(f.code) && old.has(f.code) ? old.get(f.code) : f)),
  };
}

const watched = (snap) => ({
  funds: (snap?.funds || []).filter((f) => TARGETS[f.index_key] && !f.on_exchange),
});

/** diffSnapshots() plus the `purchasable` flag, which also decides if you can buy. */
export function findChanges(prev, curr) {
  const diff = diffSnapshots(watched(prev), watched(curr));
  const old = new Map(watched(prev).funds.map((f) => [f.code, f]));
  const byCode = new Map(diff.changes.map((c) => [c.code, c]));
  for (const f of watched(curr).funds) {
    const p = old.get(f.code);
    if (!p || p.purchasable == null || f.purchasable == null || p.purchasable === f.purchasable) continue;
    const field = {
      field: 'purchasable',
      label: '代销购买入口',
      old_val: p.purchasable,
      new_val: f.purchasable,
      old_text: p.purchasable ? '开放' : '关闭',
      new_text: f.purchasable ? '开放' : '关闭',
      direction: null,
    };
    const hit = byCode.get(f.code);
    if (hit) {
      hit.fields.push(field);
      hit.severity = 'high';
    } else {
      diff.changes.push({ code: f.code, name: f.name, severity: 'high', fields: [field] });
    }
  }
  diff.changes.sort((a, b) => (b.severity === 'high') - (a.severity === 'high') || a.code.localeCompare(b.code));
  return diff;
}

const showValue = (field, v) => {
  if (v === null || v === undefined) return 'none stated';
  if (field === 'purchasable') return v ? 'open' : 'closed';
  return field.endsWith('limit_amount') ? money(v) : VALUE_EN[v] || v;
};

export function buildReport({ prev, snapshot, diff, calendar, failed = [], otherErrors = 0 }) {
  const summary = buildDailyPurchaseSummary(snapshot);
  const byCode = new Map(snapshot.funds.map((f) => [f.code, f]));
  const { distribution: agent, direct } = summary.totals;
  const lines = [
    `QDII purchase limits - ${snapshot.as_of} (collected ${snapshot.generated_at} Beijing time)`,
    `Agent channels (Tiantian, Alipay): ${agent.count} funds buyable, ${money(agent.amount)}/day in total`,
    `Direct (fund company app or site): ${direct.count} funds buyable, ${money(direct.amount)}/day in total`,
    '',
    prev
      ? `CHANGES since ${prev.generated_at}: ${diff.changes.length} changed, ${diff.added.length} new, ${diff.removed.length} removed`
      : 'CHANGES: no earlier snapshot, this run is the baseline',
  ];
  for (const c of diff.changes) {
    const parts = c.fields.map(
      (f) => `${FIELD_EN[f.field]} ${showValue(f.field, f.old_val)} -> ${showValue(f.field, f.new_val)}`
    );
    lines.push(`- [${c.severity}] ${c.code} ${c.name}: ${parts.join('; ')}`);
  }
  for (const a of diff.added) lines.push(`- [new] ${a.code} ${a.name}: ${showValue('status', a.status)}`);
  for (const r of diff.removed) lines.push(`- [removed] ${r.code} ${r.name}`);

  const cell = (f, channel, text) => {
    if (text === '关闭') return 'closed';
    const v = channel === 'direct' ? f.direct_limit_amount : f.limit_amount;
    return typeof v === 'number' ? money(v) : 'open, limit not stated';
  };
  for (const s of summary.sections) {
    const rows = s.funds
      .map((x) => {
        const f = byCode.get(x.code);
        return {
          f,
          agent: cell(f, 'agent', x.distributionText),
          direct: cell(f, 'direct', x.directText),
          best: Math.max(
            x.distributionText === '关闭' ? 0 : f.limit_amount ?? 0,
            x.directText === '关闭' ? 0 : f.direct_limit_amount ?? 0
          ),
        };
      })
      .sort((a, b) => b.best - a.best || a.f.code.localeCompare(b.f.code));
    lines.push('', `${TARGETS[s.key]} - ${rows.length} funds buyable (code | fund | agent | direct)`);
    for (const r of rows) {
      lines.push(`${r.f.code} | ${r.f.name}${r.f.limit_group ? ' *' : ''} | ${r.agent} | ${r.direct}`);
    }
  }
  lines.push('', '* share classes of this fund use one combined daily limit');
  if (failed.length) {
    lines.push(`WARNING: ${failed.length} fund pages failed, old values kept: ${failed.join(', ')}`);
  }
  if (otherErrors) lines.push(`WARNING: ${otherErrors} announcement checks failed, direct limits may be old`);
  if (calendar.source !== 'szse') {
    lines.push('WARNING: exchange calendar not reachable, used Mon-Fri. Today may be a holiday.');
  }
  return lines.join('\n');
}

async function main() {
  const force = process.argv.includes('--force');
  const save = !process.argv.includes('--no-save');
  const today = todayStr();

  const calendar = await checkTradingDay(today);
  if (!calendar.open && !force) {
    console.log(`STATUS: NOT_TRADING_DAY\n${today} is not a China trading day (${calendar.source}).`);
    return;
  }

  // Collect into a temporary copy. data/ is only updated after the result passes the checks.
  const dataDir = path.join(ROOT, 'data');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qdii-'));
  try {
    const prev = readJson(path.join(dataDir, 'latest.json'), null);
    const stateFile = path.join(dataDir, 'direct-state.json');
    if (fs.existsSync(stateFile)) fs.copyFileSync(stateFile, path.join(work, 'direct-state.json'));
    process.env.QDII_DATA_DIR = work; // config.js reads this on import, so import after setting it
    const { runCollect } = await import('./pipeline.js');
    const log = console.log;
    console.log = console.error; // keep stdout for the report only
    let raw;
    try {
      ({ snapshot: raw } = await runCollect({ dryRun: true, force: true }));
    } finally {
      console.log = log;
    }

    const failed = raw.collect_errors.filter((e) => e.stage === 'distribution-page').map((e) => e.code);
    if (failed.length > raw.funds.length * MAX_FAILED_RATIO) {
      throw new Error(`${failed.length} of ${raw.funds.length} fund pages failed; result not trusted, nothing saved`);
    }

    const snapshot = carryOverFailed(prev, raw, failed);
    const diff = prev ? findChanges(prev, snapshot) : { changes: [], added: [], removed: [] };
    const otherErrors = raw.collect_errors.length - failed.length;
    const report = buildReport({ prev, snapshot, diff, calendar, failed, otherErrors });

    if (save) {
      writeJson(path.join(dataDir, 'latest.json'), snapshot);
      writeJson(path.join(dataDir, 'history', `${snapshot.as_of}.json`), snapshot);
      fs.copyFileSync(path.join(work, 'direct-state.json'), stateFile);
      appendJsonl(
        path.join(dataDir, 'changes.jsonl'),
        diff.changes.map(({ code, name, severity, fields }) => ({
          detected_at: nowStr(),
          as_of: snapshot.as_of,
          code,
          name,
          severity,
          fields,
        }))
      );
    }
    console.log(`STATUS: OK\n${report}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.env.TZ = 'Asia/Shanghai'; // all dates in this project are Beijing dates
  main().catch((e) => {
    console.log(`STATUS: FAILED\n${e.message}`);
    process.exitCode = 1;
  });
}
