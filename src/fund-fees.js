/**
 * Fund fees from the Tiantian fee page (fundf10 jjfl_{code}.html):
 * yearly running fees, purchase fee (original and Tiantian discount) and redemption tiers.
 * Fees rarely change, so results are cached and an old value is used if the page fails.
 */
import { fetchRaw } from './collectors.js';
import { readJson, todayStr, writeJson } from './store.js';

const PCT = /^[\d.]+%$/;
const pct = (t) => (PCT.test(t || '') ? Number(t.slice(0, -1)) : null);

const tokenize = (html) =>
  String(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+>/g, '|')
    .replace(/&nbsp;/g, ' ')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);

/** Returns null when the page has no running-fee section. */
export function parseFeePage(html) {
  const t = tokenize(html);
  const start = t.indexOf('运作费用');
  if (start < 0) return null;
  const yearly = (label) => {
    const i = t.indexOf(label, start);
    return i < 0 ? null : pct((t[i + 1] || '').replace('（每年）', ''));
  };
  const management = yearly('管理费率');
  const custody = yearly('托管费率');
  if (management === null || custody === null) return null;

  // Some share classes (e.g. T) charge the service fee by holding time:
  // "销售服务费率 | 小于等于365天 | 0.20% | 大于365天 | 0.00%". `service` is then the first-year rate.
  let service = yearly('销售服务费率');
  const serviceTiers = [];
  if (service === null) {
    const s = t.indexOf('销售服务费率', start);
    if (s >= 0) {
      for (let i = s + 1; /天|年|月/.test(t[i] || '') && PCT.test(t[i + 1] || ''); i += 2) {
        serviceTiers.push({ period: t[i], rate: pct(t[i + 1]) });
      }
    }
    if (serviceTiers.length) service = serviceTiers[0].rate;
  }

  // Purchase fee: only the first (smallest amount) tier matters under these daily limits.
  // Rows are "小于100万元 | 1.30% | 0.13%" (original, discount) or "--- | 0.00%".
  let purchase = null;
  let discount = null;
  const p = t.findIndex((x, i) => i > start && x === '申购费率' && t[i + 1] === '适用金额');
  if (p >= 0) {
    let i = p + 2;
    while (i < t.length && i < p + 10 && !PCT.test(t[i])) i++;
    purchase = pct(t[i]);
    discount = purchase === null ? null : pct(t[i + 1]);
  }

  const redemption = [];
  const r = t.findIndex((x, i) => i > start && x === '赎回费率' && t[i + 1] === '适用期限');
  if (r >= 0) {
    for (let i = r + 3; PCT.test(t[i + 1] || ''); i += 2) redemption.push({ period: t[i], rate: pct(t[i + 1]) });
  }
  return { management, custody, service, serviceTiers, purchase, discount, redemption };
}

const ageDays = (from, to) => (Date.parse(to) - Date.parse(from)) / 86400000;

/** Returns { fees: {code: fee}, failed: [code] }. `failed` = the page failed today, cached or not. */
export async function collectFees(codes, { cacheFile, saveFile = cacheFile, maxAgeDays = 7, concurrency = 3, fetchImpl = fetchRaw } = {}) {
  const cache = readJson(cacheFile, {});
  const today = todayStr();
  const queue = codes.filter((c) => !cache[c] || ageDays(cache[c].fetched, today) >= maxAgeDays);
  const failed = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length) {
      const code = queue[cursor++];
      try {
        const { text } = await fetchImpl(`https://fundf10.eastmoney.com/jjfl_${code}.html`, {
          retries: 5,
          timeoutMs: 15000,
          referer: `https://fund.eastmoney.com/${code}.html`,
          jitterMs: 150,
        });
        const fee = parseFeePage(text);
        if (!fee) throw new Error('fee section not found');
        cache[code] = { ...fee, fetched: today };
      } catch {
        failed.push(code);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  if (saveFile && queue.length > failed.length) writeJson(saveFile, cache);
  return { fees: Object.fromEntries(codes.filter((c) => cache[c]).map((c) => [c, cache[c]])), failed: failed.sort() };
}
