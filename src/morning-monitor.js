#!/usr/bin/env node
/**
 * Morning monitor: one run per China trading day, made for a scheduled task.
 * It reuses the existing collectors, parser and diff, and adds:
 *   1. a real trading-day check (Shenzhen Stock Exchange calendar, so holidays are skipped)
 *   2. protection against false changes when a fund page cannot be fetched
 *   3. fees for each buyable fund
 *   4. a plain-text Chinese report on stdout
 *
 * Usage:
 *   node src/morning-monitor.js            # check calendar, collect, report, save baseline
 *   node src/morning-monitor.js --force    # run even on a non-trading day
 *   node src/morning-monitor.js --no-save  # do not touch data/
 *
 * First stdout line is always "状态：成功 | 非交易日 | 失败". Only 失败 exits with 1.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffSnapshots } from './diff.js';
import { buildDailyPurchaseSummary } from './daily-summary.js';
import { collectFees } from './fund-fees.js';
import { appendJsonl, nowStr, readJson, todayStr, writeJson } from './store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CALENDAR = 'https://www.szse.cn/api/report/exchange/onepersistenthour/monthList?month=';
const TARGETS = { nasdaq100: '纳斯达克100', sp500: '标普500' };
/** Above this share of failed fund pages the run is not trusted and nothing is saved. */
const MAX_FAILED_RATIO = 0.2;

const FIELD_LABEL = {
  status: '申购状态',
  limit_amount: '代销限额',
  direct_limit_amount: '直销限额',
  redeem: '赎回状态',
  purchasable: '代销购买入口',
};
const SEVERITY_LABEL = { high: '重要', medium: '一般', low: '次要' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const money = (v) => `${Number(v).toLocaleString('en-US')}元`;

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

/** T share classes are left out of the report at the user's request. data/ still keeps them. */
export const isTClass = (name) => /T(?:类|人民币|\(人民币\)|（人民币）)?$/.test(String(name || '').trim());
const withoutTClass = (snap) => snap && { ...snap, funds: snap.funds.filter((f) => !isTClass(f.name)) };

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
  if (v === null || v === undefined) return '未标明';
  if (field === 'purchasable') return v ? '开放' : '关闭';
  return field.endsWith('limit_amount') ? money(v) : v;
};

const rate = (v) => (v === null || v === undefined ? '未标明' : `${v.toFixed(2)}%`);

/** "大于等于7天，小于30天" -> "7天-30天"; "小于7天" -> "<7天"; "大于等于30天" -> "≥30天" */
export const shortPeriod = (p) =>
  p
    .replace(/^大于等于(.+?)，小于(.+)$/, '$1-$2')
    .replace(/^大于等于/, '≥')
    .replace(/^小于等于/, '≤')
    .replace(/^大于/, '>')
    .replace(/^小于/, '<');

/** Split a name into fund and share class: "建信…(QDII)C人民币" -> ["建信…(QDII)", "C"]. */
export function splitClass(name) {
  const m = String(name).match(/^(.*[^A-Za-z])([A-Z])(?:人民币)?$/);
  return m ? [m[1].replace(/人民币$/, ''), m[2]] : [String(name), '-'];
}

const HEADER = ['代码', '基金名称', '份额', '代销限额', '直销限额', '管理费', '托管费', '销售服务费', '年费合计', '申购费', '赎回费（按持有时间）'];
const mdRow = (cells) => `| ${cells.join(' | ')} |`;

/** 管理费 | 托管费 | 销售服务费 | 年费合计 | 申购费 | 赎回费 */
export function feeCells(fee) {
  if (!fee) return Array(6).fill('暂无');
  const total = fee.management + fee.custody + (fee.service ?? 0);
  const purchase = fee.discount === null ? rate(fee.purchase) : `${rate(fee.purchase)}（优惠${rate(fee.discount)}）`;
  const tiers = (list) => list.map((x) => `${shortPeriod(x.period)}：${rate(x.rate)}`).join('；');
  const redemption = tiers(fee.redemption) || '未标明';
  const service = fee.serviceTiers?.length ? tiers(fee.serviceTiers) : rate(fee.service);
  return [rate(fee.management), rate(fee.custody), service, rate(total), purchase, redemption];
}

/** Codes listed in the report, i.e. buyable in at least one channel. */
export const buyableCodes = (snapshot) =>
  buildDailyPurchaseSummary(snapshot).sections.flatMap((s) => s.funds.map((f) => f.code));

/** Sort value of a limit: open without a stated limit first, closed last. */
const limitRank = (text, amount) => (text === '关闭' ? -1 : amount ?? Number.MAX_VALUE);

/** Agent limit, high to low; ties by direct limit, then by code. */
const byAgentLimit = (a, b) =>
  b.agentRank - a.agentRank || b.directRank - a.directRank || a.f.code.localeCompare(b.f.code);

export function buildReport({ prev, snapshot, diff, calendar, failed = [], otherErrors = 0, fees = {}, feeFailed = [] }) {
  const summary = buildDailyPurchaseSummary(snapshot);
  const byCode = new Map(snapshot.funds.map((f) => [f.code, f]));
  const { distribution: agent, direct } = summary.totals;
  const lines = [
    `QDII 申购限额日报 ${snapshot.as_of}（采集时间：北京时间 ${snapshot.generated_at}）`,
    `代销渠道（天天基金、支付宝等）：${agent.count} 只可申购，每日限额合计 ${money(agent.amount)}`,
    `直销渠道（基金公司官网或APP）：${direct.count} 只可申购，每日限额合计 ${money(direct.amount)}`,
    '',
    prev
      ? `【变动】与 ${prev.generated_at} 相比：变动 ${diff.changes.length} 只，新增 ${diff.added.length} 只，移除 ${diff.removed.length} 只`
      : '【变动】没有历史数据，本次作为基线',
  ];
  for (const c of diff.changes) {
    const parts = c.fields.map(
      (f) => `${FIELD_LABEL[f.field]} ${showValue(f.field, f.old_val)} → ${showValue(f.field, f.new_val)}`
    );
    lines.push(`- [${SEVERITY_LABEL[c.severity]}] ${c.code} ${c.name}：${parts.join('；')}`);
  }
  for (const a of diff.added) lines.push(`- [新增] ${a.code} ${a.name}：${showValue('status', a.status)}`);
  for (const r of diff.removed) lines.push(`- [移除] ${r.code} ${r.name}`);

  const cell = (f, channel, text) => {
    if (text === '关闭') return '关闭';
    const v = channel === 'direct' ? f.direct_limit_amount : f.limit_amount;
    return typeof v === 'number' ? money(v) : '开放（额度未标明）';
  };
  for (const s of summary.sections) {
    const rows = s.funds
      .map((x) => {
        const f = byCode.get(x.code);
        return {
          f,
          agent: cell(f, 'agent', x.distributionText),
          direct: cell(f, 'direct', x.directText),
          agentRank: limitRank(x.distributionText, f.limit_amount),
          directRank: limitRank(x.directText, f.direct_limit_amount),
        };
      })
      .sort(byAgentLimit);
    lines.push('', `【${TARGETS[s.key]}】可申购 ${rows.length} 只`);
    lines.push('', mdRow(HEADER), mdRow(HEADER.map(() => '---')));
    for (const r of rows) {
      const [name, shareClass] = splitClass(r.f.name);
      lines.push(
        mdRow([r.f.code, name + (r.f.limit_group ? ' ※' : ''), shareClass, r.agent, r.direct, ...feeCells(fees[r.f.code])])
      );
    }
  }
  lines.push(
    '',
    '※ 该基金各类份额合并计算每日限额',
    '本日报不包含 T 类份额。',
    '年费合计 = 管理费 + 托管费 + 销售服务费，每日从基金净值中扣除，不需要另外支付；销售服务费按持有时间分档时，按第一档计算；未标明的项目按 0 计算。',
    '申购费为最低金额档的费率，“优惠”指天天基金优惠费率；赎回费为天天基金公布的费率；直销渠道的实际费率可能不同，以基金公司为准。'
  );
  if (failed.length) lines.push(`警告：${failed.length} 只基金页面抓取失败，沿用旧数据：${failed.join('、')}`);
  if (otherErrors) lines.push(`警告：${otherErrors} 项公告或目录检查失败，直销限额可能不是最新`);
  if (feeFailed.length) {
    lines.push(`警告：${feeFailed.length} 只基金费率更新失败，显示旧费率或“暂无”：${feeFailed.join('、')}`);
  }
  if (calendar.source !== 'szse') lines.push('警告：无法访问交易所日历，仅按周一至周五判断，今天可能是节假日。');
  return lines.join('\n');
}

async function main() {
  const force = process.argv.includes('--force');
  const save = !process.argv.includes('--no-save');
  const today = todayStr();

  const calendar = await checkTradingDay(today);
  if (!calendar.open && !force) {
    console.log(`状态：非交易日\n${today} 不是A股交易日，今天不采集。`);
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
      throw new Error(`${raw.funds.length} 只基金中有 ${failed.length} 只页面抓取失败，结果不可信，未保存数据`);
    }

    const snapshot = carryOverFailed(prev, raw, failed);
    const shown = withoutTClass(snapshot);
    const diff = prev ? findChanges(withoutTClass(prev), shown) : { changes: [], added: [], removed: [] };
    const otherErrors = raw.collect_errors.length - failed.length;
    const feeFile = path.join(dataDir, 'fees.json');
    const { fees, failed: feeFailed } = await collectFees(buyableCodes(shown), {
      cacheFile: feeFile,
      saveFile: save ? feeFile : null,
    });
    const report = buildReport({ prev, snapshot: shown, diff, calendar, failed, otherErrors, fees, feeFailed });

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
    console.log(`状态：成功\n${report}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.env.TZ = 'Asia/Shanghai'; // all dates in this project are Beijing dates
  main().catch((e) => {
    console.log(`状态：失败\n${e.message}`);
    process.exitCode = 1;
  });
}
