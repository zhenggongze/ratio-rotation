// MACD半红轮动 回测引擎 v2
// 规则：只看 512480 的日线 MACD(12,26,9)
//   金叉（前一日 DIF<=DEA 且当日 DIF>DEA）→ 次日开盘满仓 512480
//   死叉（前一日 DIF>=DEA 且当日 DIF<DEA）→ 次日开盘卖出 512480，同一开盘价满仓买入 515450
//   持有 515450 期间不看 MACD，等下一个金叉再换回 512480
// 始终满仓、不留现金（除一字板买不进时短暂持现金）、不加杠杆
// 成本：每笔成交额 0.05% 单边（一次满仓换仓 ≈ 扣 0.10%）
// 一字板：high==low 视为买不进/卖不出，顺延次日重试
// 回测区间：2020-02-26（515450 数据起点）起，起始日按当日 MACD 状态建仓
//
// ===== 数据口径（v2 修正）=====
// 1) 512480 无分红，只有两次 1:2 份额拆分（2021-03-29、2026-07-03）。
//    MACD 与收益均用"后复权 hfq"计算（价格量级 1~3 元，精度最高；腾讯前复权把价格压到
//    0.25~0.73 元且只保留 3 位小数，舍入噪声会在 DIF≈DEA 附近制造假金叉/假死叉）。
//    展示用前复权 = 后复权 × (最新不复权收盘 / 最新后复权收盘)，MACD 值同比例缩放，
//    金叉/死叉日期与后复权完全一致（正比例缩放不改变交叉）。
// 2) 515450 分红再投：腾讯后复权(hfq)是"加性复权"——把每股分红直接加到价格上（含在
//    数值里但不再投），会低估总收益；这里用 不复权 bfq 价格 + 从 (hfq-bfq) 跳增推导出
//    的每股分红 D，自行构建"除息日收盘分红再投"的全收益序列 TR：
//        TR_d = TR_{d-1} × (close_d + D_d) / close_{d-1}
//    （已与独立来源"新浪不复权+自建复权"全收益序列逐日核对，2020-02-26~2026-09-30 最大差 0.0000%）
// 3) 2021-03-26 512480 因份额拆分停牌（腾讯/新浪无该日 K 线，baostock tradestatus=0），515450 正常交易：
//    交易日历取两标的行情日期的并集（含 3-26），停牌日 512480 价格沿用 3-25 收盘、不可买卖；
//    当日组合持有 515450，收益 0.00%。区间共 1660 个交易日（2020-02-26 ~ 2026-12-25）。
const fs = require('fs');
const path = require('path');

const DATA_PATH = path.join(__dirname, 'data', 'macd_data.json');
const OUT_PATH = path.join(__dirname, 'data', 'macd_rotation_data.json');

const START_DATE = '2020-02-26';
const COST = 0.0005; // 单边 0.05%
const TRADING_DAYS_PER_YEAR = 252;

function ema(values, n) {
  const k = 2 / (n + 1);
  const out = [];
  let e = values[0];
  out.push(e);
  for (let i = 1; i < values.length; i++) {
    e = values[i] * k + e * (1 - k);
    out.push(e);
  }
  return out;
}

function round(v, d) { const p = Math.pow(10, d); return Math.round(v * p) / p; }

function main() {
  const raw = JSON.parse(fs.readFileSync(DATA_PATH, 'utf-8'));
  const D = raw.data || {};
  const s512h = D.e512480_hfq, s512b = D.e512480_bfq;
  const s515h = D.e515450_hfq, s515b = D.e515450_bfq;
  if (!s512h || !s512h.length || !s512b || !s512b.length || !s515b || !s515b.length || !s515h || !s515h.length) {
    throw new Error('macd_data.json 缺少 e512480_hfq/e512480_bfq/e515450_hfq/e515450_bfq');
  }

  // ===== 512480：后复权价计算 MACD，再按最新比值缩放到前复权展示 =====
  const last512h = s512h[s512h.length - 1];
  const last512b = s512b.find(r => r.date === last512h.date);
  const qfqK = last512b.close / last512h.close; // 前复权系数（当前 ≈ 0.25）
  const closesH = s512h.map(r => r.close);
  const e12 = ema(closesH, 12);
  const e26 = ema(closesH, 26);
  const difH = closesH.map((_, i) => e12[i] - e26[i]);
  const deaH = ema(difH, 9);
  const histH = difH.map((d, i) => 2 * (d - deaH[i]));

  const b512Map = {};
  s512b.forEach(r => { b512Map[r.date] = r; });
  const m512 = {};
  const dates512 = s512h.map(r => r.date);
  s512h.forEach((r, i) => {
    m512[r.date] = {
      date: r.date,
      high: r.high, low: r.low, open: r.open, close: r.close,   // 后复权 OHLC（用于收益/一字板）
      bfqClose: b512Map[r.date] ? b512Map[r.date].close : null,
      qfqOpen: r.open * qfqK,
      qfqClose: r.close * qfqK,
      difH: difH[i], deaH: deaH[i],
      dif: difH[i] * qfqK, dea: deaH[i] * qfqK, hist: histH[i] * qfqK
    };
  });

  // ===== 515450：不复权价 + 分红再投全收益序列 =====
  const b515Map = {}, h515Map = {};
  s515b.forEach(r => { b515Map[r.date] = r; });
  s515h.forEach(r => { h515Map[r.date] = r; });
  const dates515 = s515b.map(r => r.date);

  // 私募推导每股分红：腾讯加性后复权 C = hfq - bfq，除息日 C 跳增一个 D
  const divMap = {};
  let prevC = null;
  for (const d of dates515) {
    if (!h515Map[d]) continue;
    const C = h515Map[d].close - b515Map[d].close;
    if (prevC !== null && C - prevC > 0.004) divMap[d] = +(C - prevC).toFixed(3);
    prevC = C;
  }
  // 515450 全收益序列（除息日收盘再投）
  const tr515 = {};
  tr515[dates515[0]] = 1;
  for (let i = 1; i < dates515.length; i++) {
    const d = dates515[i], p = dates515[i - 1];
    tr515[d] = tr515[p] * (b515Map[d].close + (divMap[d] || 0)) / b515Map[p].close;
  }

  // ===== 金叉 / 死叉（用后复权 hfq 原始浮点，含 2019-06-12 起预热段） =====
  const crossMap = {};
  for (let i = 1; i < dates512.length; i++) {
    const d = dates512[i];
    const prev = difH[i - 1] - deaH[i - 1];
    const cur = difH[i] - deaH[i];
    if (prev <= 0 && cur > 0) crossMap[d] = 'GOLD';
    else if (prev >= 0 && cur < 0) crossMap[d] = 'DEAD';
  }

  // ===== 交易日历：两标的行情日期的并集（自 START_DATE 起） =====
  // 2021-03-26：512480 因 1:2 份额拆分停牌（腾讯/新浪当日无 K 线，baostock tradestatus=0），
  // 但 515450 正常交易，当日仍是组合的交易日 → 必须计入（512480 沿用停牌前价格、不可买卖）。
  const allDatesSet = new Set([...dates512, ...dates515]);
  const dates = Array.from(allDatesSet).filter(d => d >= START_DATE).sort();
  if (!dates.length) throw new Error('无交易日');
  const baseDate = dates[0];
  // 含停牌日的行情序列：停牌日沿用上一实际交易日 OHLC，并标记 suspended（当日不可交易）
  const m512All = {};
  {
    let last = null;
    for (const d of dates) {
      if (m512[d]) { m512All[d] = Object.assign({}, m512[d], { suspended: false }); last = m512All[d]; }
      else if (last) m512All[d] = Object.assign({}, last, { date: d, suspended: true });
      else throw new Error('512480 在 ' + d + ' 及之前无行情');
    }
  }
  const b515All = {};
  {
    let last = null;
    for (const d of dates) {
      if (b515Map[d]) { b515All[d] = Object.assign({}, b515Map[d], { suspended: false }); last = b515All[d]; }
      else if (last) b515All[d] = Object.assign({}, last, { date: d, suspended: true });
      else throw new Error('515450 在 ' + d + ' 及之前无行情');
    }
  }

  // ===== 逐日回放（含独立份额账户校验） =====
  const records = [];
  const trades = [];
  let holding = (m512[baseDate].difH - m512[baseDate].deaH) > 0 ? '512480' : '515450';
  let target = holding;
  let asset = 1;
  let peak = 1, mdd = 0;

  // 每笔持有段的不含费累计净值（自入场开盘起）；curTrade 为当前尚未结算的调仓记录
  let segGrowth = 1;
  let curTrade = null;

  {
    const rec = {
      date: baseDate,
      close_512480: round(m512[baseDate].qfqClose, 3),
      close_515450: round(b515Map[baseDate].close, 3),
      dif: round(m512[baseDate].dif, 4),
      dea: round(m512[baseDate].dea, 4),
      hist: round(m512[baseDate].hist, 4),
      cross: crossMap[baseDate] || null,
      holding,
      daily_ret: 0,
      asset_value: 1,
      trade: null,
      note: null
    };
    records.push(rec);
  }

  for (let i = 1; i < dates.length; i++) {
    const d = dates[i];
    const p = dates[i - 1];
    const cur512 = m512All[d], prev512 = m512All[p];
    const cur515 = b515All[d], prev515 = b515All[p];
    const D515 = divMap[d] || 0;

    // 昨收确认的交叉 → 今日开盘目标持仓
    const prevCross = crossMap[p];
    if (prevCross === 'GOLD') target = '512480';
    else if (prevCross === 'DEAD') target = '515450';

    // 不可交易：一字板（high==low）或停牌（suspended）
    const yizi512 = cur512.suspended || cur512.high === cur512.low;
    const yizi515 = cur515.suspended || cur515.high === cur515.low;

    // 各腿因子（515 除息日：昨收持有者享 D；除息日开盘买入者不享 D）
    const sell512 = cur512.open / prev512.close;                 // 昨收持512 → 今开卖
    const sell515 = (cur515.open + D515) / prev515.close;        // 昨收持515 → 今开卖（含D）
    const buy512 = cur512.close / cur512.open;                   // 今开买512 → 今收
    const buy515 = cur515.close / cur515.open;                   // 今开买515 → 今收
    const hold512 = cur512.close / prev512.close;                // 昨收→今收 持512
    const hold515 = (cur515.close + D515) / prev515.close;       // 昨收→今收 持515（除息日含D再投）

    let ret = 0, traded = false, note = '';

    const canSell = holding === 'CASH' ? false : (holding === '512480' ? !yizi512 : !yizi515);
    const canBuy = target === '512480' ? !yizi512 : !yizi515;

    if (holding === target) {
      ret = (holding === '512480' ? hold512 : hold515) - 1;
    } else if (holding !== 'CASH') {
      if (canSell && canBuy) {
        const sellLeg = holding === '512480' ? sell512 : sell515;
        const buyLeg = target === '512480' ? buy512 : buy515;
        ret = sellLeg * Math.pow(1 - COST, 2) * buyLeg - 1;
        // 结算上一笔持有段（入场开盘 → 今日开盘卖出），不含费、含分红再投
        if (curTrade) {
          segGrowth *= sellLeg;
          curTrade.trade_ret = +(segGrowth - 1).toFixed(4);
          curTrade.exit_date = d;
          curTrade.is_open = false;
        }
        holding = target;
        traded = true;
        curTrade = {
          signal_date: p,
          exec_date: d,
          cross: prevCross,
          direction: target === '512480' ? 'BUY_512480' : 'BUY_515450',
          close_512480: round(cur512.qfqClose, 3),
          close_515450: round(cur515.close, 3),
          note: '',
          trade_ret: null,
          exit_date: null,
          is_open: true
        };
        trades.push(curTrade);
        segGrowth = buyLeg; // 新持有段：今日开盘 → 今日收盘
      } else if (!canSell) {
        // 原持仓一字板/停牌卖不出 → 不换仓，顺延
        ret = (holding === '512480' ? hold512 : hold515) - 1;
        note = holding + (cur512.suspended ? ' 停牌无法卖出，顺延' : ' 一字板卖不出，顺延');
        trades.push({
          signal_date: p, exec_date: d, cross: prevCross, direction: 'SKIPPED',
          close_512480: round(cur512.qfqClose, 3), close_515450: round(cur515.close, 3),
          note, trade_ret: null, exit_date: null, is_open: false
        });
      } else if (holding === '512480' && target === '515450') {
        // 卖 512480 成交，515450 一字涨停买不进 → 持现金等一天
        ret = sell512 * (1 - COST) - 1;
        if (curTrade) {
          segGrowth *= sell512;
          curTrade.trade_ret = +(segGrowth - 1).toFixed(4);
          curTrade.exit_date = d;
          curTrade.is_open = false;
          curTrade = null;
        }
        holding = 'CASH';
        note = '515450 一字涨停买不进，持现金等待';
      } else {
        // 金叉买 512480 遇一字涨停/停牌 → 不换仓，空等
        ret = hold515 - 1;
        note = cur512.suspended ? '512480 停牌无法买入，顺延' : '512480 一字涨停买不进，顺延';
        trades.push({
          signal_date: p, exec_date: d, cross: prevCross, direction: 'SKIPPED',
          close_512480: round(cur512.qfqClose, 3), close_515450: round(cur515.close, 3),
          note, trade_ret: null, exit_date: null, is_open: false
        });
      }
    } else if (holding === 'CASH') {
      // 持现金等买入
      const buyPx = target === '512480' ? cur512 : cur515;
      if (!(target === '512480' ? yizi512 : yizi515)) {
        const buyLeg = target === '512480' ? buy512 : buy515;
        ret = (1 - COST) * buyLeg - 1;
        holding = target;
        traded = true;
        curTrade = {
          signal_date: p, exec_date: d, cross: prevCross,
          direction: target === '512480' ? 'BUY_512480' : 'BUY_515450',
          close_512480: round(cur512.qfqClose, 3), close_515450: round(cur515.close, 3),
          note: '前日买不进，今日开盘补买', trade_ret: null, exit_date: null, is_open: true
        };
        trades.push(curTrade);
        segGrowth = buyLeg;
      } else {
        ret = 0;
        note = target + ' 仍一字涨停，继续持现金';
      }
    }

    asset = asset * (1 + ret);
    if (asset > peak) peak = asset;
    const dd = asset / peak - 1;
    if (dd < mdd) mdd = dd;

    const rec = {
      date: d,
      close_512480: round(cur512.qfqClose, 3),
      close_515450: round(cur515.close, 3),
      dif: round(cur512.dif, 4),
      dea: round(cur512.dea, 4),
      hist: round(cur512.hist, 4),
      cross: crossMap[d] || null,
      holding,
      daily_ret: +ret.toFixed(6),
      asset_value: +asset.toFixed(6),
      trade: traded ? (target === '512480' ? 'BUY_512480' : 'BUY_515450') : null,
      note: note || null
    };
    records.push(rec);

    if (holding === 'CASH') {
      // 现金期间无持有段
      segGrowth = 1;
    } else if (!traded) {
      // 非换仓日：持有段净值按不含费日收益累乘（无费日 gross == ret + 1 完全相等）
      if (curTrade) segGrowth *= (1 + ret);
    }
  }

  // 最后一笔持有段结算到最新收盘
  if (curTrade) {
    curTrade.trade_ret = +(segGrowth - 1).toFixed(4);
    curTrade.exit_date = records[records.length - 1].date;
    curTrade.is_open = true;
  }

  // ===== 独立校验：用份额账户重放一遍，必须与 asset 链完全一致 =====
  {
    let a = 1;
    let hold = (m512[baseDate].difH - m512[baseDate].deaH) > 0 ? '512480' : '515450';
    let tgt = hold;
    let s512 = hold === '512480' ? 1 / m512[baseDate].close : 0;
    let s515 = hold === '515450' ? 1 / b515Map[baseDate].close : 0;
    let cash = 0;
    for (let i = 1; i < dates.length; i++) {
      const d = dates[i], p = dates[i - 1];
      const c512 = m512All[d], p512 = m512All[p], c515 = b515All[d], p515 = b515All[p];
      const Dd = divMap[d] || 0;
      const pc = crossMap[p];
      if (pc === 'GOLD') tgt = '512480'; else if (pc === 'DEAD') tgt = '515450';
      const y512 = c512.suspended || c512.high === c512.low, y515 = c515.suspended || c515.high === c515.low;
      // 除息：昨收持有 515 的份额获现金分红（若今开仍持有或今开卖出都享受）
      if (hold === '515450' && Dd > 0) cash += s515 * Dd;
      if (hold !== tgt && hold !== 'CASH') {
        const canSell = hold === '512480' ? !y512 : !y515;
        const canBuy = tgt === '512480' ? !y512 : !y515;
        if (canSell && canBuy) {
          let proceeds = hold === '512480' ? s512 * c512.open : s515 * c515.open;
          s512 = 0; s515 = 0;
          proceeds += cash; cash = 0;
          proceeds *= Math.pow(1 - COST, 2);
          if (tgt === '512480') s512 = proceeds / c512.open; else s515 = proceeds / c515.open;
          hold = tgt;
        } else if (canSell && !canBuy && tgt === '515450') {
          // 卖 512 转现金
          let proceeds = s512 * c512.open + cash; cash = 0; s512 = 0;
          proceeds *= (1 - COST);
          cash = proceeds; hold = 'CASH';
        }
        // 其余顺延情形不换仓
      } else if (hold === 'CASH') {
        const canBuy = tgt === '512480' ? !y512 : !y515;
        if (canBuy) {
          let proceeds = cash; cash = 0;
          proceeds *= (1 - COST);
          if (tgt === '512480') s512 = proceeds / c512.open; else s515 = proceeds / c515.open;
          hold = tgt;
        }
      }
      // 515 分红再投：除息日收盘把现金分红按收盘价再买 515
      if (hold === '515450') {
        if (cash > 0) { s515 += cash / c515.close; cash = 0; }
      }
      const val = s512 * c512.close + s515 * c515.close + cash;
      // 校验只比较相对误差
      const exp = records[i].asset_value;
      if (Math.abs(val / exp - 1) > 2e-5) {
        throw new Error(`份额校验不一致 ${d}: 份额账户 ${val.toFixed(6)} vs 收益链 ${exp.toFixed(6)}`);
      }
      a = val;
    }
    console.log('份额账户校验通过，期末净值', a.toFixed(6), '（收益链', asset.toFixed(6) + '）');
  }

  // ===== 汇总指标 =====
  const first = records[0], last = records[records.length - 1];
  const totalRet = asset - 1;
  const days = records.length;
  const periods = days - 1; // 基准日不计收益，实际收益区间为 periods 个交易日
  const annualRet = Math.pow(1 + totalRet, TRADING_DAYS_PER_YEAR / periods) - 1;
  const realTrades = trades.filter(t => t.direction !== 'SKIPPED');

  // ===== 月度序列（走势图 & 收益率对比图） =====
  // 每月取最后一个交易日；起始月（2020-02）取基准日 2020-02-26，使"全部"区间收益与累计收益卡片口径一致
  const monthly = {};
  for (const r of records) {
    const k = r.date.slice(0, 7);
    monthly[k] = r; // 覆盖为当月最后一个交易日
  }
  monthly[baseDate.slice(0, 7)] = first;
  const monthKeys = Object.keys(monthly).sort();
  const base512 = first.close_512480, base515TR = tr515[first.date];
  const monthly_chart = monthKeys.map(k => {
    const r = monthly[k];
    return {
      date: k,
      close_512480: r.close_512480,
      close_515450: +tr515[r.date].toFixed(4),
      hold_512480: r.holding === '512480' ? 100 : (r.holding === '515450' ? 0 : 50)
    };
  });
  const return_comparison = monthKeys.map(k => {
    const r = monthly[k];
    return {
      date: k,
      strategy: +r.asset_value.toFixed(4),
      e512480: +(r.close_512480 / base512).toFixed(4),
      e515450: +(tr515[r.date] / base515TR).toFixed(4)
    };
  });

  // ===== 历年收益 =====
  const years = [...new Set(records.map(r => r.date.slice(0, 4)))].sort();
  const yearly_stats = [];
  for (const y of years) {
    const rows = records.filter(r => r.date.startsWith(y));
    const yTrades = realTrades.filter(t => t.exec_date.startsWith(y));
    const a0 = rows[0];
    const a1 = rows[rows.length - 1];
    const annual = rows.reduce((acc, r) => acc * (1 + r.daily_ret), 1) - 1;
    const priorIdx = records.indexOf(a0) - 1;
    let yp = priorIdx >= 0 ? records[priorIdx].asset_value : 1;
    let ydd = 0;
    for (const r of rows) {
      if (r.asset_value > yp) yp = r.asset_value;
      const dd = r.asset_value / yp - 1;
      if (dd < ydd) ydd = dd;
    }
    const ret512 = a1.close_512480 / (priorIdx >= 0 ? records[priorIdx].close_512480 : a0.close_512480) - 1;
    const trBase = priorIdx >= 0 ? tr515[records[priorIdx].date] : tr515[a0.date];
    const ret515 = tr515[a1.date] / trBase - 1;
    const goldN = yTrades.filter(t => t.cross === 'GOLD').length;
    const deadN = yTrades.filter(t => t.cross === 'DEAD').length;
    const d512 = rows.filter(r => r.holding === '512480').length;
    const d515 = rows.filter(r => r.holding === '515450').length;
    yearly_stats.push({
      year: y,
      annual_ret: +annual.toFixed(4),
      max_drawdown: +ydd.toFixed(4),
      trade_count: yTrades.length,
      gold_count: goldN,
      dead_count: deadN,
      hold_days_512480: d512,
      hold_days_515450: d515,
      ret_512480: +ret512.toFixed(4),
      ret_515450: +ret515.toFixed(4),
      summary: `金叉${goldN}次 / 死叉${deadN}次；512480 持仓 ${d512} 天 / 515450 持仓 ${d515} 天`
    });
  }

  // ===== 当前状态 =====
  const lastCrossRec = [...records].reverse().find(r => r.cross);
  const lastCrossIdx = lastCrossRec ? records.indexOf(lastCrossRec) : -1;
  const current_status = {
    date: last.date,
    close_512480: last.close_512480,
    close_515450: last.close_515450,
    dif: last.dif,
    dea: last.dea,
    hist: last.hist,
    state: last.dif > last.dea ? '金叉态（DIF>DEA）' : '死叉态（DIF<DEA）',
    holding: last.holding,
    last_cross: lastCrossRec ? { date: lastCrossRec.date, type: lastCrossRec.cross } : null,
    days_since_cross: lastCrossRec ? records.length - 1 - lastCrossIdx : null
  };

  const out = {
    meta: {
      name: 'MACD半红轮动',
      version: '2.0',
      created_at: new Date().toISOString(),
      data_source: raw.source
    },
    config: {
      fast: 12, slow: 26, signal: 9,
      start_date: START_DATE,
      end_date: last.date,
      cost_rate: COST,
      initial_state_rule: '起始日 2020-02-26 按当日 MACD 状态建仓：DIF>DEA 满仓 512480，否则满仓 515450',
      warmup_start: s512h[0].date,
      price_basis: {
        s512480: `后复权(hfq)算 MACD/收益；展示前复权 = hfq × ${qfqK.toFixed(6)}（= 最新不复权收盘/最新后复权收盘）`,
        s515450: '不复权价格交易 + 除息日收盘分红再投（全收益）'
      },
      dividends_515450: Object.keys(divMap).sort().map(d => ({ date: d, dps: divMap[d] })),
      tr_515450_end: +tr515[last.date].toFixed(4)
    },
    total_metrics: {
      total_ret: +totalRet.toFixed(4),
      annual_ret: +annualRet.toFixed(4),
      max_drawdown: +mdd.toFixed(4),
      trading_days: days,
      trade_count: realTrades.length,
      buy_512480_count: realTrades.filter(t => t.direction === 'BUY_512480').length,
      buy_515450_count: realTrades.filter(t => t.direction === 'BUY_515450').length,
      start_date: first.date,
      end_date: last.date
    },
    current_status,
    monthly_chart,
    return_comparison,
    yearly_stats,
    trade_log: trades,
    daily_records: records
  };
  fs.writeFileSync(OUT_PATH, JSON.stringify(out), 'utf-8');
  console.log('已写入', OUT_PATH, (fs.statSync(OUT_PATH).size / 1024).toFixed(1) + ' KB');
  console.log('512480 前复权系数 qfqK =', qfqK.toFixed(6), '（最新不复权', last512b.close, '/ 最新后复权', last512h.close, '）');
  console.log('515450 每股分红事件:', Object.keys(divMap).sort().map(d => d + ':' + divMap[d]).join(' '));
  console.log('515450 全收益净值(2020-02-26=1 →', last.date + '):', tr515[last.date].toFixed(4), '；不复权价 2020-02-26', b515Map[baseDate].close, '→', last.close_515450);
  console.log('区间:', first.date, '~', last.date, '共', days, '个交易日（收益区间', periods, '日）');
  console.log('累计收益:', (totalRet * 100).toFixed(2) + '%', '年化:', (annualRet * 100).toFixed(2) + '%', '最大回撤:', (mdd * 100).toFixed(2) + '%');
  console.log('换仓次数:', realTrades.length, '(买512480:', realTrades.filter(t => t.direction === 'BUY_512480').length, '买515450:', realTrades.filter(t => t.direction === 'BUY_515450').length, ')');
  console.log('当前:', last.date, '512480收盘', last.close_512480, '515450收盘', last.close_515450, 'DIF', last.dif, 'DEA', last.dea, 'HIST', last.hist, '持仓', last.holding, '| 最近交叉', lastCrossRec ? lastCrossRec.date + ' ' + lastCrossRec.cross : '无');
  console.log('未成交记录:', trades.filter(t => t.direction === 'SKIPPED').map(t => t.exec_date + ':' + t.note).join(' / ') || '无');
  console.log('年度:', yearly_stats.map(y => y.year + ':' + (y.annual_ret * 100).toFixed(2) + '%(512:' + (y.ret_512480 * 100).toFixed(1) + '%,515:' + (y.ret_515450 * 100).toFixed(1) + '%)').join(' '));
}

main();
