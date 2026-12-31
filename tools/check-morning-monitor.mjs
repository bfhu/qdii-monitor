#!/usr/bin/env node
/** Offline checks for src/morning-monitor.js. */
import assert from 'node:assert/strict';
import { parseFeePage, collectFees } from '../src/fund-fees.js';
import { buildReport, feeCells, isTClass, shortPeriod, splitClass, carryOverFailed, checkTradingDay, findChanges } from '../src/morning-monitor.js';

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

const page = (purchase, redeem) => `<h4>运作费用</h4><td>管理费率</td><td>0.80%（每年）</td><td>托管费率</td><td>0.20%（每年）</td><td>销售服务费率</td><td>0.00%（每年）</td>
<h4>认购费率</h4><th>适用金额</th><th>费率</th><td>小于100万元</td><td>1.10%</td>
<h4>申购费率</h4><th>适用金额</th>${purchase}<b>友情提示：</b><h4>赎回费率</h4><th>适用期限</th><th>赎回费率</th>${redeem}<p>友情提示：</p>`;
const feeA = parseFeePage(page('<th>原费率</th><th>天天基金优惠费率</th><td>小于100万元</td><td>1.30%</td><td>&nbsp;</td><td>0.13%</td><td>大于等于100万元</td><td>0.70%</td>', '<td>小于7天</td><td>1.50%</td><td>大于等于7天</td><td>0.00%</td>'));
assert.deepEqual(feeA, { management: 0.8, custody: 0.2, service: 0, serviceTiers: [], purchase: 1.3, discount: 0.13, redemption: [{ period: '小于7天', rate: 1.5 }, { period: '大于等于7天', rate: 0 }] });
const feeC = parseFeePage(page('<th>费率</th><td>---</td><td>0.00%</td>', ''));
assert.equal(feeC.purchase, 0);
assert.equal(feeC.discount, null);
assert.equal(parseFeePage('<html></html>'), null);
const feeT = parseFeePage('<h4>运作费用</h4><td>管理费率</td><td>0.30%（每年）</td><td>托管费率</td><td>0.15%（每年）</td><th>适用期限</th><th>销售服务费率</th><td>小于等于365天</td><td>0.20%</td><td>大于365天</td><td>0.00%</td>');
assert.deepEqual(feeCells(feeT).slice(2, 4), ['≤365天：0.20%；>365天：0.00%', '0.65%']);
assert.deepEqual(await collectFees(['9'], { cacheFile: '/nonexistent/fees.json', saveFile: null, fetchImpl: down }), { fees: {}, failed: ['9'] });

const text = buildReport({ prev, snapshot: curr, diff, calendar: { source: 'szse' }, failed: ['1'], fees: { 3: feeA }, feeFailed: ['5'] });
assert.match(text, /\[一般\] 2 F2：代销限额 10元 → 50元/);
assert.match(text, /\[重要\] 3 F3：代销购买入口 开放 → 关闭/);
assert.match(text, /3 \| F3 \| - \| 关闭 \| 100元 \| 0\.80% \| 0\.20% \| 0\.00% \| 1\.00% \| 1\.30%（优惠0\.13%） \| <7天：1\.50%；≥7天：0\.00%/);
assert.match(text, /2 \| F2 .*暂无/);
assert.match(text, /警告：1 只基金页面/);
assert.match(text, /警告：1 只基金费率/);
assert.doesNotMatch(text, /999|日历/);
assert.doesNotMatch(text.replace(/QDII|APP|T 类|F\d/g, ''), /[A-Za-z]/, 'report must be Chinese only');
const order = buildReport({
  prev: null,
  snapshot: snap([
    fund('100001', { purchasable: false, direct_limit_amount: 900 }), fund('100002', { limit_amount: 5 }), fund('100003', { limit_amount: 50 }),
    fund('100004', { limit_amount: 5, direct_limit_amount: 200 }), fund('100005', { status: '开放申购', limit_amount: null }),
  ]),
  diff: { changes: [], added: [], removed: [] }, calendar: { source: 'szse' },
}).match(/(?<=^\| )\d{6}/gm);
assert.deepEqual(order, ['100005', '100003', '100004', '100002', '100001']);
assert.equal(shortPeriod('大于等于1年，小于2年'), '1年-2年');
assert.deepEqual(splitClass('建信纳斯达克100指数(QDII)C人民币'), ['建信纳斯达克100指数(QDII)', 'C']);
assert.deepEqual(splitClass('摩根标普500指数(QDII)人民币A'), ['摩根标普500指数(QDII)', 'A']);
assert.deepEqual(splitClass('广发纳斯达克100ETF联接人民币(QDII)C'), ['广发纳斯达克100ETF联接人民币(QDII)', 'C']);
assert.deepEqual(splitClass('国泰纳斯达克100指数'), ['国泰纳斯达克100指数', '-']);
assert.ok(isTClass('建信纳斯达克100指数(QDII)T人民币') && isTClass('南方纳斯达克100指数发起(QDII)T'));
assert.ok(!isTClass('广发纳斯达克100ETF联接人民币(QDII)A') && !isTClass('国泰纳斯达克100指数'));
console.log('morning-monitor checks passed');
