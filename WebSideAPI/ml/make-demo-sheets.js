// Generates CatBoost / XGBoost demo workbooks into one user's Excel pool and files
// them under an "ML Demo" group.
//
//   node ml/make-demo-sheets.js donghu067@gmail.com
//
// Each workbook: first sheet = data (row 1 headers, some rows with a blank target to
// be forecast by the ML Analysis page), second sheet = 說明 (how to use it).
// Data is synthetic, generated from a fixed seed so re-running gives the same files.
// Re-running overwrites the demo files it created before; it never touches other files.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const ExcelJS = require('exceljs');

const email = String(process.argv[2] || '').toLowerCase().trim();
if (!email) {
    console.error('Usage: node ml/make-demo-sheets.js <user email>');
    process.exit(1);
}
const safeDir = email.replace(/[^a-z0-9._@-]/g, '_');
const userDir = path.join(__dirname, '..', '..', 'Excels', safeDir);
fs.mkdirSync(userDir, { recursive: true });

// ---- deterministic random --------------------------------------------------
let seed = 20261126;
function rand() {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
}
const uniform = (a, b) => a + (b - a) * rand();
const int = (a, b) => Math.floor(uniform(a, b + 1));
const pick = arr => arr[Math.floor(rand() * arr.length)];
function normal(mean = 0, sd = 1) {
    const u = Math.max(rand(), 1e-9), v = rand();
    return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
const round = (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d;
const sigmoid = z => 1 / (1 + Math.exp(-z));

// ---- 1) 房價預測 (regression) -----------------------------------------------
function housing() {
    const districts = { '大安區': 95, '信義區': 88, '中山區': 72, '內湖區': 62, '士林區': 58, '北投區': 50, '文山區': 48 };
    const rows = [];
    for (let i = 1; i <= 320; i++) {
        const district = pick(Object.keys(districts));
        const area = round(uniform(15, 75), 1);
        const rooms = Math.max(1, Math.min(5, Math.round(area / 15 + normal(0, 0.6))));
        const age = int(0, 45);
        const floor = int(2, 25);
        const mrt = int(80, 2500);
        const parking = rand() < 0.45 ? '有' : '無';
        const type = pick(['電梯大樓', '電梯大樓', '華廈', '公寓']);
        const unit = districts[district] * (1 - age * 0.009) * (1 - Math.min(mrt, 2000) / 9000)
            * (type === '公寓' ? 0.85 : type === '華廈' ? 0.93 : 1) * (1 + floor * 0.004);
        const price = round(area * unit + (parking === '有' ? 180 : 0) + rooms * 25 + normal(0, area * 4), 0);
        rows.push([`H${String(i).padStart(4, '0')}`, district, type, area, rooms, age, floor, mrt, parking, i > 300 ? null : price]);
    }
    return {
        file: 'ML範例_房價預測.xlsx',
        displayName: 'ML範例 - 房價預測 (迴歸)',
        sheet: '房屋資料',
        headers: ['物件編號', '行政區', '建物型態', '坪數', '房間數', '屋齡(年)', '樓層', '距捷運站(公尺)', '車位', '總價(萬元)'],
        widths: [11, 10, 11, 8, 8, 9, 7, 14, 7, 12],
        rows,
        notes: [
            '用途：迴歸 (Regression) 範例，預測房屋總價。',
            '目標欄位 (Target)：總價(萬元)',
            '特徵欄位 (Features)：行政區、建物型態、坪數、房間數、屋齡(年)、樓層、距捷運站(公尺)、車位（物件編號請勿勾選）',
            '行政區、建物型態、車位是文字欄位，CatBoost 直接處理類別值，XGBoost 以 categorical 方式處理。',
            '第 302～321 列的總價留白，分析後會在「預測結果」區列出兩個模型的預測價格。',
            '評估指標：R²（越接近 1 越好）、RMSE / MAE（越小越好）。',
        ],
    };
}

// ---- 2) 客戶流失 (binary classification) --------------------------------------
function churn() {
    const rows = [];
    for (let i = 1; i <= 400; i++) {
        const contract = pick(['月約', '月約', '一年約', '兩年約']);
        const tenure = contract === '月約' ? int(1, 36) : contract === '一年約' ? int(6, 60) : int(12, 72);
        const monthly = round(uniform(299, 1499), 0);
        const calls = Math.max(0, Math.round(normal(1.5, 1.4)));
        const payment = pick(['信用卡自動扣款', '銀行轉帳', '超商繳費', '電子錢包']);
        const plan = pick(['4G 基本', '5G 標準', '5G 吃到飽']);
        const age = int(18, 75);
        const z = -1.2 + (contract === '月約' ? 1.6 : contract === '一年約' ? 0 : -1.3)
            - tenure * 0.035 + (monthly - 800) * 0.0018 + calls * 0.55
            + (payment === '超商繳費' ? 0.6 : payment === '信用卡自動扣款' ? -0.4 : 0)
            + (age < 30 ? 0.3 : 0) + normal(0, 0.5);
        const churned = rand() < sigmoid(z) ? '是' : '否';
        rows.push([`C${String(i).padStart(5, '0')}`, age, contract, plan, payment, tenure, monthly, calls, i > 380 ? null : churned]);
    }
    return {
        file: 'ML範例_客戶流失預測.xlsx',
        displayName: 'ML範例 - 客戶流失預測 (分類)',
        sheet: '客戶資料',
        headers: ['客戶編號', '年齡', '合約類型', '方案', '付款方式', '在網月數', '月租費', '近3月客服次數', '是否流失'],
        widths: [11, 7, 10, 11, 15, 10, 9, 14, 10],
        rows,
        notes: [
            '用途：二元分類 (Classification) 範例，預測客戶是否會流失。',
            '目標欄位 (Target)：是否流失（是 / 否）',
            '特徵欄位 (Features)：年齡、合約類型、方案、付款方式、在網月數、月租費、近3月客服次數（客戶編號請勿勾選）',
            '第 382～401 列的「是否流失」留白，分析後會列出預測類別與信心度。',
            '評估指標：Accuracy、F1、AUC（越接近 1 越好），並附混淆矩陣。',
        ],
    };
}

// ---- 3) 供應商交期延遲 (regression, supply-chain flavoured) ----------------
function leadTime() {
    const suppliers = { '台北電子': 0.5, '新竹精密': 1.5, '台中機械': 3, '高雄五金': 4.5, '深圳元件': 6, '蘇州科技': 5 };
    const categories = { 'IC': 3, '被動元件': 0.5, '連接器': 1.5, 'PCB': 2.5, '機構件': 2, '線材': 1 };
    const rows = [];
    for (let i = 1; i <= 360; i++) {
        const supplier = pick(Object.keys(suppliers));
        const cat = pick(Object.keys(categories));
        const month = int(1, 12);
        const qty = pick([500, 1000, 2000, 3000, 5000, 10000, 20000]);
        const quoted = int(14, 60);
        const urgent = rand() < 0.2 ? 'Y' : 'N';
        const shipping = supplier.startsWith('深圳') || supplier.startsWith('蘇州') ? pick(['海運', '空運']) : '陸運';
        const delay = Math.max(0, round(
            suppliers[supplier] + categories[cat] + Math.log10(qty) * 1.2
            + (month === 1 || month === 2 ? 4 : 0) + (month >= 9 && month <= 11 ? 2 : 0)
            + (shipping === '海運' ? 3 : shipping === '空運' ? -1 : 0) + (urgent === 'Y' ? -2 : 0)
            - quoted * 0.05 + normal(0, 1.8), 1));
        const date = new Date(Date.UTC(2026, month - 1, int(1, 28)));
        rows.push([`PO26${String(i).padStart(4, '0')}`, date, supplier, cat, qty, quoted, shipping, urgent, month, i > 340 ? null : delay]);
    }
    return {
        file: 'ML範例_供應商交期延遲.xlsx',
        displayName: 'ML範例 - 供應商交期延遲 (迴歸)',
        sheet: '採購單',
        headers: ['採購單號', '下單日期', '供應商', '料件類別', '訂購數量', '報價交期(天)', '運輸方式', '急單', '下單月份', '延遲天數'],
        widths: [12, 12, 11, 10, 10, 13, 10, 7, 10, 10],
        rows,
        notes: [
            '用途：迴歸範例，預測採購單的交期延遲天數（零件 / 供應鏈情境）。',
            '目標欄位 (Target)：延遲天數',
            '特徵欄位 (Features)：供應商、料件類別、訂購數量、報價交期(天)、運輸方式、急單、下單月份（採購單號、下單日期請勿勾選）',
            '第 342～361 列的延遲天數留白，可看兩個模型對未到貨單的延遲預估。',
            '可比較 CatBoost 與 XGBoost 的特徵重要度：哪個供應商 / 季節因素影響最大。',
        ],
    };
}

// ---- 4) 產品良率等級 (multi-class classification) -------------------------
function quality() {
    const rows = [];
    for (let i = 1; i <= 420; i++) {
        const line = pick(['L1', 'L2', 'L3', 'L4']);
        const shift = pick(['早班', '中班', '夜班']);
        const temp = round(normal(215, 6), 1);
        const pressure = round(normal(5.2, 0.35), 2);
        const humidity = round(uniform(35, 75), 1);
        const speed = int(80, 140);
        const material = pick(['A批', 'B批', 'C批']);
        const score = Math.abs(temp - 215) * 0.18 + Math.abs(pressure - 5.2) * 2.2
            + Math.max(0, humidity - 60) * 0.09 + Math.max(0, speed - 120) * 0.05
            + (line === 'L3' ? 0.6 : 0) + (shift === '夜班' ? 0.4 : 0) + (material === 'C批' ? 0.7 : 0)
            + normal(0, 0.35);
        const grade = score < 1.4 ? 'A' : score < 2.4 ? 'B' : 'C';
        rows.push([`LOT${String(i).padStart(5, '0')}`, line, shift, material, temp, pressure, humidity, speed, i > 400 ? null : grade]);
    }
    return {
        file: 'ML範例_產品良率等級.xlsx',
        displayName: 'ML範例 - 產品良率等級 (多類別分類)',
        sheet: '生產批次',
        headers: ['批號', '產線', '班別', '原料批', '溫度(°C)', '壓力(bar)', '濕度(%)', '線速(pcs/min)', '品質等級'],
        widths: [11, 7, 7, 8, 10, 10, 9, 14, 10],
        rows,
        notes: [
            '用途：多類別分類範例，依製程參數預測批次品質等級 A / B / C。',
            '目標欄位 (Target)：品質等級',
            '特徵欄位 (Features)：產線、班別、原料批、溫度(°C)、壓力(bar)、濕度(%)、線速(pcs/min)（批號請勿勾選）',
            '第 402～421 列的品質等級留白，分析後會預測等級與信心度。',
            '特徵重要度可看出哪個製程參數最需要管控。',
        ],
    };
}

// ---- write -----------------------------------------------------------------
async function writeDemo(demo) {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'WebaseCell ML Demo';
    const ws = wb.addWorksheet(demo.sheet, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.addRow(demo.headers);
    demo.rows.forEach(r => ws.addRow(r));
    ws.columns.forEach((col, i) => { col.width = demo.widths[i] || 12; });
    const header = ws.getRow(1);
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E6F64' } };
    header.alignment = { vertical: 'middle', horizontal: 'center' };
    const targetCol = demo.headers.length;
    demo.rows.forEach((r, i) => {
        if (r[targetCol - 1] === null) {
            ws.getCell(i + 2, targetCol).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF4CC' } };
        }
        r.forEach((v, c) => { if (v instanceof Date) ws.getCell(i + 2, c + 1).numFmt = 'yyyy-mm-dd'; });
    });

    const info = wb.addWorksheet('說明');
    info.getColumn(1).width = 60;
    info.addRow([demo.displayName]).font = { bold: true, size: 14, color: { argb: 'FF1E6F64' } };
    info.addRow([]);
    demo.notes.forEach(n => info.addRow([n]));
    info.addRow([]);
    info.addRow(['操作步驟：左側選單「表單 → ML 分析」→ 選這個檔案與工作表 → 選目標欄位 → 勾選特徵 → 執行分析。']);
    info.addRow(['資料為隨機產生的模擬資料，僅供示範。黃色底色 = 目標值留白、待模型預測的列。']);
    // Narrow column + wrapped text so the sheet fits beside the sidebar instead of
    // one 110-wide column filling the whole screen.
    info.eachRow(row => { row.getCell(1).alignment = { wrapText: true, vertical: 'top' }; });

    await wb.xlsx.writeFile(path.join(userDir, demo.file));
    return demo;
}

function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

(async () => {
    const demos = [housing(), churn(), leadTime(), quality()];
    for (const d of demos) await writeDemo(d);

    const groupsFile = path.join(userDir, '.pool-groups.json');
    const groups = readJson(groupsFile, []);
    let group = groups.find(g => g.name === 'ML Demo');
    if (!group) {
        group = { id: crypto.randomBytes(8).toString('hex'), name: 'ML Demo', createdAt: new Date().toISOString() };
        groups.push(group);
        fs.writeFileSync(groupsFile, JSON.stringify(groups, null, 2), 'utf8');
    }

    const metaFile = path.join(userDir, '.pool-meta.json');
    const meta = readJson(metaFile, {});
    const now = new Date().toISOString();
    demos.forEach(d => {
        meta[d.file] = { ...meta[d.file], displayName: d.displayName, groupId: group.id, updatedAt: now };
    });
    fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2), 'utf8');

    console.log(`✅ ${demos.length} demo workbooks written to ${userDir} (group "ML Demo"):`);
    demos.forEach(d => console.log(`   - ${d.file}  (${d.rows.length} rows)`));
})().catch(err => {
    console.error('❌', err);
    process.exit(1);
});
