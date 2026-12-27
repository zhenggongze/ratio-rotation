// 抓取 MACD半红轮动 所需数据：
//   - 512480（半导体ETF）：日线 OHLC（后复权 hfq + 不复权 bfq）
//       无分红，仅有份额拆分（2021-03-29、2026-07-03 各 1:2）；后复权价精度最高（1~3 元），
//       用于计算 MACD 与收益；前复权 = 后复权 × (最新不复权收盘 / 最新后复权收盘)，仅用于展示。
//   - 515450（红利低波50ETF）：日线 OHLC（后复权 hfq + 不复权 bfq）
//       腾讯后复权为"加性复权"（每股分红直接加到价格上，不再投），不能直接当总收益用；
//       引擎会用 bfq 价格 + 从 hfq-bfq 差推导出的每股分红，构建"除息日分红再投"的全收益序列。
// 数据源：腾讯 web.ifzq.gtimg.cn 复权日线（年度分段合并）
// 输出：data/macd_data.json
const https = require('https');
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, 'data', 'macd_data.json');

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
        'Referer': 'https://gu.qq.com/'
      }
    }, res => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', c => buf += c);
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); }
        catch (e) { reject(new Error('parse fail: ' + buf.slice(0, 120))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(new Error('timeout')); });
  });
}

// 抓取结束年：取北京时间当前年份（至少到 2026），跨年后自动多抓新年份，保证每日滚动更新
const LAST_YEAR = Math.max(2026, new Date(Date.now() + 8 * 3600 * 1000).getUTCFullYear());

async function fetchYear(code, year, fq) {
  const start = year + '-01-01';
  const end = year + '-12-31';
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${code},day,${start},${end},640,${fq}`;
  const d = await fetchJson(url);
  const k = d.data && d.data[code];
  if (!k) return [];
  const arr = k[fq + 'day'] || k.day || [];
  return arr.map(it => ({
    date: it[0],
    open: +it[1],
    close: +it[2],
    high: +it[3],
    low: +it[4],
    volume: +it[5]
  }));
}

async function fetchSeries(code, fq, fromYear, toYear) {
  const map = {};
  for (let y = fromYear; y <= toYear; y++) {
    const rows = await fetchYear(code, String(y), fq);
    for (const r of rows) map[r.date] = r;
  }
  return Object.keys(map).sort().map(d => map[d]);
}

(async () => {
  console.log('抓取 512480 后复权 / 不复权日线 ...');
  console.log('抓取年份: 2019 ~', LAST_YEAR);
  const e512480_hfq = await fetchSeries('sh512480', 'hfq', 2019, LAST_YEAR);
  const e512480_bfq = await fetchSeries('sh512480', '', 2019, LAST_YEAR);
  console.log('  512480 hfq:', e512480_hfq.length, '条', e512480_hfq[0].date, '~', e512480_hfq[e512480_hfq.length - 1].date);
  console.log('  512480 bfq:', e512480_bfq.length, '条', e512480_bfq[0].date, '~', e512480_bfq[e512480_bfq.length - 1].date);

  console.log('抓取 515450 后复权 / 不复权日线 ...');
  const e515450_hfq = await fetchSeries('sh515450', 'hfq', 2020, LAST_YEAR);
  const e515450_bfq = await fetchSeries('sh515450', '', 2020, LAST_YEAR);
  console.log('  515450 hfq:', e515450_hfq.length, '条', e515450_hfq[0].date, '~', e515450_hfq[e515450_hfq.length - 1].date);
  console.log('  515450 bfq:', e515450_bfq.length, '条', e515450_bfq[0].date, '~', e515450_bfq[e515450_bfq.length - 1].date);

  // 与现有 hl50_data.json 核对 515450 后复权收盘价
  try {
    const old = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'hl50_data.json'), 'utf-8')).data.hl50;
    const oldMap = {};
    old.forEach(x => oldMap[x.date] = x.close);
    let checked = 0, diff = 0, maxAbs = 0;
    for (const r of e515450_hfq) {
      if (oldMap[r.date] !== undefined) {
        checked++;
        const d = Math.abs(oldMap[r.date] - r.close);
        if (d > 1e-9) diff++;
        if (d > maxAbs) maxAbs = d;
      }
    }
    console.log(`  核对 hl50_data.json: 重叠 ${checked} 天, 不一致 ${diff} 天, 最大差 ${maxAbs.toFixed(4)}`);
  } catch (e) {
    console.log('  跳过核对 hl50_data.json:', e.message);
  }

  const out = {
    fetched_at: new Date().toISOString(),
    source: '腾讯 日线：512480/515450 后复权(hfq)+不复权(bfq) 年度分段',
    data: { e512480_hfq, e512480_bfq, e515450_hfq, e515450_bfq }
  };
  fs.writeFileSync(OUT, JSON.stringify(out), 'utf-8');
  console.log('已写入', OUT, (fs.statSync(OUT).size / 1024).toFixed(1) + ' KB');
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
