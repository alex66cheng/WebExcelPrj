// Generates a Taiwan-stock prediction demo workbook into one user's Excel pool,
// filed under the "ML Demo" group (same conventions as make-demo-sheets.js).
//
//   node ml/make-stock-demo.js donghu067@gmail.com
//
// Prices are SIMULATED (fixed seed), not real market data. Each row = one stock on
// one trading day with technical / chip indicators known at that day's close.
// Targets: 未來5日報酬(%) (regression) and 未來5日漲跌 (classification). The last
// 5 trading days have no future yet, so their targets are blank = rows to forecast.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const ExcelJS = require('exceljs');

const email = String(process.argv[2] || '').toLowerCase().trim();
if (!email) { console.error('Usage: node ml/make-stock-demo.js <user email>'); process.exit(1); }
const userDir = path.join(__dirname, '..', '..', 'Excels', email.replace(/[^a-z0-9._@-]/g, '_'));
fs.mkdirSync(userDir, { recursive: true });

let seed = 20261126;
const rand = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
const normal = (m = 0, sd = 1) => m + sd * Math.sqrt(-2 * Math.log(Math.max(rand(), 1e-9))) * Math.cos(2 * Math.PI * rand());
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;

const FILE = 'ML範例_台股走勢預測.xlsx';
const DISPLAY = 'ML範例 - 台股走勢預測 (迴歸/分類)';
const HORIZON = 5, WARMUP = 20;

// code, name, industry, start price, beta, daily vol, EPS (trailing), cash dividend, shares(億股)
const STOCKS = [
    ['2330', '台積電', '半導體', 1050, 1.1, 0.018, 45, 18, 259],
    ['2317', '鴻海', '電子代工', 205, 1.0, 0.020, 12, 5.4, 139],
    ['2454', '聯發科', '半導體', 1350, 1.2, 0.022, 70, 55, 16],
    ['2308', '台達電', '電子零組件', 390, 1.0, 0.019, 15, 6.0, 26],
    ['2382', '廣達', '電子代工', 290, 1.3, 0.025, 15, 10, 39],
    ['2881', '富邦金', '金融', 88, 0.7, 0.012, 9, 3.5, 136],
    ['2882', '國泰金', '金融', 64, 0.7, 0.012, 6.5, 2.5, 147],
    ['2412', '中華電', '電信', 128, 0.3, 0.007, 4.8, 4.7, 78],
    ['2603', '長榮', '航運', 210, 1.4, 0.030, 30, 15, 21],
    ['1301', '台塑', '塑化', 48, 0.8, 0.016, 1.2, 1.0, 64],
];

// trading days: weekdays 2026-05-04 .. 2026-11-25 (TW holidays ignored for simplicity)
const days = [];
for (let d = new Date(Date.UTC(2026, 4, 4)); d <= new Date(Date.UTC(2026, 10, 25)); d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() % 6 !== 0) days.push(new Date(d));
}
const N = days.length;

// market (加權指數) daily returns + index level
const mkt = [], taiex = [];
let lvl = 22000;
for (let t = 0; t < N; t++) { mkt.push(normal(0.0004, 0.010)); lvl *= 1 + mkt[t]; taiex.push(lvl); }

function rsi(closes, t, n = 14) {
    let up = 0, dn = 0;
    for (let i = t - n + 1; i <= t; i++) { const ch = closes[i] - closes[i - 1]; ch > 0 ? (up += ch) : (dn -= ch); }
    return dn === 0 ? 100 : 100 - 100 / (1 + up / dn);
}

const rows = [];
for (const [code, name, ind, p0, beta, vol, eps, div, shares] of STOCKS) {
    const close = [p0], volume = [], foreign = [], trust = [], margin = [];
    let f = 0, tr = 0;
    for (let t = 0; t < N; t++) {
        // chip flows: persistent AR(1) processes (in 張)
        f = 0.75 * f + normal(0, 1);
        tr = 0.6 * tr + normal(0, 1);
        const scale = shares * 25;
        foreign.push(Math.round(f * scale));
        trust.push(Math.round(tr * scale * 0.25));
        margin.push(Math.round(normal(0, scale * 0.2) - f * scale * 0.1));
        if (t > 0) {
            // tomorrow's drift is partly predictable: foreign/trust flow momentum,
            // short-term mean reversion of the last 5-day move
            const r5 = t >= 6 ? close[t - 1] / close[t - 6] - 1 : 0;
            const drift = 0.0012 * (foreign[t - 1] / scale) + 0.0006 * (trust[t - 1] / (scale * 0.25)) - 0.06 * r5 / HORIZON;
            const r = beta * mkt[t] + drift + normal(0, vol);
            close.push(close[t - 1] * (1 + r));
        }
        const base = shares * 900;
        volume.push(Math.round(base * Math.exp(normal(0, 0.35)) * (1 + Math.abs(f) * 0.15)));
    }

    for (let t = WARMUP; t < N; t++) {
        const c = close[t];
        const ma5 = mean(close.slice(t - 4, t + 1)), ma20 = mean(close.slice(t - 19, t + 1));
        const vol20 = mean(volume.slice(t - 19, t + 1));
        const fut = t + HORIZON < N ? (close[t + HORIZON] / c - 1) * 100 : null;
        rows.push([
            days[t], code, name, ind,
            round(c, c >= 100 ? 1 : 2),
            round((c / close[t - 1] - 1) * 100),
            round((c / close[t - 5] - 1) * 100),
            round((c / close[t - 20] - 1) * 100),
            round((c / ma5 - 1) * 100),
            round((c / ma20 - 1) * 100),
            round(rsi(close, t), 1),
            round(volume[t] / vol20),
            Math.round(volume[t]),
            foreign[t], trust[t], margin[t],
            round(c / eps, 1),
            round(div / c * 100),
            round((taiex[t] / taiex[t - 5] - 1) * 100),
            fut === null ? null : round(fut),
            fut === null ? null : (fut > 0 ? '漲' : '跌'),
        ]);
    }
}
rows.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]));

const headers = ['交易日期', '股票代號', '股票名稱', '產業別', '收盤價', '當日漲跌幅(%)', '近5日報酬(%)', '近20日報酬(%)',
    'MA5乖離(%)', 'MA20乖離(%)', 'RSI(14)', '量比(對20日均量)', '成交量(張)', '外資買賣超(張)', '投信買賣超(張)',
    '融資增減(張)', '本益比', '殖利率(%)', '加權指數近5日(%)', '未來5日報酬(%)', '未來5日漲跌'];
const widths = [12, 9, 9, 11, 9, 13, 12, 13, 11, 11, 9, 15, 12, 14, 14, 13, 8, 10, 15, 14, 12];

(async () => {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'WebaseCell ML Demo';
    const ws = wb.addWorksheet('台股日資料', { views: [{ state: 'frozen', xSplit: 3, ySplit: 1 }] });
    ws.addRow(headers);
    rows.forEach(r => ws.addRow(r));
    ws.columns.forEach((col, i) => { col.width = widths[i]; });
    const h = ws.getRow(1);
    h.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    h.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E6F64' } };
    h.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    h.height = 32;
    const yellow = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF4CC' } };
    rows.forEach((r, i) => {
        const row = ws.getRow(i + 2);
        row.getCell(1).numFmt = 'yyyy-mm-dd';
        [13, 14, 15, 16].forEach(c => { row.getCell(c).numFmt = '#,##0'; });
        if (r[19] === null) { row.getCell(20).fill = yellow; row.getCell(21).fill = yellow; }
    });

    const forecastFrom = rows.findIndex(r => r[19] === null) + 2;
    const info = wb.addWorksheet('說明');
    info.getColumn(1).width = 60;
    info.addRow([DISPLAY]).font = { bold: true, size: 14, color: { argb: 'FF1E6F64' } };
    [
        '',
        `資料：${STOCKS.length} 檔台股權值股 × ${N - WARMUP} 個交易日（${days[WARMUP].toISOString().slice(0, 10)} ～ ${days[N - 1].toISOString().slice(0, 10)}），共 ${rows.length} 列。`,
        '⚠ 股價、成交量、法人買賣超皆為隨機模擬資料，並非真實行情，僅供示範，不構成投資建議。',
        '',
        '用法一 迴歸 (Regression)：目標欄位 = 未來5日報酬(%)，預測 5 個交易日後的報酬率。',
        '用法二 分類 (Classification)：目標欄位 = 未來5日漲跌（漲 / 跌），預測方向與信心度。',
        '兩個目標欄位擇一使用，另一個請勿勾選為特徵（否則等於偷看答案）。',
        '',
        '建議特徵：產業別、當日漲跌幅(%)、近5日報酬(%)、近20日報酬(%)、MA5乖離(%)、MA20乖離(%)、RSI(14)、量比(對20日均量)、外資買賣超(張)、投信買賣超(張)、融資增減(張)、本益比、殖利率(%)、加權指數近5日(%)。',
        '不建議勾選：交易日期、股票代號、股票名稱、收盤價（價格水準本身因個股而異，易造成過度擬合）。',
        '',
        `最後 5 個交易日（第 ${forecastFrom} 列起，共 ${rows.length - forecastFrom + 2} 列）尚無未來 5 日資料，目標值留白（黃色底），分析後會列出各模型的預測。`,
        '模擬資料中刻意埋入的規律：外資 / 投信連續買超 → 後續偏漲；近 5 日漲太多 → 短線回檔。可從特徵重要度驗證模型是否抓到。',
        '',
        '操作步驟：左側選單「表單 → ML 分析」→ 選這個檔案與工作表「台股日資料」→ 選目標欄位 → 勾選特徵 → 執行分析。',
    ].forEach(n => info.addRow([n]));
    info.eachRow(row => { row.getCell(1).alignment = { wrapText: true, vertical: 'top' }; });

    await wb.xlsx.writeFile(path.join(userDir, FILE));

    const read = (f, fb) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fb; } };
    const gFile = path.join(userDir, '.pool-groups.json');
    const groups = read(gFile, []);
    let group = groups.find(g => g.name === 'ML Demo');
    if (!group) {
        group = { id: crypto.randomBytes(8).toString('hex'), name: 'ML Demo', createdAt: new Date().toISOString() };
        groups.push(group);
        fs.writeFileSync(gFile, JSON.stringify(groups, null, 2), 'utf8');
    }
    const mFile = path.join(userDir, '.pool-meta.json');
    const meta = read(mFile, {});
    meta[FILE] = { ...meta[FILE], displayName: DISPLAY, groupId: group.id, updatedAt: new Date().toISOString() };
    fs.writeFileSync(mFile, JSON.stringify(meta, null, 2), 'utf8');
    console.log(`✅ ${FILE} → ${userDir} (${rows.length} rows, forecast rows from ${forecastFrom})`);
})().catch(e => { console.error('❌', e); process.exit(1); });
