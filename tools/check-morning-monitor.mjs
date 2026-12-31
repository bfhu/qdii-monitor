#!/usr/bin/env node
/** Offline checks for src/morning-monitor.js. */
import assert from 'node:assert/strict';
import { buildReport, carryOverFailed, checkTradingDay, findChanges } from '../src/morning-monitor.js';

const reply = (rows) => async () => ({ json: async () => ({ data: rows }) });
const down = async () => { throw new Error('reset'); };
const opts = { retries: 3, waitMs: 0 };

// Friday 2027-01-01 is a holiday; the calendar must win over the weekday rule.
assert.deepEqual(await checkTradingDay('2027-01-01', { ...opts, fetchImpl: reply([{ jyrq: '2027-01-01', jybz: '0' }]) }), { open: false, source: 'szse' });
assert.deepEqual(await checkTradingDay('2027-01-04', { ...opts, fetchImpl: reply([{ jyrq: '2027-01-04', jybz: '1' }]) }), { open: true, source: 'szse' });
let calls = 0;
const flaky = async () => { if (++calls < 3) throw new Error('reset'); return reply([{ jyrq: '2027-01-04', jybz: '1' }])(); };
assert.equal((await checkTradingDay('2027-01-04', { ...opts, fetchImpl: flaky })).source, 'szse');
assert.deepEqual(await checkTradingDay('2027-01-04', { ...opts, fetchImpl: down }), { open: true, source: 'weekday-fallback' });
assert.deepEqual(await checkTradingDay('2027-01-03', { ...opts, fetchImpl: down }), { open: false, source: 'weekday-fallback' });

const fund = (code, extra = {}) => ({
  code, name: `F${code}`, index_key: 'nasdaq100', on_exchange: false, status: '限大额', direct_status: '限大额',
  redeem: '开放赎回', limit_amount: 10, direct_limit_amount: 100, purchasable: true, limit_group: null, ...extra,
});
const snap = (funds) => ({ as_of: '2027-01-04', generated_at: '2027-01-04 09:30:00', funds });
const prev = snap([fund('1'), fund('2'), fund('3'), fund('4', { index_key: 'japan' })]);

// Failed page: catalog fallback says 999, but it must not be reported.
const raw = snap([fund('1', { limit_amount: 999 }), fund('2', { limit_amount: 50 }), fund('3', { purchasable: false }), fund('4', { index_key: 'japan', limit_amount: 1 }), fund('5')]);
const curr = carryOverFailed(prev, raw, ['1']);
const diff = findChanges(prev, curr);
assert.deepEqual(diff.changes.map((c) => c.code), ['3', '2']);
assert.deepEqual(diff.added.map((a) => a.code), ['5']);

const text = buildReport({ prev, snapshot: curr, diff, calendar: { source: 'szse' }, failed: ['1'] });
assert.match(text, /\[medium\] 2 F2: agent limit ¥10 -> ¥50/);
assert.match(text, /\[high\] 3 F3: agent buying open -> closed/);
assert.match(text, /3 \| F3 \| closed \| ¥100/);
assert.match(text, /WARNING: 1 fund pages failed/);
assert.doesNotMatch(text, /999|calendar/);
console.log('morning-monitor checks passed');
