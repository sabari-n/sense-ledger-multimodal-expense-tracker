import { monthRange } from '../../src/agent/dates.js';

/*
 * The ground truth for agent evals.
 *
 * Expected answers are computed in plain JS from the rows of the pinned sample ledger
 * (db/seed-sample.js#buildSampleLedger), not through the agent's tools or their SQL. A bug in
 * a tool's date handling, filters or balance maths therefore shows up as a failed case instead
 * of being baked into the expected value.
 *
 * Periods are always explicit ({ month } / { year } / { from, to }), never "last_month": the
 * cases are written against a fixed "today", so they spell the dates out.
 */

const round2 = (n) => Math.round(n * 100) / 100;
const lc = (s) => (s == null ? '' : String(s).toLowerCase());

/** { month: 'YYYY-MM' } | { year: 'YYYY' } | { from: 'YYYY-MM-DD', to?: 'YYYY-MM-DD' } → inclusive range. */
function rangeOf(p, today) {
  if (p.month) return monthRange(p.month);
  if (p.year) return { start: `${p.year}-01-01`, end: `${p.year}-12-31` };
  if (p.from) return { start: p.from, end: p.to || today };
  throw new Error(`oracle: a period is required (month, year or from/to), got ${JSON.stringify(p)}`);
}

/**
 * @param {{ rows: object[] }} ledger  from buildSampleLedger()
 * @param {{ today: string, accounts: { name: string, include_in_total?: boolean }[] }} opts
 */
export function createOracle(ledger, { today, accounts }) {
  const rows = ledger.rows;

  /** Rows the agent would count: never opening balances / adjustments, as in tools/common/sql.js. */
  function select({ type = 'expense', category, subcategory, account, ...period }) {
    const { start, end } = rangeOf(period, today);
    return rows.filter((r) =>
      r.source !== 'adjustment' &&
      r.type === type &&
      r.date >= start && r.date <= end &&
      (!category || lc(r.category) === lc(category)) &&
      (!subcategory || lc(r.subcategory) === lc(subcategory)) &&
      (!account || lc(r.account) === lc(account) || lc(r.toAccount) === lc(account)));
  }

  const total = (filter) => round2(select(filter).reduce((s, r) => s + r.amount, 0));
  const count = (filter) => select(filter).length;

  /** Totals per key, largest first. `by` = category | subcategory | account | month. */
  function groups(by, filter) {
    const keyOf = { category: (r) => r.category, subcategory: (r) => r.subcategory || '(none)', account: (r) => r.account, month: (r) => r.date.slice(0, 7) }[by];
    const map = new Map();
    for (const r of select(filter)) map.set(keyOf(r), (map.get(keyOf(r)) || 0) + r.amount);
    return [...map].map(([key, sum]) => ({ key, total: round2(sum) })).sort((a, b) => b.total - a.total);
  }

  /** Matching rows, largest first (ties: newest first) or newest first. */
  function list(filter, { sort = 'date', limit = 10 } = {}) {
    const byDate = (a, b) => b.at - a.at;
    const cmp = sort === 'amount' ? (a, b) => b.amount - a.amount || byDate(a, b) : byDate;
    return select(filter).sort(cmp).slice(0, limit);
  }

  /** Balance per account, every row included (opening balances too), as expense.repository#getAccountTotals. */
  function balances() {
    const bal = new Map(accounts.map((a) => [a.name, 0]));
    for (const r of rows) {
      if (r.type === 'income') bal.set(r.account, (bal.get(r.account) || 0) + r.amount);
      else bal.set(r.account, (bal.get(r.account) || 0) - r.amount);
      if (r.toAccount) bal.set(r.toAccount, (bal.get(r.toAccount) || 0) + r.amount);
    }
    return Object.fromEntries([...bal].map(([k, v]) => [k, round2(v)]));
  }

  const balance = (account) => balances()[account];

  function netBalance() {
    const all = balances();
    return round2(accounts.filter((a) => a.include_in_total !== false).reduce((s, a) => s + (all[a.name] || 0), 0));
  }

  /** Accounts sorted lowest balance first. */
  const lowestAccounts = () => Object.entries(balances()).sort((a, b) => a[1] - b[1]).map(([name, value]) => ({ name, value }));

  return { today, total, count, groups, list, balances, balance, netBalance, lowestAccounts };
}
