/* 股息页签纯函数：新股测算 / 抗跌测算 / 价格统计 / 分红日历 / 持仓统计。
 * 无DOM、无网络。服务器用它解析东财分红明细，网页端用它做全部计算；口径只有这一份。 */
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.DividendCore = factory()
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DAY = 86400000
  const DROPS = [0, -0.05, -0.10, -0.20]
  const pad = n => String(n).padStart(2, '0')
  function num (v) {
    return v != null && String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null
  }
  function round (v, d) { return v == null ? null : Math.round(v * Math.pow(10, d)) / Math.pow(10, d) }
  function validDate (s) { return /^\d{4}-\d{2}-\d{2}/.test(String(s || '')) && Number.isFinite(Date.parse(String(s).slice(0, 10) + 'T00:00:00+08:00')) }
  function toTime (s) { return Date.parse(String(s).slice(0, 10) + 'T00:00:00+08:00') }
  const isDone = r => r.state === 'done' && validDate(r.ex) && num(r.dps) > 0

  /* 任意写法 → 腾讯行情代码。A股/基金按首位推断交易所，港股补齐5位。认不出返回null。 */
  function resolveSymbol (input) {
    const s = String(input || '').trim().toLowerCase().replace(/\s+/g, '')
    if (!s) return null
    let m = s.match(/^(sh|sz)(\d{6})$/) || s.match(/^(\d{6})\.(sh|sz)$/)
    if (m) { const ex = (m[1] === 'sh' || m[2] === 'sh') ? 'sh' : 'sz', n = m[1].length === 6 ? m[1] : m[2]; return a(ex, n) }
    if ((m = s.match(/^(\d{6})$/))) { const f = m[1][0]; return a(f === '0' || f === '1' || f === '2' || f === '3' ? 'sz' : 'sh', m[1]) }
    if ((m = s.match(/^hk(\d{1,5})$/))) return h(m[1])
    if ((m = s.match(/^(\d{1,5})(\.hk)?$/))) return h(m[1]) /* 六位才是A股；其余1-5位数字一律按港股（8083→hk08083） */
    return null
    function a (ex, n) { return { sym: ex + n, market: 'A', code: n + (ex === 'sh' ? '.SH' : '.SZ') } }
    function h (n) { n = String(n).padStart(5, '0'); return { sym: 'hk' + n, market: 'HK', code: n + '.HK' } }
  }

  /* 东财A股分红明细 → 统一记录。每10股派息换算成每股；已实施=有除息日。 */
  function parseARows (rows) {
    const out = []
    for (const r of rows || []) {
      const per10 = num(r.PRETAX_BONUS_RMB)
      if (per10 == null || per10 <= 0) continue
      const progress = String(r.ASSIGN_PROGRESS || '')
      const ex = r.EX_DIVIDEND_DATE, done = /实施/.test(progress) && validDate(ex)
      out.push({ ex: done ? String(ex).slice(0, 10) : null, dps: round(per10 / 10, 6), cur: 'CNY', period: String(r.REPORT_DATE || '').slice(0, 10), progress, state: done ? 'done' : 'plan' })
    }
    return out
  }
  /* 东财港股分红明细 → 统一记录（港元口径，人民币宣派按汇率折回）。 */
  function parseHKRows (rows, fx, parseAmount) {
    const out = []
    for (const r of rows || []) {
      const p = parseAmount ? parseAmount(r.PLAN_EXPLAIN) : null
      if (!p || !(p.amt > 0)) continue
      const dps = p.cur === 'HKD' ? p.amt : p.amt / fx
      const progress = String(r.ASSIGN_PROGRESS || '')
      const ex = r.EX_DIVIDEND_DATE, done = /实施/.test(progress) && validDate(ex)
      out.push({ ex: done ? String(ex).slice(0, 10) : null, dps: round(dps, 6), cur: 'HKD', period: String(r.ASSIGN_PERIOD || ''), progress, state: done ? 'done' : 'plan' })
    }
    return out
  }

  /* 近12个月已实施合计 + 连续分红年数。零值=近12个月确无已实施除息。 */
  function trailing (list, now) {
    const at = now == null ? Date.now() : (typeof now === 'number' ? now : toTime(now))
    const cut = at - 365 * DAY, parts = []
    let dps = 0
    for (const r of list || []) {
      if (!isDone(r) || toTime(r.ex) < cut || toTime(r.ex) > at) continue
      dps += r.dps; parts.push(r)
    }
    dps = round(dps, 6)
    /* 连续分红年数：从最近一个除息年份往前数；最近一次除息已在两年前以前则视为中断。 */
    const years = [...new Set((list || []).filter(isDone).map(r => r.ex.slice(0, 4)))].sort().reverse()
    let streak = 0
    for (const y of years) { if (streak === 0 || Number(years[streak - 1]) - Number(y) === 1) streak++; else break }
    const thisYear = String(new Date(at + 8 * 3600000).getUTCFullYear())
    if (years.length && Number(years[0]) < Number(thisYear) - 1) streak = 0
    return { dps, parts, streak, lastEx: years.length ? (list || []).filter(isDone).map(r => r.ex).sort().reverse()[0] : null }
  }
  /* 去年同期（上一个12个月窗口）合计，用于“较前一年增减”。 */
  function priorYear (list, now) {
    const at = now == null ? Date.now() : (typeof now === 'number' ? now : toTime(now))
    const hi = at - 365 * DAY, lo = hi - 365 * DAY
    let dps = 0
    for (const r of list || []) { if (isDone(r) && toTime(r.ex) >= lo && toTime(r.ex) < hi) dps += r.dps }
    return round(dps, 6)
  }

  /* 新股测算：按整手买入。税率r为小数（0.2=20%），null表示按免税。 */
  function calcNew (amount, price, dps, lot, tax) {
    const a = num(amount), p = num(price), d = num(dps), l = num(lot)
    if (!(a > 0) || !(p > 0) || d == null || d < 0 || !(l >= 1)) return null
    const shares = Math.floor(a / (p * l)) * l
    const invest = shares * p, gross = shares * d, r = tax == null ? 0 : tax
    return { shares, invest, gross: round(gross, 2), net: round(gross * (1 - r), 2), tax: round(gross * r, 2),
      yieldPct: p > 0 ? d / p * 100 : null, costYieldPct: invest > 0 ? gross / invest * 100 : null, affordable: shares > 0 }
  }

  /* 股价下跌，分红能抵多少：按测算股数计的全年结果（未计税费提示由调用方给出）。 */
  function dropTable (shares, price, dps, tax) {
    const r = tax == null ? 0 : tax, netDiv = shares * dps * (1 - r)
    return DROPS.map(d => {
      const loss = shares * price * d
      return { drop: d, price: price * (1 + d), loss: round(loss, 2), div: round(netDiv, 2), total: round(loss + netDiv, 2), breakeven: loss + netDiv >= 0 }
    })
  }

  /* 近一年收盘统计：中位数与最大回撤。closes=[{d,c}]，取最近n根。 */
  function priceStats (closes, n) {
    const rows = (closes || []).map(x => ({ d: x.d, c: num(x.c) })).filter(x => x.c > 0)
    const use = Number.isFinite(n) && n > 0 ? rows.slice(-Math.floor(n)) : rows
    if (!use.length) return null
    const sorted = use.map(x => x.c).sort((a, b) => a - b), m = sorted.length
    const median = m % 2 ? sorted[(m - 1) / 2] : (sorted[m / 2 - 1] + sorted[m / 2]) / 2
    let peak = -Infinity, maxDD = 0
    for (const x of use) { if (x.c > peak) peak = x.c; const dd = x.c / peak - 1; if (dd < maxDD) maxDD = dd }
    return { median, maxDrawdownPct: maxDD * 100, days: use.length, from: use[0].d, to: use[use.length - 1].d }
  }

  /* 分红日历：过去年份按实际除息日；未来年份按近12个月除息日整体后移一年估算。金额=股数×每股分红×汇率。 */
  function calendar (list, year, shares, fx, now) {
    const at = now == null ? Date.now() : (typeof now === 'number' ? now : toTime(now))
    const thisYear = Number(new Date(at + 8 * 3600000).getUTCFullYear()), rate = fx == null ? 1 : fx
    const monthly = Array(12).fill(0), records = []
    const add = (date, dps, state) => {
      const d = new Date(date.slice(0, 10) + 'T00:00:00+08:00'), m = d.getUTCMonth(), amount = shares * dps * rate
      if (m < 0 || m > 11) return
      monthly[m] += amount; records.push({ date: date.slice(0, 10), month: m, dps, amount: round(amount, 2), state })
    }
    if (year <= thisYear) {
      for (const r of (list || [])) if (isDone(r) && r.ex.slice(0, 4) === String(year)) add(r.ex, r.dps, 'actual')
    } else {
      const cut = at - 365 * DAY
      for (const r of (list || [])) if (isDone(r) && toTime(r.ex) >= cut && toTime(r.ex) <= at) add((Number(r.ex.slice(0, 4)) + 1) + r.ex.slice(4), r.dps, 'estimate')
    }
    const total = round(monthly.reduce((s, v) => s + v, 0), 2)
    return { monthly: monthly.map(v => round(v, 2)), total, records: records.sort((a, b) => a.date < b.date ? -1 : 1) }
  }

  /* 持有期间已过除息日的分红（按当前股数估算，税后）。since为持有起始日。 */
  function recovered (list, since, shares, fx, tax, now) {
    if (!validDate(since)) return null
    const at = now == null ? Date.now() : (typeof now === 'number' ? now : toTime(now)), start = toTime(since), r = tax == null ? 0 : tax
    let gross = 0
    for (const x of (list || [])) { if (isDone(x)) { const t = toTime(x.ex); if (t >= start && t <= at) gross += x.dps } }
    gross *= shares * (fx == null ? 1 : fx)
    return { gross: round(gross, 2), net: round(gross * (1 - r), 2), count: (list || []).filter(isDone).filter(x => { const t = toTime(x.ex); return t >= start && t <= at }).length }
  }

  return { DROPS, resolveSymbol, parseARows, parseHKRows, trailing, priorYear, calcNew, dropTable, priceStats, calendar, recovered }
})
