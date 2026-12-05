// Builds a Taiwan-stock next-day prediction workbook from REAL TWSE daily data
// (exchangeReport/STOCK_DAY + indicesReport/MI_5MINS_HIST) into a user's Excel pool,
// filed under "ML Demo".
//
//   node ml/make-twstock-real.js <email> 2330,2317,3231,2395 [months=14]
//
// One row per stock per trading day; features use only data known at that close.
// Target 明日報酬(%) / 明日漲跌 is blank on each stock's latest day = row to forecast.

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const ExcelJS = require('exceljs');

const email = String(process.argv[2] || '').toLowerCase().trim();
const codes = String(process.argv[3] || '').split(',').map(s => s.trim()).filter(Boolean);
const MONTHS = Number(process.argv[4] || 14);
if (!email || !codes.length) { console.error('Usage: node ml/make-twstock-real.js <email> <code,code,...> [months]'); process.exit(1); }
const userDir = path.join(__dirname, '..', '..', 'Excels', email.replace(/[^a-z0-9._@-]/g, '_'));
fs.mkdirSync(userDir, { recursive: true });
const cacheDir = process.env.TWSE_CACHE || path.join(os.tmpdir(), 'twse-cache');
fs.mkdirSync(cacheDir, { recursive: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const num = s => Number(String(s).replace(/,/g, ''));
const rocDate = s => { const [y, m, d] = s.split('/').map(Number); return new Date(Date.UTC(y + 1911, m - 1, d)); };
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const std = a => { const m = mean(a); return Math.sqrt(mean(a.map(v => (v - m) ** 2))); };

function monthList() {
    const out = [], now = new Date();
    for (let i = MONTHS - 1; i >= 0; i--) {
        const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
        out.push(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
    }
    return out;
}
async function fetchJson(key, url, isCurrentMonth) {
    const f = path.join(cacheDir, key + '.json');
    if (!isCurrentMonth && fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const json = await res.json();
    if (json.stat === 'OK') fs.writeFileSync(f, JSON.stringify(json));
    await sleep(2500); // TWSE blocks rapid-fire requests
    return json;
}

(async () => {
    const months = monthList(), cur = months[months.length - 1];
    const idx = new Map();
    for (const m of months) {
        const j = await fetchJson(`IDX_${m}`, `https://www.twse.com.tw/indicesReport/MI_5MINS_HIST?response=json&date=${m}01`, m === cur);
        (j.data || []).forEach(r => idx.set(rocDate(r[0]).getTime(), num(r[4])));
    }
    const idxDates = [...idx.keys()].sort((a, b) => a - b);
    const idxRet = (t, n) => { const i = idxDates.indexOf(t); return i >= n ? (idx.get(t) / idx.get(idxDates[i - n]) - 1) * 100 : null; };

    const rows = [];
    const latest = [];
    for (const code of codes) {
        let name = code; const bars = [];
        for (const m of months) {
            const j = await fetchJson(`${code}_${m}`, `https://www.twse.com.tw/exchangeReport/STOCK_DAY?response=json&date=${m}01&stockNo=${code}`, m === cur);
            if (j.stat !== 'OK') continue;
            name = (j.title || '').split(/\s+/)[2] || name;
            (j.data || []).forEach(r => {
                const c = num(r[6]);
                if (!isFinite(c) || c <= 0) return; // suspended days show "--"
                bars.push({ d: rocDate(r[0]), o: num(r[3]), h: num(r[4]), l: num(r[5]), c, v: Math.round(num(r[1]) / 1000) });
            });
        }
        bars.sort((a, b) => a.d - b.d);
        if (bars.length < 80) { console.warn(`⚠ ${code}: only ${bars.length} bars, skipped`); continue; }
        const C = bars.map(b => b.c), V = bars.map(b => b.v);
        const rets = C.map((c, i) => i ? (c / C[i - 1] - 1) * 100 : 0);
        for (let t = 60; t < bars.length; t++) {
            const b = bars[t];
            let up = 0, dn = 0;
            for (let i = t - 13; i <= t; i++) { const ch = C[i] - C[i - 1]; ch > 0 ? (up += ch) : (dn -= ch); }
            const next = t + 1 < bars.length ? (C[t + 1] / b.c - 1) * 100 : null;
            rows.push([
                b.d, code, name, b.o, b.h, b.l, b.c, b.v,
                round(rets[t]), round((C[t] / C[t - 5] - 1) * 100), round((C[t] / C[t - 10] - 1) * 100), round((C[t] / C[t - 20] - 1) * 100),
                round((b.c / mean(C.slice(t - 4, t + 1)) - 1) * 100), round((b.c / mean(C.slice(t - 19, t + 1)) - 1) * 100), round((b.c / mean(C.slice(t - 59, t + 1)) - 1) * 100),
                round(dn === 0 ? 100 : 100 - 100 / (1 + up / dn), 1),
                round(std(rets.slice(t - 19, t + 1))),
                round(b.v / mean(V.slice(t - 19, t + 1))),
                round((b.h - b.l) / C[t - 1] * 100),
                b.h === b.l ? 0.5 : round((b.c - b.l) / (b.h - b.l)),
                idxRet(b.d.getTime(), 1) === null ? null : round(idxRet(b.d.getTime(), 1)),
                idxRet(b.d.getTime(), 5) === null ? null : round(idxRet(b.d.getTime(), 5)),
                ['日', '一', '二', '三', '四', '五', '六'][b.d.getUTCDay()],
                next === null ? null : round(next),
                next === null ? null : (next > 0 ? '漲' : '跌'),
            ]);
            if (next === null) latest.push({ code, name, date: b.d, close: b.c });
        }
    }
    rows.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]));

    const headers = ['交易日期', '股票代號', '股票名稱', '開盤價', '最高價', '最低價', '收盤價', '成交量(張)',
        '當日報酬(%)', '近5日報酬(%)', '近10日報酬(%)', '近20日報酬(%)', 'MA5乖離(%)', 'MA20乖離(%)', 'MA60乖離(%)',
        'RSI(14)', '20日波動率(%)', '量比(對20日均量)', '日內振幅(%)', '收盤位置(0低~1高)', '加權指數當日(%)', '加權指數近5日(%)',
        '星期', '明日報酬(%)', '明日漲跌'];
    const T = headers.length - 2; // 0-based index of 明日報酬

    const wb = new ExcelJS.Workbook();
    wb.creator = 'WebaseCell ML Demo';
    const ws = wb.addWorksheet('台股日資料', { views: [{ state: 'frozen', xSplit: 3, ySplit: 1 }] });
    ws.addRow(headers);
    rows.forEach(r => ws.addRow(r));
    ws.columns.forEach((col, i) => { col.width = i < 3 ? 10 : Math.max(9, Math.min(16, headers[i].length * 1.6 + 2)); });
    const h = ws.getRow(1);
    h.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    h.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E6F64' } };
    h.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    h.height = 32;
    const yellow = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF4CC' } };
    rows.forEach((r, i) => {
        const row = ws.getRow(i + 2);
        row.getCell(1).numFmt = 'yyyy-mm-dd';
        row.getCell(8).numFmt = '#,##0';
        if (r[T] === null) { row.getCell(T + 1).fill = yellow; row.getCell(T + 2).fill = yellow; }
    });

    const first = rows[0][0].toISOString().slice(0, 10), last = rows[rows.length - 1][0].toISOString().slice(0, 10);
    const info = wb.addWorksheet('說明');
    info.getColumn(1).width = 60;
    info.addRow(['ML範例 - 台股明日走勢預測（真實行情）']).font = { bold: true, size: 14, color: { argb: 'FF1E6F64' } };
    [
        '',
        `資料來源：臺灣證券交易所 個股日成交資訊 / 發行量加權股價指數，${first} ～ ${last}，共 ${rows.length} 列。`,
        `股票：${latest.map(s => `${s.code} ${s.name}`).join('、')}。`,
        '每列 = 一檔股票一個交易日，特徵只用當日收盤時已知的資訊（前 60 個交易日用來計算均線，不列出）。',
        '',
        '用法一 迴歸：目標欄位 = 明日報酬(%)；預估明日價 = 收盤價 × (1 + 預測報酬/100)。',
        '用法二 分類：目標欄位 = 明日漲跌（漲 / 跌）。兩個目標擇一，另一個不要勾選為特徵。',
        '建議特徵：當日報酬～加權指數近5日 這些技術面欄位，可加股票代號（類別）。不建議勾：交易日期、開高低收原始價格。',
        '各股最新一個交易日的目標值留白（黃色底），分析後即為「明日」預測。',
        '',
        '⚠ 單日股價接近隨機漫步，模型準確度通常只略高於 50%，預測僅供示範與研究，不構成投資建議。',
    ].forEach(n => info.addRow([n]));
    info.eachRow(row => { row.getCell(1).alignment = { wrapText: true, vertical: 'top' }; });

    const FILE = 'ML範例_台股明日預測_真實行情.xlsx';
    await wb.xlsx.writeFile(path.join(userDir, FILE));

    const read = (f, fb) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fb; } };
    const gFile = path.join(userDir, '.pool-groups.json');
    const groups = read(gFile, []);
    let group = groups.find(g => g.name === 'ML Demo');
    if (!group) { group = { id: crypto.randomBytes(8).toString('hex'), name: 'ML Demo', createdAt: new Date().toISOString() }; groups.push(group); fs.writeFileSync(gFile, JSON.stringify(groups, null, 2), 'utf8'); }
    const mFile = path.join(userDir, '.pool-meta.json');
    const meta = read(mFile, {});
    meta[FILE] = { ...meta[FILE], displayName: 'ML範例 - 台股明日預測 (真實行情)', groupId: group.id, updatedAt: new Date().toISOString() };
    fs.writeFileSync(mFile, JSON.stringify(meta, null, 2), 'utf8');
    console.log(`✅ ${FILE} → ${userDir} (${rows.length} rows, ${first}..${last})`);
    latest.forEach(s => console.log(`   ${s.code} ${s.name} ${s.date.toISOString().slice(0, 10)} close ${s.close}`));
})().catch(e => { console.error('❌', e); process.exit(1); });
