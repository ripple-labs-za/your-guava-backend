const { CHAT_SYSTEM_PROMPT, fencedJson } = require('./prompts');
const { PREP_QUESTION, PREP_SYSTEM, prepContext } = require('./prep');

const SYSTEM = CHAT_SYSTEM_PROMPT + [
  '',
  'Answer in at most 90 words. Only use figures in the current records, never old answers.',
  'Missing items and dates are unknown, never zero. If unavailable, explain the gap and give one next step, no figures.',
  'Keep the supplied scope and period. Never extend a ranking to the entire menu or guess causes.',
  'If checkMenu is true, recommend checking item mapping. Never turn a forecast into an order without stock counts.',
].join(' ');

const money = n => Math.round(n * 100) / 100;
const dayKey = (date, offset) => new Date(Date.parse(date) + offset * 86400000).toISOString().slice(0, 10);
const words = text => ' ' + text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' ';

function productsIn(ctx, text) {
  const query = words(text);
  const names = new Set([
    ...ctx.topItems90d.map(item => item.name),
    ...ctx.upcomingForecasts.flatMap(day => (day.topItems || []).map(item => item.itemName)),
  ]);
  const matched = [...names].filter(Boolean).filter(name => {
    const value = words(name).trim();
    return value && (query.includes(' ' + value + ' ') || query.includes(' ' + value + 's '));
  });
  return matched.filter(name => !matched.some(other => other !== name && words(other).trim().length > words(name).trim().length
    && words(other).includes(words(name))));
}

// The source is capped to the most recent 120 location-days. Never compare a
// partial window against a full one, or count a missing day as zero sales.
function completedPeriods(ctx, days, compare) {
  const today = ctx.currentDate.date;
  const period = end => {
    const from = dayKey(today, end - days);
    const to = dayKey(today, end - 1);
    const rows = (ctx.dailyRevenue90d || []).filter(row => row.date >= from && row.date <= to);
    const expected = days * ctx.locations.length;
    if (rows.length !== expected || new Set(rows.map(r => JSON.stringify([r.location, r.date]))).size !== expected
      || !rows.every(r => Number.isFinite(r.revenue) && Number.isFinite(r.transactions))) return null;
    return { from, to, revenue: money(rows.reduce((n, row) => n + row.revenue, 0)),
      transactions: rows.reduce((n, row) => n + row.transactions, 0) };
  };
  const current = period(0);
  const previous = compare && period(-days);
  if (!current || (compare && !previous)) return { unavailable: 'Incomplete sales coverage. Check Data Health and closed days.' };
  if (!compare) return { current };
  return { current, previous, revenueChange: money(current.revenue - previous.revenue),
    transactionChange: current.transactions - previous.transactions };
}

function forecast(ctx, question, products) {
  const today = ctx.currentDate.date;
  const selected = ctx.upcomingForecasts.filter(day => question.includes(day.date)
    || question.includes(day.relativeDay) || (day.dayOfWeek && question.includes(day.dayOfWeek.toLowerCase()))
    || (/weekend/.test(question) && ['Saturday', 'Sunday'].includes(day.dayOfWeek))
    || (/\bweek\b/.test(question) && !/weekend/.test(question)));
  const rows = selected.map(day => {
    const date = day.date;
    if (day.status === 'closed') return { date, unavailable: 'Closed' };
    if (day.status !== 'ready' || !(day.topItems || []).length || !Number.isFinite(day.staleDays) || day.staleDays > 30) {
      return { date, unavailable: 'Missing, incomplete or stale forecast. Check Planning and import fresh sales.' };
    }
    if (!products.length && /revenue|takings|sales|week/.test(question)) {
      return Number.isFinite(day.totalPredictedRevenue) ? { date, predictedRevenue: day.totalPredictedRevenue }
        : { date, unavailable: 'Missing revenue' };
    }
    const items = products.length ? day.topItems.filter(row => products.includes(row.itemName)) : day.topItems.slice(0, 6);
    if (items.length < products.length || items.some(row => !Number.isFinite(row.predictedQty))) {
      return { date, unavailable: 'Product missing from leading items. Check Planning.' };
    }
    return { date, items };
  });
  return { today, cafe: ctx.activeLocation?.name, checkMenu: Boolean(ctx.menuItemIssues?.length),
    ...(rows.length ? { forecasts: rows } : { unavailable: 'Specify a date in the next seven days shown in Planning.' }) };
}

function focusedContext(ctx, messages) {
  const questions = messages.filter(m => m.role === 'user').map(m => m.content.toLowerCase());
  const current = questions.at(-1);
  let products = productsIn(ctx, current);
  const follow = /^(and|what about|how about|why|which ones|those|them|instead|also)\b/.test(current)
    || (products.length && current.split(/\s+/).length <= 3);
  const earlier = follow ? questions.slice(0, -1).reverse().find(q => /prep|tomorrow|sold|sales|forecast|underperform|days|busiest/.test(q)) : '';
  const changedDate = /\b(today|tomorrow|yesterday|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(current);
  if (earlier && !products.length && changedDate) products = productsIn(ctx, earlier);
  const question = earlier && !changedDate ? current + ' ' + earlier : current;
  const scope = { scope: 'All authorised locations', asOf: ctx.currentDate.date };
  const menu = { ...scope, checkMenu: Boolean(ctx.menuItemIssues?.length) };
  const result = records => ({ records, system: SYSTEM });
  const missing = unavailable => result({ unavailable });
  if (question.includes(PREP_QUESTION.toLowerCase()) && !/today|yesterday|next week/.test(current)) {
    if (earlier && !products.length && /about/.test(current)) return missing('Product not identified in leading items. Check Planning.');
    return { records: prepContext(ctx, products), system: PREP_SYSTEM, standalone: products.length > 0 };
  }
  if (/busiest|hour|window|staff|rush/.test(question)) {
    return result({ cafe: ctx.activeLocation?.name, timezone: ctx.currentDate.timezone,
      busiestHours90d: [...(ctx.activeLocationHourPattern90d || [])].sort((a, b) => b.transactions - a.transactions).slice(0, 5),
      excluded: ctx.activeLocationHourCoverage90d });
  }
  if (/event/.test(question)) return result({ cafe: ctx.activeLocation?.name, events: (ctx.upcomingEvents || [])
    .slice(0, 6).map(({ date, name, impact }) => ({ date, name, impact })) });
  if (/forecast|prep|tomorrow|weekend|next week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|how many.*today|\d{4}-\d\d-\d\d/.test(question)
    || (products.length && /today/.test(question) && !/sold|sell/.test(question))) {
    if (!products.length && /\bhow many\b/.test(question) && !/items|products/.test(question)) {
      return missing('Product not identified among forecast leaders. Check the name in Planning.');
    }
    return result(forecast(ctx, question, products));
  }
  const days = Number(question.match(/\b(\d{1,3})\s*days?\b/)?.[1] || (/yesterday/.test(question) ? 1 : 0));
  if (/underperform|declin|slower/.test(question) || (days === 30 && products.length)) {
    const periods = completedPeriods(ctx, 30, true);
    if (periods.unavailable) return result(periods);
    const rows = (ctx.leadingItemChanges30d || []).filter(r => products.length ? products.includes(r.name) : r.change < 0)
      .sort((a, b) => a.change - b.change).slice(0, 6);
    if (!rows.length || rows.length < products.length) return missing('No matching changes among leading items seen in both periods.');
    return result({ ...menu, comparableLeadersLast30DaysVsPrior30: rows });
  }
  if (products.length && (days || /today|yesterday|week/.test(question))) return missing('Item sales unavailable for that date range. Check Performance.');
  if (days) return result({ ...scope, ...completedPeriods(ctx, days, /change|compar|versus|trend|vs\b/.test(question)) });
  if (/location|branch|cafes/.test(question)) return result({ ...scope, locations90d: ctx.locationPerformance90d?.slice(0, 8) });
  if (/payment|card|cash/.test(question)) return result({ ...scope, paymentMethods90d: ctx.paymentMethods90d });
  if (/today/.test(question)) return missing('Today is still in progress. Check Performance for sales so far.');
  if (/sold|sell|product|item|drink|menu|popular|best/.test(question) || products.length) {
    return result({ ...menu, topItems90d: products.length ? ctx.topItems90d.filter(r => products.includes(r.name)) : ctx.topItems90d.slice(0, 8) });
  }
  const { transactionCount, totalRevenue, avgBasket } = ctx.dataset;
  return result({ ...scope, summary90d: { transactionCount, totalRevenue, avgBasket } });
}

// These messages are derived from server checks, never model output or POS labels.
function dataGap(records) {
  if (records.unavailable) {
    return records.unavailable + (/[.!?]$/.test(records.unavailable) ? '' : '. Check Planning for a current forecast.');
  }
  if (records.forecasts?.some(day => day.unavailable)) {
    return 'Some requested forecasts are unavailable. Check open days and recent sales in Planning.';
  }
  if (records.events?.length === 0) return 'No upcoming events are recorded for this café.';
  if (['busiestHours90d', 'locations90d', 'paymentMethods90d', 'topItems90d'].some(key => records[key]?.length === 0)) {
    return 'No matching sales records were found. Check your imports in Data Health.';
  }
  return null;
}

function focusedRequest(ctx, messages) {
  const { records, system, standalone } = focusedContext(ctx, messages);
  const json = fencedJson(records);
  const gap = json.length > 2400 ? 'Too many records. Ask for one product or day.' : dataGap(records);
  return {
    system, standalone,
    json: json.length <= 2400 ? json : fencedJson({ unavailable: gap }),
    ...(gap ? { localAnswer: gap + ' No credits used.' } : {}),
  };
}

module.exports = { focusedRequest };
