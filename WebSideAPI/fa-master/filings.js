// ==========================================
// 🗃️ FA 備案系統 > FA 備案文件池 — every Excel generated on the FA Filing File page
//    (/api/parts/export) is kept here, shared by every signed-in user. One row per file in
//    FA_FILING_FILE (same fa_master.db as Master Data); the workbooks live in filings/.
//
//    app.locals.saveFaFiling(buffer, meta, req) → called by /api/parts/export, returns the row id
//    POST /api/fa-filings/generate       → copy a template from the Excel Template Pool into the pool
//    GET  /api/fa-filings                → list
//    GET  /api/fa-filings/:id/download   → the workbook
//    GET  /api/fa-filings/:id/open, POST /api/fa-filings/:id/save → Like Excel editor (routes in index.js)
//    PUT  /api/fa-filings/:id            → { fileName, remark }
//    POST /api/fa-filings/:id/delete     → delete row + file
// ==========================================
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const sharp = require('sharp');

const FILE_DIR = path.join(__dirname, 'filings');
const TEMPLATE_DIR = path.join(__dirname, 'templates'); // Excel 範本池 files (templates.js)

const MESSAGES = {
  en: { noTemplate: 'Select a template file', templateMissing: 'The template file is missing on the server', needPartNos: 'Enter at least one part number', generated: 'Generated', notFound: 'File not found', fileMissing: 'The file is missing on the server', nameRequired: 'File name is required', saved: 'Saved', deleted: 'Deleted' },
  ja: { noTemplate: 'テンプレートを選択してください', templateMissing: 'サーバー上にテンプレートファイルがありません', needPartNos: '商品番号を入力してください', generated: '作成しました', notFound: 'ファイルが見つかりません', fileMissing: 'サーバー上にファイルがありません', nameRequired: 'ファイル名は必須です', saved: '保存しました', deleted: '削除しました' },
  'zh-TW': { noTemplate: '請選擇範本檔案', templateMissing: '伺服器上找不到範本檔案', needPartNos: '請輸入商品編號', generated: '已產生', notFound: '找不到檔案', fileMissing: '伺服器上找不到檔案', nameRequired: '檔案名稱為必填', saved: '已儲存', deleted: '已刪除' },
};
function m(req, key) {
  const h = String(req.headers['accept-language'] || '').toLowerCase();
  const l = h.startsWith('ja') ? 'ja' : h.startsWith('en') ? 'en' : 'zh-TW';
  return MESSAGES[l][key] || MESSAGES.en[key] || key;
}
class UserError extends Error {
  constructor(key, status = 400) { super(key); this.key = key; this.status = status; }
}

const DDL = `CREATE TABLE IF NOT EXISTS FA_FILING_FILE (
  FileID INTEGER PRIMARY KEY AUTOINCREMENT,
  FileName TEXT NOT NULL,
  StoredName TEXT NOT NULL,
  FileSize INTEGER,
  Lang TEXT,
  Origin TEXT,
  Customer TEXT,
  PartCount INTEGER,
  PartNos TEXT NOT NULL DEFAULT '[]',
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
// ---------- pictures (PARTS_MASTER / PARTS_ATTACHMENT Picture1-9) placed into mapped cells ----------
// Natural pixel size from the file header; Excel (and ExcelJS) take PNG, JPEG and GIF.
function pictureInfo(buf) {
  if (buf.length >= 24 && buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') {
    return { extension: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 10 && buf.toString('ascii', 0, 4) === 'GIF8') {
    return { extension: 'gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      // SOF0-SOF15 except DHT (C4), JPG (C8), DAC (CC)
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { extension: 'jpeg', width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      i += 2 + len;
    }
  }
  return null;
}

// Column width (characters) / row height (points) → pixels, as Excel draws them at 100%
const colPx = (ws, c) => Math.round((ws.getColumn(c).width || ws.properties.defaultColWidth || 8.43) * 7 + 5);
const rowPx = (ws, r) => Math.round((ws.getRow(r).height || ws.properties.defaultRowHeight || 15) * 4 / 3);

// Pixel offset from the start of `first` → 0-based cell index + offset in EMU (9525 per
// pixel). Native anchors, because ExcelJS's fractional col/row math assumes its own widths.
function toAnchor(sizes, first, px) {
  let i = 0;
  while (i < sizes.length - 1 && px >= sizes[i]) { px -= sizes[i]; i++; }
  return { index: first - 1 + i, off: Math.round(Math.min(px, sizes[i] - 1) * 9525) };
}

// Pictures are stored full size, but a filing only needs them at the size they're drawn
// in the cell. Re-encoding at 2× that (sharp on zoom and print) keeps filings small, so
// they download and open quickly. Opaque pictures become JPEG, transparent ones stay PNG.
// Never enlarges; on any failure the original goes in unchanged.
const PICTURE_SCALE = 2;
async function shrinkPicture(buffer, info, w, h) {
  const tw = Math.round(w * PICTURE_SCALE), th = Math.round(h * PICTURE_SCALE);
  if (info.width <= tw && info.height <= th && buffer.length < 200 * 1024) return { buffer, extension: info.extension };
  try {
    const img = sharp(buffer, { animated: false }).rotate(); // rotate() applies EXIF orientation
    const opaque = !(await img.metadata()).hasAlpha || (await sharp(buffer).stats()).isOpaque;
    const resized = img.resize({ width: tw, height: th, fit: 'inside', withoutEnlargement: true });
    const out = opaque
      ? await resized.flatten({ background: '#ffffff' }).jpeg({ quality: 85, mozjpeg: true }).toBuffer()
      : await resized.png({ compressionLevel: 9 }).toBuffer();
    return out.length < buffer.length ? { buffer: out, extension: opaque ? 'jpeg' : 'png' } : { buffer, extension: info.extension };
  } catch (err) {
    console.warn('[fa-filings] picture resize failed, using original:', err.message);
    return { buffer, extension: info.extension };
  }
}

// Puts the pictures side by side inside the cell (or its merged area), each scaled to
// fit its equal-width slot and centred in it
async function placePictures(wb, ws, rowNo, colNo, bufs) {
  const pics = bufs.map(b => Buffer.from(b)).map(buffer => ({ buffer, info: pictureInfo(buffer) }))
    .filter(p => p.info && p.info.width && p.info.height);
  if (!pics.length) return 0;
  let top = rowNo, left = colNo, bottom = rowNo, right = colNo;
  for (const range of ws.model.merges || []) {
    const mm = range.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/);
    if (!mm) continue;
    const c1 = ws.getColumn(mm[1]).number, r1 = Number(mm[2]), c2 = ws.getColumn(mm[3]).number, r2 = Number(mm[4]);
    if (rowNo >= r1 && rowNo <= r2 && colNo >= c1 && colNo <= c2) { top = r1; left = c1; bottom = r2; right = c2; break; }
  }
  const widths = [], heights = [];
  for (let c = left; c <= right; c++) widths.push(colPx(ws, c));
  for (let r = top; r <= bottom; r++) heights.push(rowPx(ws, r));
  const boxW = widths.reduce((a, b) => a + b, 0), boxH = heights.reduce((a, b) => a + b, 0);
  const pad = 2;
  const slotW = boxW / pics.length;
  let placed = 0;
  for (const [i, { buffer, info }] of pics.entries()) {
    const scale = Math.min((slotW - pad * 2) / info.width, (boxH - pad * 2) / info.height);
    if (!(scale > 0)) continue;
    const w = Math.max(1, Math.round(info.width * scale)), h = Math.max(1, Math.round(info.height * scale));
    const id = wb.addImage(await shrinkPicture(buffer, info, w, h));
    const x = toAnchor(widths, left, slotW * i + (slotW - w) / 2);
    const y = toAnchor(heights, top, (boxH - h) / 2);
    ws.addImage(id, {
      tl: { nativeCol: x.index, nativeColOff: x.off, nativeRow: y.index, nativeRowOff: y.off },
      ext: { width: w, height: h },
      editAs: 'oneCell',
    });
    placed++;
  }
  return placed;
}

// PARTS_MASTER.Dimension: "Length*Width*Height Unit", e.g. "120*80*45 MM". A missing side
// shows as "-"; with no L/W/H at all it falls back to the diameter ("Ø50 MM").
const num = v => (v === null || v === undefined || v === '' ? null : String(Number(v)));
function dimensionText(row) {
  const unit = row.DimensionUnit ? ` ${row.DimensionUnit}` : '';
  const sides = [row.Length, row.Width, row.Height].map(num);
  if (sides.some(v => v !== null)) return sides.map(v => v ?? '-').join('*') + unit;
  const dia = num(row.Diameter);
  return dia !== null ? `Ø${dia}${unit}` : null;
}

// Excel column letters → 1-based index
const colIndex = col => [...col].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);

const userOf = req => (req.user && (req.user.email || req.user.name)) || null;
const cleanName = s => String(s || '').replace(/[\\/:*?"<>|\r\n]/g, '_').trim().slice(0, 200);

module.exports = function registerFaFilingRoutes(app, { getDb, SCHEMA }) {
  // table → its picture columns (PARTS_MASTER: common pictures, PARTS_ATTACHMENT: per origin)
  const PICTURE_COLS = new Map(SCHEMA.tables.map(t => [t.table, t.columns.filter(c => c.kind === 'image').map(c => c.name)]));
  fs.mkdirSync(FILE_DIR, { recursive: true });
  getDb().exec(DDL);
  const have = new Set(getDb().prepare('PRAGMA table_info(FA_FILING_FILE)').all().map(c => c.name));
  if (!have.has('CustomerNo')) getDb().exec('ALTER TABLE FA_FILING_FILE ADD COLUMN CustomerNo TEXT');
  if (!have.has('TemplateID')) getDb().exec('ALTER TABLE FA_FILING_FILE ADD COLUMN TemplateID INTEGER');

  const wrap = handler => async (req, res) => {
    try {
      await handler(req, res, getDb());
    } catch (err) {
      if (err instanceof UserError) return res.status(err.status).json({ success: false, message: m(req, err.key) });
      console.error('[fa-filings]', err);
      res.status(500).json({ success: false, message: String(err.message || err) });
    }
  };

  const rowToFiling = r => {
    let partNos = [];
    try { partNos = JSON.parse(r.PartNos || '[]'); } catch { partNos = []; }
    return {
      id: r.FileID,
      fileName: r.FileName,
      fileSize: r.FileSize,
      lang: r.Lang,
      origin: r.Origin,
      customer: r.Customer,
      customerNo: r.CustomerNo ?? null,
      templateId: r.TemplateID ?? null,
      templateName: r.TemplateName ?? null,
      partCount: r.PartCount,
      partNos,
      remark: r.Remark,
      createdAt: r.CreatedAt,
      createdBy: r.CreatedBy,
      updatedAt: r.UpdatedAt,
      updatedBy: r.UpdatedBy,
    };
  };
  const SELECT = `SELECT f.*, t.DisplayName AS TemplateName FROM FA_FILING_FILE f
    LEFT JOIN FA_EXCEL_TEMPLATE t ON t.TemplateID = f.TemplateID`;
  const getRow = (d, id) => {
    const r = d.prepare(`${SELECT} WHERE f.FileID = ?`).get(Number(id));
    if (!r) throw new UserError('notFound', 404);
    return r;
  };

  // Used by /api/parts/export in index.js to keep a copy of every generated workbook.
  app.locals.saveFaFiling = (buffer, meta, req) => {
    const ext = meta.ext === '.xlsm' ? '.xlsm' : '.xlsx';
    const storedName = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`;
    fs.writeFileSync(path.join(FILE_DIR, storedName), buffer);
    const partNos = (meta.partNos || []).map(String).slice(0, 1000);
    const r = getDb().prepare(`INSERT INTO FA_FILING_FILE
      (FileName, StoredName, FileSize, Lang, Origin, Customer, CustomerNo, TemplateID, PartCount, PartNos, CreatedAt, CreatedBy)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      cleanName(meta.fileName) || storedName, storedName, buffer.length, meta.lang || null, meta.origin || null,
      meta.customer || null, meta.customerNo || null, Number(meta.templateId) || null,
      partNos.length, JSON.stringify(partNos), now(), userOf(req));
    return Number(r.lastInsertRowid);
  };

  // Used by the Like Excel editor routes in index.js (/api/fa-filings/:id/open, /save)
  app.locals.faFilingFile = id => {
    const r = getRow(getDb(), id);
    const fullPath = path.join(FILE_DIR, r.StoredName);
    if (!fs.existsSync(fullPath)) throw new UserError('fileMissing', 404);
    return { fullPath, file: rowToFiling(r) };
  };
  app.locals.touchFaFiling = (id, size, req) => {
    getDb().prepare('UPDATE FA_FILING_FILE SET FileSize = ?, UpdatedAt = ?, UpdatedBy = ? WHERE FileID = ?')
      .run(size, now(), userOf(req), Number(id));
  };
  // ---------- fill a template with one row per part number ----------
  // FA Filing File page language → LANGUAGE_MASTER.LanguageCode
  const PAGE_LANG_TO_MASTER = { 'zh-TW': 'zh-TW', en: 'en-US', ja: 'ja-JP', vi: 'vi-VN', th: 'th-TH', 'zh-CN': 'zh-CN', ms: 'ms-MY' };
  // FA Filing File page origin → ISO country code (the page offers "VP" for Vietnam)
  const ORIGIN_TO_ISO = { VP: 'VN' };

  // Value of table.field for one part number, given the page's selections
  const makeLookup = (d, ctx) => {
    const cache = new Map();
    const one = (sql, ...args) => {
      const key = sql + '|' + args.join('|');
      if (!cache.has(key)) cache.set(key, d.prepare(sql).get(...args) || null);
      return cache.get(key);
    };
    const all = (sql, ...args) => {
      const key = 'all|' + sql + '|' + args.join('|');
      if (!cache.has(key)) cache.set(key, d.prepare(sql).all(...args));
      return cache.get(key);
    };
    const originRow = (partNo, country = ctx.country) =>
      one('SELECT * FROM PARTS_ORIGIN WHERE PartNo = ? AND CountryCode = ? ORDER BY PartOriginID LIMIT 1', partNo, country);
    return (partNo, mp) => {
      const f = mp.field;
      let row = null;
      switch (mp.table) {
        case 'PARTS_MASTER': row = one('SELECT * FROM PARTS_MASTER WHERE PartNo = ?', partNo); break;
        case 'PARTS_LANGUAGE': row = one('SELECT * FROM PARTS_LANGUAGE WHERE PartNo = ? AND LanguageCode = ?', partNo, mp.lang || ctx.langCode); break;
        case 'PARTS_CUSTOMER': row = one('SELECT * FROM PARTS_CUSTOMER WHERE PartNo = ? AND CustomerNo = ?', partNo, ctx.customerNo); break;
        case 'CUSTOMER_MASTER': row = one('SELECT * FROM CUSTOMER_MASTER WHERE CustomerNo = ?', ctx.customerNo); break;
        case 'LANGUAGE_MASTER': row = one('SELECT * FROM LANGUAGE_MASTER WHERE LanguageCode = ?', mp.lang || ctx.langCode); break;
        case 'PARTS_ORIGIN': row = originRow(partNo, mp.country || ctx.country); break;
        case 'PARTS_ATTACHMENT': {
          const o = originRow(partNo, mp.country || ctx.country); // the mapping's country, else the page's
          // Image skips records without any picture, so it never comes back empty when one has
          const hasPic = f === 'Image' ? `AND (${PICTURE_COLS.get('PARTS_ATTACHMENT').map(c => `${c} IS NOT NULL`).join(' OR ')})` : '';
          row = o && one(`SELECT * FROM PARTS_ATTACHMENT WHERE PartOriginID = ? AND COALESCE(ActiveFlag, 1) = 1 ${hasPic}
            ORDER BY COALESCE(IsPrimary, 0) DESC, AttachmentSeq, AttachmentID LIMIT 1`, o.PartOriginID);
          break;
        }
        case 'HS_DECLARATION': {
          // several declaration elements per part+origin → joined in element order
          const o = originRow(partNo);
          if (!o) return null;
          const vals = all(`SELECT * FROM HS_DECLARATION WHERE PartOriginID = ? AND COALESCE(ActiveFlag, 1) = 1
            ORDER BY ElementSeq, PartDeclarationID`, o.PartOriginID)
            .map(r => r[f]).filter(v => v !== null && v !== undefined && v !== '');
          return vals.length ? [...new Set(vals.map(String))].join('|') : null;
        }
        default: return null;
      }
      // Image = every non-empty picture column of the record, in column order. The
      // attachment's Image also brings the part's common pictures (PARTS_MASTER
      // Picture1-9) after its own, unless the template maps PARTS_MASTER.Image itself.
      if (f === 'Image') {
        const picsOf = (table, r) => (r ? (PICTURE_COLS.get(table) || []).map(c => r[c]) : [])
          .filter(v => v instanceof Uint8Array && v.length);
        const pics = picsOf(mp.table, row);
        if (mp.table === 'PARTS_ATTACHMENT' && !ctx.masterImageMapped) {
          pics.push(...picsOf('PARTS_MASTER', one('SELECT * FROM PARTS_MASTER WHERE PartNo = ?', partNo)));
        }
        return pics.length ? pics : null;
      }
      if (!row) return null;
      if (mp.table === 'PARTS_MASTER' && f === 'Dimension') return dimensionText(row);
      return row[f];
    };
  };

  const DEFAULT_DATA_ROW_PT = 100; // ≈ 133 px

  // Sheet name from a part number: Excel allows 31 chars and none of * ? : \ / [ ],
  // no leading/trailing apostrophe, unique ignoring case
  const sheetNameFor = (partNo, used) => {
    const base = (String(partNo).replace(/[*?:\\/\[\]]/g, '_').replace(/^'+|'+$/g, '').trim() || 'Sheet').slice(0, 31);
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()) || name === 'History'; n++) {
      const suffix = ` (${n})`;
      name = base.slice(0, 31 - suffix.length) + suffix;
    }
    used.add(name.toLowerCase());
    return name;
  };

  // Merged range that holds row/col (1-based), else the cell itself
  const mergeBox = (merges, rowNo, colNo) => {
    for (const range of merges || []) {
      const mm = range.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/);
      if (!mm) continue;
      const c1 = colIndex(mm[1]), r1 = Number(mm[2]), c2 = colIndex(mm[3]), r2 = Number(mm[4]);
      if (rowNo >= r1 && rowNo <= r2 && colNo >= c1 && colNo <= c2) return { top: r1, left: c1, bottom: r2, right: c2 };
    }
    return { top: rowNo, left: colNo, bottom: rowNo, right: colNo };
  };

  // 巴淡備案 style: the configured sheet is a one-part form. It is copied once per part number
  // (values, styles, merges, widths, heights, print setup), each copy named after its part
  // number and filled at the mapped cells; the workbook's original sheets are then dropped.
  // Pictures already on the form inside a mapped Image cell are sample pictures and are not
  // copied; any other picture (a logo…) is kept on every copy.
  const fillSheetTemplate = async (wb, tpl, mappings, partNos, lookup) => {
    const form = (tpl.SheetName && wb.getWorksheet(tpl.SheetName)) || wb.worksheets.find(w => w.state === 'visible') || wb.worksheets[0];
    const formModel = form.model;
    const cells = mappings.map(mp => {
      const mm = String(mp.column).match(/^([A-Z]+)(\d+)$/);
      return mm ? { mp, row: Number(mm[2]), col: colIndex(mm[1]) } : null;
    }).filter(Boolean);
    const pictureBoxes = cells.filter(c => c.mp.field === 'Image')
      .map(c => mergeBox(formModel.merges, c.row, c.col));
    const inBox = (b, r, c) => r >= b.top && r <= b.bottom && c >= b.left && c <= b.right;
    const keptMedia = formModel.media.filter(md => {
      const tl = md.range && md.range.tl;
      if (!tl) return true;
      const r = Math.floor(tl.nativeRow ?? tl.row ?? 0) + 1, c = Math.floor(tl.nativeCol ?? tl.col ?? 0) + 1;
      return !pictureBoxes.some(b => inBox(b, r, c));
    });

    const originals = wb.worksheets.slice();
    const copies = [];
    for (const [i, partNo] of partNos.entries()) {
      const ws = wb.addWorksheet(`__fa_part_${i + 1}`);
      ws.model = {
        ...formModel,
        name: ws.name,
        state: 'visible',
        mergeCells: formModel.merges,
        media: keptMedia.map(md => ({ ...md, range: JSON.parse(JSON.stringify(md.range)) })),
        rows: JSON.parse(JSON.stringify(formModel.rows)),
        // tabSelected on several sheets makes Excel open them grouped
        views: (formModel.views || []).map(v => ({ ...v, tabSelected: i === 0 })),
      };
      for (const { mp, row: rowNo, col: colNo } of cells) {
        const cell = ws.getCell(rowNo, colNo);
        const v = mp.table === 'ITEM_NO' ? i + 1 : lookup(partNo, mp); // Item No. = 1, 2, 3…
        if (Array.isArray(v) || v instanceof Uint8Array) {
          cell.value = null;
          await placePictures(wb, ws, rowNo, colNo, Array.isArray(v) ? v : [v]);
        } else {
          cell.value = v === null || v === undefined ? null : v;
          const style = JSON.parse(JSON.stringify(cell.style || {}));
          style.alignment = { ...(style.alignment || {}), wrapText: true, vertical: style.alignment?.vertical || 'middle' };
          // Item No. is a plain 1, 2, 3…: drop a template date/other format (else it shows as 1/Jan/00)
          if (mp.table === 'ITEM_NO') style.numFmt = 'General';
          cell.style = style;
        }
      }
      copies.push({ ws, partNo });
    }
    originals.forEach(ws => wb.removeWorksheet(ws.id));
    const used = new Set();
    copies.forEach(({ ws, partNo }) => { ws.name = sheetNameFor(partNo, used); });
    // the original active tab / first visible tab may point past the remaining sheets
    wb.views = (wb.views && wb.views.length ? wb.views : [{}]).map(v => ({ ...v, activeTab: 0, firstSheet: 0 }));
    wb.definedNames.model = [];
  };

  const fillTemplate = async (buffer, tpl, partNos, ctx, d) => {
    let mappings = [];
    try { mappings = JSON.parse(tpl.Mappings || '[]'); } catch { mappings = []; }
    if (!mappings.length) return { buffer, filled: false, notFound: [] };

    ctx = { ...ctx, masterImageMapped: mappings.some(mp => mp.table === 'PARTS_MASTER' && mp.field === 'Image') };
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    if (tpl.TemplateType === 'sheet') {
      const lookupSheet = makeLookup(d, ctx);
      const knownSheet = new Set(d.prepare(`SELECT PartNo FROM PARTS_MASTER WHERE PartNo IN (${partNos.map(() => '?').join(',')})`)
        .all(...partNos).map(r => r.PartNo));
      await fillSheetTemplate(wb, tpl, mappings, partNos, lookupSheet);
      return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), filled: true, notFound: partNos.filter(p => !knownSheet.has(p)) };
    }
    const ws = (tpl.SheetName && wb.getWorksheet(tpl.SheetName)) || wb.worksheets.find(w => w.state === 'visible') || wb.worksheets[0];
    const startRow = Math.max(1, Number(tpl.StartRow) || 1);
    const firstRow = ws.getRow(startRow);
    const lookup = makeLookup(d, ctx);
    const known = new Set(d.prepare(`SELECT PartNo FROM PARTS_MASTER WHERE PartNo IN (${partNos.map(() => '?').join(',')})`)
      .all(...partNos).map(r => r.PartNo));

    // Every data row gets a fixed height: the template's first data row's, else a default
    // tall enough for pictures and a few lines of wrapped text. Long text then wraps and
    // is clipped inside its cell instead of spilling over the cells to its right.
    const rowHeight = firstRow.height || DEFAULT_DATA_ROW_PT;

    for (const [i, partNo] of partNos.entries()) {
      const row = ws.getRow(startRow + i);
      row.height = rowHeight;
      for (const mp of mappings) {
        const cell = row.getCell(mp.column);
        // later rows take the first data row's formatting
        if (i > 0) cell.style = JSON.parse(JSON.stringify(firstRow.getCell(mp.column).style || {}));
        const v = mp.table === 'ITEM_NO' ? i + 1 : lookup(partNo, mp); // Item No. = 1, 2, 3…
        if (Array.isArray(v) || v instanceof Uint8Array) {
          cell.value = null;
          await placePictures(wb, ws, startRow + i, cell.col, Array.isArray(v) ? v : [v]);
        } else {
          cell.value = v === null || v === undefined ? null : v;
          // own copy of the style: loaded cells can share one style object
          const style = JSON.parse(JSON.stringify(cell.style || {}));
          style.alignment = { ...(style.alignment || {}), wrapText: true, vertical: style.alignment?.vertical || 'middle' };
          // Item No. is a plain 1, 2, 3…: drop a template date/other format (else it shows as 1/Jan/00)
          if (mp.table === 'ITEM_NO') style.numFmt = 'General';
          cell.style = style;
        }
      }
      row.commit();
    }
    return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), filled: true, notFound: partNos.filter(p => !known.has(p)) };
  };

  app.locals.faFilingErrorMessage = (req, err) => (err instanceof UserError ? { status: err.status, message: m(req, err.key) } : null);

  // 「產生」：把選取的範本檔複製一份放進備案文件池
  app.post('/api/fa-filings/generate', wrap(async (req, res, d) => {
    const body = req.body || {};
    const partNos = [...new Set((Array.isArray(body.partNos) ? body.partNos : []).map(s => String(s || '').trim()).filter(Boolean))];
    if (!partNos.length) throw new UserError('needPartNos');
    const tpl = body.templateId ? d.prepare('SELECT * FROM FA_EXCEL_TEMPLATE WHERE TemplateID = ?').get(Number(body.templateId)) : null;
    if (!tpl) throw new UserError('noTemplate');
    const src = path.join(TEMPLATE_DIR, tpl.StoredName);
    if (!fs.existsSync(src)) throw new UserError('templateMissing', 404);
    const ext = path.extname(tpl.OriginalName || '').toLowerCase() === '.xlsm' ? '.xlsm' : '.xlsx';
    const stamp = now().slice(0, 10).replace(/-/g, '');
    // .xlsm keeps its macros only if copied byte-for-byte, so it is not filled
    const ctx = {
      customerNo: body.customerNo ? String(body.customerNo) : null,
      langCode: PAGE_LANG_TO_MASTER[body.lang] || body.lang || null,
      country: ORIGIN_TO_ISO[body.origin] || body.origin || null,
    };
    const result = ext === '.xlsx'
      ? await fillTemplate(fs.readFileSync(src), tpl, partNos, ctx, d)
      : { buffer: fs.readFileSync(src), filled: false, notFound: [] };
    const id = app.locals.saveFaFiling(result.buffer, {
      fileName: `${tpl.DisplayName}_${body.origin || ''}_${stamp}${ext}`,
      ext, lang: body.lang, origin: body.origin, customer: body.customer, customerNo: body.customerNo,
      templateId: tpl.TemplateID, partNos,
    }, req);
    res.json({ success: true, message: m(req, 'generated'), filled: result.filled, notFound: result.notFound, file: rowToFiling(getRow(d, id)) });
  }));

  app.get('/api/fa-filings', wrap((req, res, d) => {
    const rows = d.prepare(`${SELECT} ORDER BY f.FileID DESC`).all();
    res.json({ success: true, files: rows.map(rowToFiling) });
  }));

  app.get('/api/fa-filings/:id/download', wrap((req, res, d) => {
    const r = getRow(d, req.params.id);
    const p = path.join(FILE_DIR, r.StoredName);
    if (!fs.existsSync(p)) throw new UserError('fileMissing', 404);
    const ext = path.extname(r.StoredName).toLowerCase() || '.xlsx';
    const name = r.FileName.toLowerCase().endsWith(ext) ? r.FileName : `${r.FileName}${ext}`;
    res.setHeader('Content-Type', ext === '.xlsm'
      ? 'application/vnd.ms-excel.sheet.macroEnabled.12'
      : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="filing${ext}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    fs.createReadStream(p).pipe(res);
  }));

  app.put('/api/fa-filings/:id', wrap((req, res, d) => {
    const r = getRow(d, req.params.id);
    const body = req.body || {};
    const fileName = body.fileName === undefined ? r.FileName : cleanName(body.fileName);
    if (!fileName) throw new UserError('nameRequired');
    const remark = body.remark === undefined ? r.Remark : String(body.remark || '').slice(0, 2000);
    d.prepare('UPDATE FA_FILING_FILE SET FileName = ?, Remark = ?, UpdatedAt = ?, UpdatedBy = ? WHERE FileID = ?')
      .run(fileName, remark, now(), userOf(req), r.FileID);
    res.json({ success: true, message: m(req, 'saved'), file: rowToFiling(getRow(d, r.FileID)) });
  }));

  app.post('/api/fa-filings/:id/delete', wrap((req, res, d) => {
    const r = getRow(d, req.params.id);
    d.prepare('DELETE FROM FA_FILING_FILE WHERE FileID = ?').run(r.FileID);
    try { fs.unlinkSync(path.join(FILE_DIR, r.StoredName)); } catch { /* already gone */ }
    res.json({ success: true, message: m(req, 'deleted') });
  }));
};
