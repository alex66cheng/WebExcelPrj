// ==========================================
// 📑 FA 備案系統 > Excel 範本池 — customer filing templates shared by every signed-in user.
//    Each uploaded workbook gets one config row in FA_EXCEL_TEMPLATE (same fa_master.db as
//    Master Data): display name, customer, sheet, data start row, and a list of
//    Excel column → master table.field mappings. The files themselves live in templates/.
//
//    Two layouts (TemplateType):
//      row   — one row per part number (e.g. 越南備案範本): mappings are column letters, filled
//              downward from StartRow.
//      sheet — one sheet per part number (e.g. 巴淡備案): SheetName is the form, mappings are
//              cell addresses (B4, E3…); filings.js copies the form once per part number.
//
//    GET  /api/fa-templates                  → list
//    POST /api/fa-templates/upload           → multipart "file" (.xlsx / .xlsm), creates a template
//    GET  /api/fa-templates/:id              → config + sheet names
//    GET  /api/fa-templates/:id/preview      → first rows of a sheet as text (?sheet= &rows=)
//    PUT  /api/fa-templates/:id              → save config
//    POST /api/fa-templates/:id/file         → replace the workbook, keep the config
//    GET  /api/fa-templates/:id/download     → original workbook
//    POST /api/fa-templates/:id/delete       → delete template + file
// ==========================================
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const ExcelJS = require('exceljs');

const FILE_DIR = path.join(__dirname, 'templates');
const ALLOWED_EXT = ['.xlsx', '.xlsm'];
const MAX_PREVIEW_ROWS = 60;
const MAX_PREVIEW_COLS = 80;

const MESSAGES = {
  en: {
    noFile: 'No file uploaded',
    badExt: 'Only .xlsx / .xlsm files are supported',
    badWorkbook: 'The file could not be read as an Excel workbook',
    notFound: 'Template not found',
    fileMissing: 'The template file is missing on the server',
    nameRequired: 'File name is required',
    badStartRow: 'Start row must be a whole number of at least 1',
    badSheet: 'Sheet "{sheet}" does not exist in the workbook',
    badColumn: 'Invalid Excel column "{col}"',
    badCell: 'Invalid cell address "{col}"',
    badType: 'Template type must be row or sheet',
    badField: 'Unknown table field {table}.{field}',
    dupColumn: '{col} is mapped more than once',
    badCustomer: 'Customer {customer} does not exist',
    needLanguage: 'Column {col}: choose a language for {table}',
    badLanguage: 'Language {lang} does not exist',
    needCountry: 'Column {col}: choose a country code for {table}',
    badCountry: 'Country code "{country}" must be 2 letters (ISO 3166)',
    saved: 'Saved',
    deleted: 'Deleted',
    uploaded: 'Uploaded',
  },
  ja: {
    noFile: 'ファイルがアップロードされていません',
    badExt: '.xlsx / .xlsm ファイルのみ対応しています',
    badWorkbook: 'Excel ブックとして読み込めませんでした',
    notFound: 'テンプレートが見つかりません',
    fileMissing: 'サーバー上にテンプレートファイルがありません',
    nameRequired: 'ファイル名は必須です',
    badStartRow: '開始行は 1 以上の整数で入力してください',
    badSheet: 'シート「{sheet}」はブックに存在しません',
    badColumn: 'Excel 列「{col}」が不正です',
    badCell: 'セル番地「{col}」が不正です',
    badType: 'テンプレート形式は row または sheet です',
    badField: '不明なテーブル項目 {table}.{field}',
    dupColumn: '{col} が重複してマッピングされています',
    badCustomer: '顧客 {customer} は存在しません',
    needLanguage: '列 {col}：{table} の言語を選択してください',
    badLanguage: '言語 {lang} は存在しません',
    needCountry: '列 {col}：{table} の国コードを選択してください',
    badCountry: '国コード「{country}」は 2 文字 (ISO 3166) で入力してください',
    saved: '保存しました',
    deleted: '削除しました',
    uploaded: 'アップロードしました',
  },
  'zh-TW': {
    noFile: '沒有上傳檔案',
    badExt: '只支援 .xlsx / .xlsm 檔案',
    badWorkbook: '無法以 Excel 活頁簿讀取此檔案',
    notFound: '找不到範本',
    fileMissing: '伺服器上找不到範本檔案',
    nameRequired: '檔案名稱為必填',
    badStartRow: '起始列必須是大於等於 1 的整數',
    badSheet: '活頁簿中沒有工作表「{sheet}」',
    badColumn: 'Excel 欄位「{col}」不正確',
    badCell: '儲存格位址「{col}」不正確',
    badType: '範本類型必須是 row 或 sheet',
    badField: '未知的資料表欄位 {table}.{field}',
    dupColumn: '{col} 重複對應',
    badCustomer: '客戶 {customer} 不存在',
    needLanguage: '欄位 {col}：{table} 必須選擇語言',
    badLanguage: '語言 {lang} 不存在',
    needCountry: '欄位 {col}：{table} 必須選擇國家代碼',
    badCountry: '國家代碼「{country}」必須是 2 個字母 (ISO 3166)',
    saved: '已儲存',
    deleted: '已刪除',
    uploaded: '已上傳',
  },
};
function lang(req) {
  const h = String(req.headers['accept-language'] || '').toLowerCase();
  if (h.startsWith('ja')) return 'ja';
  if (h.startsWith('en')) return 'en';
  return 'zh-TW';
}
function m(req, key, params = {}) {
  const s = MESSAGES[lang(req)][key] || MESSAGES.en[key] || key;
  return s.replace(/\{(\w+)\}/g, (_, k) => (params[k] ?? `{${k}}`));
}
class UserError extends Error {
  constructor(key, params, status = 400) { super(key); this.key = key; this.params = params; this.status = status; }
}

const DDL = `CREATE TABLE IF NOT EXISTS FA_EXCEL_TEMPLATE (
  TemplateID INTEGER PRIMARY KEY AUTOINCREMENT,
  DisplayName TEXT NOT NULL,
  OriginalName TEXT NOT NULL,
  StoredName TEXT NOT NULL,
  FileSize INTEGER,
  CustomerNo TEXT REFERENCES CUSTOMER_MASTER(CustomerNo) ON DELETE SET NULL,
  SheetName TEXT,
  StartRow INTEGER NOT NULL DEFAULT 2,
  Mappings TEXT NOT NULL DEFAULT '[]',
  Remark TEXT,
  CreatedAt TEXT DEFAULT (datetime('now','localtime')),
  CreatedBy TEXT,
  UpdatedAt TEXT,
  UpdatedBy TEXT
)`;

function now() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
const userOf = req => (req.user && (req.user.email || req.user.name)) || null;

// multer decodes the multipart filename as latin1; turn it back into UTF-8 (中文檔名)
function decodeName(name) {
  try { return Buffer.from(name, 'latin1').toString('utf8'); } catch { return name; }
}

// Excel column letters → 1-based index and back
function colToIndex(col) {
  let n = 0;
  for (const ch of col) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}
function indexToCol(n) {
  let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

// Plain text of an ExcelJS cell value (rich text, formula results, hyperlinks, dates)
function cellText(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map(r => r.text || '').join('');
    if ('result' in v) return cellText(v.result);
    if ('text' in v) return cellText(v.text);
    if ('error' in v) return String(v.error);
    return '';
  }
  return String(v);
}

// sheet-type mappings in reading order: by row, then column
function byCell(a, b) {
  const pa = a.column.match(/^([A-Z]+)(\d+)$/), pb = b.column.match(/^([A-Z]+)(\d+)$/);
  return (Number(pa[2]) - Number(pb[2])) || (colToIndex(pa[1]) - colToIndex(pb[1]));
}

async function loadWorkbook(fullPath) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(fullPath);
  return wb;
}

module.exports = function registerFaTemplateRoutes(app, { getDb, SCHEMA }) {
  fs.mkdirSync(FILE_DIR, { recursive: true });
  getDb().exec(DDL);
  const have = new Set(getDb().prepare('PRAGMA table_info(FA_EXCEL_TEMPLATE)').all().map(c => c.name));
  if (!have.has('TemplateType')) getDb().exec("ALTER TABLE FA_EXCEL_TEMPLATE ADD COLUMN TemplateType TEXT NOT NULL DEFAULT 'row'");

  // table → Set(field) for mapping validation
  // Picture tables (PARTS_MASTER, PARTS_ATTACHMENT) map their pictures as one virtual field, Image (all non-empty
  // Picture1-9 placed in the cell, see filings.js), not column by column.
  const fieldsByTable = new Map(SCHEMA.tables.map(t => {
    const names = t.columns.filter(c => c.kind !== 'image').map(c => c.name);
    if (t.columns.some(c => c.kind === 'image')) names.push('Image');
    if (t.table === 'PARTS_MASTER') names.push('Dimension'); // Length*Width*Height + unit, see filings.js
    return [t.table, new Set(names)];
  }));
  // Not a master table: the running number of each part row (1, 2, 3…), see filings.js
  fieldsByTable.set('ITEM_NO', new Set(['ItemNo']));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024 },
  });

  const wrap = handler => async (req, res) => {
    try {
      await handler(req, res, getDb());
    } catch (err) {
      if (err instanceof UserError) return res.status(err.status).json({ success: false, message: m(req, err.key, err.params) });
      console.error('[fa-templates]', err);
      res.status(500).json({ success: false, message: String(err.message || err) });
    }
  };

  const rowToTemplate = r => {
    let mappings = [];
    try { mappings = JSON.parse(r.Mappings || '[]'); } catch { mappings = []; }
    return {
      id: r.TemplateID,
      displayName: r.DisplayName,
      originalName: r.OriginalName,
      fileSize: r.FileSize,
      customerNo: r.CustomerNo,
      customerName: r.CustomerName ?? null,
      templateType: r.TemplateType === 'sheet' ? 'sheet' : 'row',
      sheetName: r.SheetName,
      startRow: r.StartRow,
      mappings,
      remark: r.Remark,
      createdAt: r.CreatedAt,
      createdBy: r.CreatedBy,
      updatedAt: r.UpdatedAt,
      updatedBy: r.UpdatedBy,
    };
  };

  const SELECT = `SELECT t.*, c.CustomerName FROM FA_EXCEL_TEMPLATE t
    LEFT JOIN CUSTOMER_MASTER c ON c.CustomerNo = t.CustomerNo`;

  const getRow = (d, id) => {
    const r = d.prepare(`${SELECT} WHERE t.TemplateID = ?`).get(Number(id));
    if (!r) throw new UserError('notFound', {}, 404);
    return r;
  };
  const filePath = r => {
    const p = path.join(FILE_DIR, r.StoredName);
    if (!fs.existsSync(p)) throw new UserError('fileMissing', {}, 404);
    return p;
  };

  // Validates the upload, reads it once as a workbook, and writes it to templates/.
  const storeUpload = async req => {
    if (!req.file) throw new UserError('noFile');
    const originalName = decodeName(req.file.originalname);
    const ext = path.extname(originalName).toLowerCase();
    if (!ALLOWED_EXT.includes(ext)) throw new UserError('badExt');
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(req.file.buffer); } catch { throw new UserError('badWorkbook'); }
    const firstVisible = wb.worksheets.find(ws => ws.state === 'visible') || wb.worksheets[0];
    const storedName = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`;
    fs.writeFileSync(path.join(FILE_DIR, storedName), req.file.buffer);
    return { originalName, storedName, size: req.file.size, sheetName: firstVisible ? firstVisible.name : null, wb };
  };

  app.get('/api/fa-templates', wrap((req, res, d) => {
    const rows = d.prepare(`${SELECT} ORDER BY t.TemplateID DESC`).all();
    res.json({ success: true, templates: rows.map(rowToTemplate) });
  }));

  app.post('/api/fa-templates/upload', upload.single('file'), wrap(async (req, res, d) => {
    const f = await storeUpload(req);
    const displayName = f.originalName.replace(/\.[^.]+$/, '');
    const r = d.prepare(`INSERT INTO FA_EXCEL_TEMPLATE
      (DisplayName, OriginalName, StoredName, FileSize, SheetName, StartRow, Mappings, CreatedBy)
      VALUES (?, ?, ?, ?, ?, 2, '[]', ?)`)
      .run(displayName, f.originalName, f.storedName, f.size, f.sheetName, userOf(req));
    const template = rowToTemplate(getRow(d, r.lastInsertRowid));
    console.log(`📑 FA 範本已上傳: ${f.originalName} (#${template.id})`);
    res.json({ success: true, message: m(req, 'uploaded'), template });
  }));

  app.get('/api/fa-templates/:id', wrap(async (req, res, d) => {
    const r = getRow(d, req.params.id);
    const wb = await loadWorkbook(filePath(r));
    res.json({
      success: true,
      template: rowToTemplate(r),
      sheets: wb.worksheets.map(ws => ({ name: ws.name, hidden: ws.state !== 'visible', rowCount: ws.rowCount, columnCount: ws.columnCount })),
    });
  }));

  app.get('/api/fa-templates/:id/preview', wrap(async (req, res, d) => {
    const r = getRow(d, req.params.id);
    const wb = await loadWorkbook(filePath(r));
    const sheetName = req.query.sheet || r.SheetName;
    const ws = (sheetName && wb.getWorksheet(sheetName)) || wb.worksheets[0];
    if (!ws) throw new UserError('badSheet', { sheet: sheetName });
    const rowLimit = Math.min(MAX_PREVIEW_ROWS, Math.max(1, parseInt(req.query.rows, 10) || 20));
    const colCount = Math.min(MAX_PREVIEW_COLS, Math.max(ws.columnCount || 0, 1));

    // merged ranges: only the master cell carries the text, so copy it to the whole range
    // for the preview — makes multi-row headers readable
    const mergedText = new Map();
    const merges = [];
    Object.values(ws._merges || {}).forEach(mg => {
      const { top, left, bottom, right } = mg.model || mg;
      merges.push({ top, left, bottom, right });
      const text = cellText(ws.getCell(top, left).value);
      for (let rr = top; rr <= Math.min(bottom, rowLimit); rr++) {
        for (let cc = left; cc <= Math.min(right, colCount); cc++) mergedText.set(`${rr}:${cc}`, text);
      }
    });

    const rows = [];
    for (let rr = 1; rr <= Math.min(rowLimit, Math.max(ws.rowCount, 1)); rr++) {
      const row = ws.getRow(rr);
      const cells = [];
      for (let cc = 1; cc <= colCount; cc++) {
        const merged = mergedText.get(`${rr}:${cc}`);
        cells.push(merged !== undefined ? merged : cellText(row.getCell(cc).value));
      }
      rows.push({ row: rr, cells });
    }
    const columns = Array.from({ length: colCount }, (_, i) => indexToCol(i + 1));
    res.json({ success: true, sheet: ws.name, columns, rows, rowCount: ws.rowCount, merges });
  }));

  app.put('/api/fa-templates/:id', wrap(async (req, res, d) => {
    const r = getRow(d, req.params.id);
    const body = req.body || {};

    const displayName = String(body.displayName ?? '').trim();
    if (!displayName) throw new UserError('nameRequired');

    const templateType = body.templateType === undefined ? (r.TemplateType || 'row') : String(body.templateType);
    if (!['row', 'sheet'].includes(templateType)) throw new UserError('badType');
    const isSheet = templateType === 'sheet';

    const startRow = Number(body.startRow);
    if (!Number.isInteger(startRow) || startRow < 1) throw new UserError('badStartRow');

    const customerNo = body.customerNo ? String(body.customerNo).trim() : null;
    if (customerNo && !d.prepare('SELECT 1 FROM CUSTOMER_MASTER WHERE CustomerNo = ?').get(customerNo)) {
      throw new UserError('badCustomer', { customer: customerNo });
    }

    const sheetName = body.sheetName ? String(body.sheetName) : null;
    if (sheetName) {
      const wb = await loadWorkbook(filePath(r));
      if (!wb.getWorksheet(sheetName)) throw new UserError('badSheet', { sheet: sheetName });
    }

    const seen = new Set();
    const mappings = (Array.isArray(body.mappings) ? body.mappings : [])
      .filter(mp => mp && (mp.column || mp.table || mp.field))
      .map(mp => {
        // row type: a column letter (C); sheet type: a cell address on the form sheet (E3)
        const column = String(mp.column || '').replace(/\$/g, '').trim().toUpperCase();
        const cm = column.match(isSheet ? /^([A-Z]{1,3})(\d{1,7})$/ : /^([A-Z]{1,3})$/);
        if (!cm || colToIndex(cm[1]) > 16384 || (isSheet && (Number(cm[2]) < 1 || Number(cm[2]) > 1048576))) {
          throw new UserError(isSheet ? 'badCell' : 'badColumn', { col: column });
        }
        const table = String(mp.table || '');
        const field = String(mp.field || '');
        if (!fieldsByTable.has(table) || !fieldsByTable.get(table).has(field)) throw new UserError('badField', { table, field });
        if (seen.has(column)) throw new UserError('dupColumn', { col: column });
        seen.add(column);
        const out = { column, header: String(mp.header || '').slice(0, 200), table, field };
        // PARTS_LANGUAGE 一列一個語系：對應到這張表的欄位必須指定語言
        if (table === 'PARTS_LANGUAGE') {
          const lang = String(mp.lang || '').trim();
          if (!lang) throw new UserError('needLanguage', { col: column, table });
          if (!d.prepare('SELECT 1 FROM LANGUAGE_MASTER WHERE LanguageCode = ?').get(lang)) throw new UserError('badLanguage', { lang });
          out.lang = lang;
        }
        // PARTS_ORIGIN 一列一個原產國，PARTS_ATTACHMENT 掛在其中一列下：對應到這兩張表的欄位必須指定國家代碼
        if (table === 'PARTS_ORIGIN' || table === 'PARTS_ATTACHMENT') {
          const country = String(mp.country || '').trim().toUpperCase();
          if (!country) throw new UserError('needCountry', { col: column, table });
          if (!/^[A-Z]{2}$/.test(country)) throw new UserError('badCountry', { country });
          out.country = country;
        }
        return out;
      })
      .sort(isSheet ? byCell : (a, b) => colToIndex(a.column) - colToIndex(b.column));

    const remark = body.remark ? String(body.remark).slice(0, 2000) : null;

    d.prepare(`UPDATE FA_EXCEL_TEMPLATE SET DisplayName = ?, CustomerNo = ?, TemplateType = ?, SheetName = ?, StartRow = ?,
      Mappings = ?, Remark = ?, UpdatedAt = ?, UpdatedBy = ? WHERE TemplateID = ?`)
      .run(displayName, customerNo, templateType, sheetName, startRow, JSON.stringify(mappings), remark, now(), userOf(req), r.TemplateID);
    res.json({ success: true, message: m(req, 'saved'), template: rowToTemplate(getRow(d, r.TemplateID)) });
  }));

  app.post('/api/fa-templates/:id/file', upload.single('file'), wrap(async (req, res, d) => {
    const r = getRow(d, req.params.id);
    const f = await storeUpload(req);
    // keep the configured sheet if the new workbook still has it
    const sheetName = r.SheetName && f.wb.getWorksheet(r.SheetName) ? r.SheetName : f.sheetName;
    d.prepare(`UPDATE FA_EXCEL_TEMPLATE SET OriginalName = ?, StoredName = ?, FileSize = ?, SheetName = ?,
      UpdatedAt = ?, UpdatedBy = ? WHERE TemplateID = ?`)
      .run(f.originalName, f.storedName, f.size, sheetName, now(), userOf(req), r.TemplateID);
    try { fs.unlinkSync(path.join(FILE_DIR, r.StoredName)); } catch { /* already gone */ }
    res.json({ success: true, message: m(req, 'uploaded'), template: rowToTemplate(getRow(d, r.TemplateID)) });
  }));

  app.get('/api/fa-templates/:id/download', wrap((req, res, d) => {
    const r = getRow(d, req.params.id);
    const p = filePath(r);
    const ext = path.extname(r.OriginalName) || '.xlsx';
    const name = `${r.DisplayName}${ext}`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="template${ext}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    fs.createReadStream(p).pipe(res);
  }));

  app.post('/api/fa-templates/:id/delete', wrap((req, res, d) => {
    const r = getRow(d, req.params.id);
    d.prepare('DELETE FROM FA_EXCEL_TEMPLATE WHERE TemplateID = ?').run(r.TemplateID);
    try { fs.unlinkSync(path.join(FILE_DIR, r.StoredName)); } catch { /* already gone */ }
    res.json({ success: true, message: m(req, 'deleted') });
  }));
};
