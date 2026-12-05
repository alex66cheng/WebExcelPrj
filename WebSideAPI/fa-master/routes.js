// ==========================================
// 🗂️ FA 備案系統 > Master Data — 8 tables in one shared SQLite file.
//    The tables are generated from schema.json (built from the spec workbook by
//    build-schema.js), and every page in the frontend's Master Data group is the same
//    schema-driven grid (my-app-pt1/src/pages/MasterTable.tsx).
//
//    GET  /api/fa-master/schema                 → table + column definitions
//    GET  /api/fa-master/t/:slug                → rows (?q= &page= &pageSize= &sort= &dir=)
//    GET  /api/fa-master/t/:slug/options        → { value, label } list for FK dropdowns
//    POST /api/fa-master/t/:slug                → insert { values, copyFrom? } (copyFrom = key of
//                                                 the record a copy was made from: its pictures
//                                                 are copied unless given in values)
//    PUT  /api/fa-master/t/:slug                → update { key, values }
//    POST /api/fa-master/t/:slug/delete         → delete { key }
//    GET  /api/fa-master/t/:slug/image          → one picture (?col= &key=<JSON>), raw bytes
//
//    Picture columns (kind 'image', e.g. PARTS_MASTER / PARTS_ATTACHMENT Picture1-9) are BLOBs. Row
//    lists return only their byte size (null = no picture); writes take a data: URL,
//    null to remove it, or leave the column out to keep it.
//
//    The data is shared by every signed-in user (unlike the per-user sqlite-dbs/ pool).
// ==========================================
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = require('./schema.json');
const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'fa_master.db');

const bySlug = new Map(SCHEMA.tables.map(t => [t.slug, t]));
const byName = new Map(SCHEMA.tables.map(t => [t.table, t]));

// ---------- messages (en / ja / zh-TW, picked from Accept-Language like i18n.js) ----------
const MESSAGES = {
  en: {
    unknownTable: 'Unknown table',
    required: '{col} is required',
    tooLong: '{col} must be at most {max} characters',
    badInt: '{col} must be a whole number',
    badNumber: '{col} must be a number',
    badDate: '{col} must be a date (YYYY-MM-DD)',
    badDateTime: '{col} must be a date and time',
    duplicate: 'A record with the same key already exists ({cols})',
    fkMissing: 'A referenced record does not exist — check {cols}',
    fkInUse: 'This record is still used by other tables, so it cannot be deleted',
    notFound: 'Record not found',
    badImage: '{col} must be a PNG, JPG or GIF picture',
    imageTooBig: '{col} must be at most {max} MB',
    saved: 'Saved',
    deleted: 'Deleted',
  },
  ja: {
    unknownTable: '不明なテーブルです',
    required: '{col} は必須です',
    tooLong: '{col} は {max} 文字以内で入力してください',
    badInt: '{col} は整数で入力してください',
    badNumber: '{col} は数値で入力してください',
    badDate: '{col} は日付 (YYYY-MM-DD) で入力してください',
    badDateTime: '{col} は日時で入力してください',
    duplicate: '同じキーのレコードが既に存在します ({cols})',
    fkMissing: '参照先のレコードが存在しません — {cols} を確認してください',
    fkInUse: 'このレコードは他のテーブルで使用中のため削除できません',
    notFound: 'レコードが見つかりません',
    badImage: '{col} は PNG／JPG／GIF の画像を指定してください',
    imageTooBig: '{col} は {max} MB 以内にしてください',
    saved: '保存しました',
    deleted: '削除しました',
  },
  'zh-TW': {
    unknownTable: '未知的資料表',
    required: '{col} 為必填',
    tooLong: '{col} 最多 {max} 個字元',
    badInt: '{col} 必須是整數',
    badNumber: '{col} 必須是數字',
    badDate: '{col} 必須是日期 (YYYY-MM-DD)',
    badDateTime: '{col} 必須是日期時間',
    duplicate: '已存在相同鍵值的資料（{cols}）',
    fkMissing: '參照的資料不存在 — 請檢查 {cols}',
    fkInUse: '此筆資料仍被其他資料表使用，無法刪除',
    notFound: '找不到資料',
    badImage: '{col} 必須是 PNG／JPG／GIF 圖片',
    imageTooBig: '{col} 不可超過 {max} MB',
    saved: '已儲存',
    deleted: '已刪除',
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

// ---------- DDL ----------
const q = name => `"${name.replace(/"/g, '""')}"`;
const NOW_SQL = "datetime('now','localtime')";

function columnDdl(t, c) {
  const single = t.pk.length === 1 && c.pk;
  let type = { text: 'TEXT', int: 'INTEGER', bool: 'INTEGER', decimal: 'NUMERIC', date: 'TEXT', datetime: 'TEXT', image: 'BLOB' }[c.kind];
  let s = `${q(c.name)} ${type}`;
  if (single && c.identity) return `${s} PRIMARY KEY AUTOINCREMENT`;
  if (single) s += ' PRIMARY KEY';
  if (c.notNull) s += ' NOT NULL';
  if (c.default === 'now') s += ` DEFAULT (${NOW_SQL})`;
  else if (c.default != null) s += ` DEFAULT ${Number(c.default)}`;
  if (c.kind === 'bool') s += ` CHECK (${q(c.name)} IN (0,1))`;
  if (c.fk) s += ` REFERENCES ${q(c.fk.table)}(${q(c.fk.column)})`;
  return s;
}

function tableDdl(t) {
  const parts = t.columns.map(c => columnDdl(t, c));
  if (t.pk.length > 1) parts.push(`PRIMARY KEY (${t.pk.map(q).join(', ')})`);
  for (const u of t.unique) parts.push(`UNIQUE (${u.map(q).join(', ')})`);
  return `CREATE TABLE IF NOT EXISTS ${q(t.table)} (\n  ${parts.join(',\n  ')}\n)`;
}

// Parents before children so REFERENCES resolve cleanly.
function createOrder() {
  const done = new Set();
  const out = [];
  const visit = t => {
    if (done.has(t.table)) return;
    done.add(t.table);
    for (const c of t.columns) if (c.fk && c.fk.table !== t.table) visit(byName.get(c.fk.table));
    out.push(t);
  };
  SCHEMA.tables.forEach(visit);
  return out;
}

// Brings a table created from an older schema.json up to date: drops the columns the
// schema lists in `dropped` and adds the ones it doesn't have yet (as nullable).
function syncColumns(d, t) {
  const have = new Set(d.prepare(`PRAGMA table_info(${q(t.table)})`).all().map(r => r.name));
  for (const name of t.dropped || []) {
    if (have.has(name)) { d.exec(`ALTER TABLE ${q(t.table)} DROP COLUMN ${q(name)}`); have.delete(name); }
  }
  for (const c of t.columns) {
    if (!have.has(c.name)) d.exec(`ALTER TABLE ${q(t.table)} ADD COLUMN ${columnDdl(t, { ...c, notNull: false })}`);
  }
}

let db = null;
function getDb() {
  if (db) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  for (const t of createOrder()) {
    db.exec(tableDdl(t));
    syncColumns(db, t);
    for (const c of t.columns) {
      if (c.fk) db.exec(`CREATE INDEX IF NOT EXISTS ${q(`ix_${t.table}_${c.name}`)} ON ${q(t.table)}(${q(c.name)})`);
    }
  }
  // Starter languages so PARTS_LANGUAGE / PARTS_ATTACHMENT have something to point at.
  const n = db.prepare('SELECT COUNT(*) AS n FROM LANGUAGE_MASTER').get().n;
  if (n === 0) {
    const ins = db.prepare('INSERT INTO LANGUAGE_MASTER (LanguageCode, LanguageName, LocalName, SortOrder) VALUES (?, ?, ?, ?)');
    [['zh-TW', 'Chinese (Traditional)', '繁體中文', 1], ['en-US', 'English', 'English', 2],
     ['ja-JP', 'Japanese', '日本語', 3], ['th-TH', 'Thai', 'ไทย', 4], ['vi-VN', 'Vietnamese', 'Tiếng Việt', 5]]
      .forEach(r => ins.run(...r));
  }
  return db;
}
function closeDb() { if (db) { try { db.close(); } catch { /* ignore */ } db = null; } }
process.on('exit', closeDb);

// ---------- value coercion ----------
const AUTO_INSERT = new Set(['CreatedAt', 'UpdatedAt', 'CreatedBy', 'UpdatedBy']);

const IMAGE_MAX_MB = 5;
// no WEBP: Excel can't hold it, and pictures get placed into filing workbooks
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif'];

function imageType(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  return null;
}

function coerceImage(c, raw) {
  const mm = typeof raw === 'string' && raw.match(/^data:([\w/+.-]+);base64,(.*)$/s);
  if (!mm || !IMAGE_TYPES.includes(mm[1].toLowerCase())) throw new UserError('badImage', { col: c.name });
  const buf = Buffer.from(mm[2], 'base64');
  if (buf.length > IMAGE_MAX_MB * 1024 * 1024) throw new UserError('imageTooBig', { col: c.name, max: IMAGE_MAX_MB });
  if (!imageType(buf)) throw new UserError('badImage', { col: c.name });
  return buf;
}

// SELECT list that returns picture columns as their byte size instead of the bytes
function selectList(t) {
  return t.columns.map(c => (c.kind === 'image' ? `length(${q(c.name)}) AS ${q(c.name)}` : q(c.name))).join(', ');
}

function coerce(c, raw) {
  if (raw === undefined || raw === null) return null;
  if (c.kind === 'image') return raw === '' ? null : coerceImage(c, raw);
  if (c.kind === 'bool') return raw === true || raw === 1 || raw === '1' || raw === 'true' ? 1 : 0;
  let v = typeof raw === 'string' ? raw.trim() : raw;
  if (v === '') return null;
  switch (c.kind) {
    case 'text': {
      v = String(v);
      if (c.maxLength && [...v].length > c.maxLength) throw new UserError('tooLong', { col: c.name, max: c.maxLength });
      return v;
    }
    case 'int': {
      const n = Number(v);
      if (!Number.isInteger(n)) throw new UserError('badInt', { col: c.name });
      return n;
    }
    case 'decimal': {
      const n = Number(v);
      if (!Number.isFinite(n)) throw new UserError('badNumber', { col: c.name });
      return n;
    }
    case 'date': {
      v = String(v).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(Date.parse(v))) throw new UserError('badDate', { col: c.name });
      return v;
    }
    case 'datetime': {
      const mm = String(v).match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?/);
      if (!mm) throw new UserError('badDateTime', { col: c.name });
      return `${mm[1]} ${mm[2]}${mm[3] || ':00'}`;
    }
    default: return v;
  }
}

function now() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function translateSqliteError(err, t) {
  const msg = String(err.message || '');
  if (/UNIQUE constraint failed|PRIMARY KEY/.test(msg)) {
    const cols = (msg.match(/failed: (.+)$/) || [])[1] || t.pk.join(', ');
    return new UserError('duplicate', { cols: cols.replace(new RegExp(`${t.table}\\.`, 'g'), '') }, 409);
  }
  if (/FOREIGN KEY constraint failed/.test(msg)) {
    return new UserError('fkMissing', { cols: t.columns.filter(c => c.fk).map(c => c.name).join(', ') }, 409);
  }
  if (/NOT NULL constraint failed: \S+\.(\w+)/.test(msg)) {
    return new UserError('required', { col: msg.match(/NOT NULL constraint failed: \S+\.(\w+)/)[1] });
  }
  return err;
}

function keyWhere(t, key) {
  if (!key || typeof key !== 'object') throw new UserError('notFound', {}, 404);
  const vals = t.pk.map(name => {
    const c = t.columns.find(x => x.name === name);
    const v = coerce(c, key[name]);
    if (v == null) throw new UserError('notFound', {}, 404);
    return v;
  });
  return { sql: t.pk.map(n => `${q(n)} = ?`).join(' AND '), vals };
}

// ---------- routes ----------
module.exports = function registerFaMasterRoutes(app) {
  const withTable = handler => (req, res) => {
    const t = bySlug.get(req.params.slug);
    if (!t) return res.status(404).json({ success: false, message: m(req, 'unknownTable') });
    try {
      handler(req, res, t, getDb());
    } catch (err) {
      const e = err instanceof UserError ? err : translateSqliteError(err, t);
      if (e instanceof UserError) return res.status(e.status).json({ success: false, message: m(req, e.key, e.params) });
      console.error('[fa-master]', err);
      res.status(500).json({ success: false, message: String(err.message || err) });
    }
  };

  app.get('/api/fa-master/schema', (req, res) => {
    res.json({ success: true, tables: SCHEMA.tables });
  });

  app.get('/api/fa-master/t/:slug', withTable((req, res, t, d) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(500, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
    const sortCol = t.columns.find(c => c.name === req.query.sort && c.kind !== 'image');
    const dir = req.query.dir === 'desc' ? 'DESC' : 'ASC';
    const orderBy = sortCol ? `${q(sortCol.name)} ${dir}` : t.pk.map(n => q(n)).join(', ');

    let where = '';
    const params = [];
    const term = String(req.query.q || '').trim();
    if (term) {
      const like = `%${term.replace(/[\\%_]/g, ch => '\\' + ch)}%`;
      const cols = t.columns.filter(c => c.kind !== 'bool' && c.kind !== 'image');
      where = 'WHERE ' + cols.map(c => `CAST(${q(c.name)} AS TEXT) LIKE ? ESCAPE '\\'`).join(' OR ');
      cols.forEach(() => params.push(like));
    }
    const total = d.prepare(`SELECT COUNT(*) AS n FROM ${q(t.table)} ${where}`).get(...params).n;
    const rows = d.prepare(`SELECT ${selectList(t)} FROM ${q(t.table)} ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (page - 1) * pageSize);
    res.json({ success: true, rows, total, page, pageSize });
  }));

  app.get('/api/fa-master/t/:slug/options', withTable((req, res, t, d) => {
    if (t.pk.length !== 1) return res.json({ success: true, options: [] });
    const keyCol = t.pk[0];
    const cols = (t.display || [keyCol]).filter(n => t.columns.some(c => c.name === n));
    // ?q=   type-to-search: matches any display column, key-prefix matches first
    // ?value= the one option for a stored key (to show its label)
    // ?limit= page size (search default 50); with neither q nor limit the old full list (5000)
    const term = String(req.query.q || '').trim();
    const hasValue = req.query.value != null && req.query.value !== '';
    const searching = term || req.query.limit != null || hasValue;
    const limit = searching ? Math.min(Math.max(Number(req.query.limit) || 50, 1), 500) : 5000;
    let where = '';
    let order = q(cols[0]);
    const params = [];
    if (hasValue) {
      where = `WHERE ${q(keyCol)} = ?`;
      params.push(req.query.value);
    } else if (term) {
      const esc = term.replace(/[\\%_]/g, ch => '\\' + ch);
      where = 'WHERE ' + cols.map(n => `CAST(${q(n)} AS TEXT) LIKE ? ESCAPE '\\'`).join(' OR ');
      cols.forEach(() => params.push(`%${esc}%`));
      order = `CASE WHEN CAST(${q(keyCol)} AS TEXT) LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END, ${order}`;
    }
    const orderParams = term && !hasValue ? [`${term.replace(/[\\%_]/g, ch => '\\' + ch)}%`] : [];
    const rows = d.prepare(`SELECT ${cols.map(q).join(', ')} FROM ${q(t.table)} ${where} ORDER BY ${order} LIMIT ?`)
      .all(...params, ...orderParams, limit + 1);
    res.json({
      success: true,
      more: rows.length > limit,
      options: rows.slice(0, limit).map(r => ({ value: r[keyCol], label: cols.map(n => r[n]).filter(v => v != null && v !== '').join(' · ') })),
    });
  }));

  app.post('/api/fa-master/t/:slug', withTable((req, res, t, d) => {
    const input = (req.body && req.body.values) || {};
    const user = (req.user && (req.user.email || req.user.name)) || null;
    // Copy: pictures left out of `values` are taken from the copyFrom record
    let copySrc = null;
    if (req.body && req.body.copyFrom && t.columns.some(c => c.kind === 'image')) {
      const w = keyWhere(t, req.body.copyFrom);
      copySrc = d.prepare(`SELECT * FROM ${q(t.table)} WHERE ${w.sql}`).get(...w.vals);
      if (!copySrc) throw new UserError('notFound', {}, 404);
    }
    const names = [];
    const vals = [];
    for (const c of t.columns) {
      if (c.identity) continue;
      let v;
      if (c.name === 'CreatedBy') v = user;
      else if (c.name === 'UpdatedAt' || c.name === 'UpdatedBy') continue;
      else if (c.name === 'CreatedAt') continue; // DEFAULT now
      else if (c.kind === 'image' && copySrc && input[c.name] === undefined) v = copySrc[c.name] ?? null;
      else {
        v = coerce(c, input[c.name]);
        if (v == null && c.default != null && c.default !== 'now') v = c.default;
      }
      if (v == null && c.notNull && !AUTO_INSERT.has(c.name)) throw new UserError('required', { col: c.name });
      names.push(c.name);
      vals.push(v);
    }
    const r = d.prepare(`INSERT INTO ${q(t.table)} (${names.map(q).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...vals);
    const identity = t.columns.find(c => c.identity);
    const key = identity
      ? { [identity.name]: Number(r.lastInsertRowid) }
      : Object.fromEntries(t.pk.map(n => [n, vals[names.indexOf(n)]]));
    const w = keyWhere(t, key);
    const row = d.prepare(`SELECT ${selectList(t)} FROM ${q(t.table)} WHERE ${w.sql}`).get(...w.vals);
    res.json({ success: true, message: m(req, 'saved'), row });
  }));

  app.put('/api/fa-master/t/:slug', withTable((req, res, t, d) => {
    const { key, values = {} } = req.body || {};
    const w = keyWhere(t, key);
    const user = (req.user && (req.user.email || req.user.name)) || null;
    const sets = [];
    const vals = [];
    for (const c of t.columns) {
      if (c.pk || c.name === 'CreatedAt' || c.name === 'CreatedBy') continue; // keys are immutable
      let v;
      if (c.name === 'UpdatedAt') v = now();
      else if (c.name === 'UpdatedBy') v = user;
      else if (!(c.name in values)) continue;
      else {
        v = coerce(c, values[c.name]);
        if (v == null && c.notNull) {
          if (c.default != null && c.default !== 'now') v = c.default;
          else throw new UserError('required', { col: c.name });
        }
      }
      sets.push(`${q(c.name)} = ?`);
      vals.push(v);
    }
    const r = d.prepare(`UPDATE ${q(t.table)} SET ${sets.join(', ')} WHERE ${w.sql}`).run(...vals, ...w.vals);
    if (r.changes === 0) throw new UserError('notFound', {}, 404);
    const row = d.prepare(`SELECT ${selectList(t)} FROM ${q(t.table)} WHERE ${w.sql}`).get(...w.vals);
    res.json({ success: true, message: m(req, 'saved'), row });
  }));

  app.get('/api/fa-master/t/:slug/image', withTable((req, res, t, d) => {
    const c = t.columns.find(x => x.name === req.query.col && x.kind === 'image');
    if (!c) throw new UserError('notFound', {}, 404);
    let key;
    try { key = JSON.parse(String(req.query.key || '')); } catch { key = null; }
    const w = keyWhere(t, key);
    const r = d.prepare(`SELECT ${q(c.name)} AS img FROM ${q(t.table)} WHERE ${w.sql}`).get(...w.vals);
    if (!r || !r.img) throw new UserError('notFound', {}, 404);
    const buf = Buffer.from(r.img);
    res.set('Content-Type', imageType(buf) || 'application/octet-stream');
    res.set('Cache-Control', 'private, no-cache');
    res.send(buf);
  }));

  app.post('/api/fa-master/t/:slug/delete', withTable((req, res, t, d) => {
    const w = keyWhere(t, (req.body || {}).key);
    let r;
    try {
      r = d.prepare(`DELETE FROM ${q(t.table)} WHERE ${w.sql}`).run(...w.vals);
    } catch (err) {
      if (/FOREIGN KEY constraint failed/.test(String(err.message))) throw new UserError('fkInUse', {}, 409);
      throw err;
    }
    if (r.changes === 0) throw new UserError('notFound', {}, 404);
    res.json({ success: true, message: m(req, 'deleted') });
  }));

  getDb(); // create the file + tables at startup
  console.log(`🗂️ FA master data SQLite: ${DB_PATH}`);

  // 📑 Excel 範本池 (customer filing templates) — same SQLite file, see templates.js
  require('./templates')(app, { getDb, SCHEMA });

  // 🗃️ FA 備案文件池 (generated filing files) — same SQLite file, see filings.js
  require('./filings')(app, { getDb, SCHEMA });
};
