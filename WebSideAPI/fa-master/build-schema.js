// Regenerates fa-master/schema.json from the table-spec workbook (one sheet per table:
// 序號 | 欄位 | Type | Key／Constraint | 說明, header on row 4, columns from row 5).
//   node fa-master/build-schema.js [path/to/spec.xlsx]
// The live server only reads schema.json; it never needs the workbook.
const path = require('path');
const fs = require('fs');
const ExcelJS = require('exceljs');

const SPEC = process.argv[2] || path.join(__dirname, 'AAA-schema-spec.xlsx');
const OUT = path.join(__dirname, 'schema.json');

// Sheet → sidebar slug/label (labels are English-only on purpose) and sidebar order.
const TABLES = [
  { sheet: 'CUSTOMER_MASTER', slug: 'customs', label: 'Customs' },
  { sheet: 'PARTS_MASTER', slug: 'parts', label: 'Parts' },
  { sheet: 'LANGUAGE_MASTER', slug: 'languages', label: 'Languages' },
  { sheet: 'PARTS_CUSTOMER', slug: 'parts-customer', label: 'PartsCustomer' },
  { sheet: 'PARTS_ORIGIN', slug: 'parts-origin', label: 'PartsOrigin' },
  { sheet: 'PARTS_LANGUAGE', slug: 'parts-language', label: 'PartsLanguage' },
  { sheet: 'PARTS_ATTACHMENT', slug: 'parts-attachment', label: 'PartsAttachment' },
  { sheet: 'HS_DECLARATION', slug: 'hs-declaration', label: 'HS_declaration' },
];

// Extra unique keys stated in the sheets' notes rather than in the column list.
const UNIQUE = { PARTS_ORIGIN: [['PartNo', 'CountryCode']] };

// Columns shown in FK dropdowns next to the key, per referenced table.
const DISPLAY = {
  PARTS_MASTER: ['PartNo', 'ItemNo', 'Brand', 'Model'],
  CUSTOMER_MASTER: ['CustomerNo', 'CustomerName'],
  LANGUAGE_MASTER: ['LanguageCode', 'LanguageName'],
  PARTS_ORIGIN: ['PartOriginID', 'PartNo', 'CountryCode'],
};

// Picture1-9 columns (VARBINARY(MAX) → kind 'image', stored as a BLOB)
const pictures = desc => [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => ({
  name: `Picture${n}`, sqlType: 'VARBINARY(MAX)', kind: 'image', maxLength: null,
  desc: desc(n), pk: false, identity: false, notNull: false, default: null,
}));

// Changes made on top of the workbook. `drop` columns are removed from the schema and
// from an existing SQLite table at startup (routes.js); `add` columns go before the
// `before` column if given, else where the first dropped column was, else at the end.
// Columns added to an existing SQLite table are appended at startup (routes.js).
const OVERRIDES = {
  // common pictures of the part itself, not tied to a country of origin
  // (origin-specific pictures stay in PARTS_ATTACHMENT)
  PARTS_MASTER: {
    drop: [],
    before: 'ActiveFlag',
    add: pictures(n => `共通圖片 ${n}；與原產國無關（PNG／JPG／GIF，上限 5 MB）`),
  },
  PARTS_ATTACHMENT: {
    drop: ['FileURL', 'FileName', 'FileExtension'],
    add: pictures(n => `圖片 ${n}（PNG／JPG／GIF，上限 5 MB）`),
  },
};

function text(v) {
  if (v == null) return '';
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map(t => t.text).join('');
    if ('result' in v) return text(v.result);
    if ('text' in v) return text(v.text);
  }
  return String(v).trim();
}

function parseType(raw) {
  const t = raw.toUpperCase().replace(/\s+/g, ' ');
  const identity = /IDENTITY/.test(t);
  const m = t.match(/^([A-Z0-9]+)(?:\(([^)]*)\))?/);
  const base = m[1];
  const arg = m[2];
  let kind, maxLength = null;
  if (/CHAR$/.test(base)) {
    kind = 'text';
    if (arg && arg !== 'MAX') maxLength = Number(arg);
  } else if (['INT', 'SMALLINT', 'BIGINT', 'TINYINT'].includes(base)) kind = 'int';
  else if (base === 'BIT') kind = 'bool';
  else if (['DECIMAL', 'NUMERIC', 'FLOAT', 'REAL', 'MONEY'].includes(base)) kind = 'decimal';
  else if (base === 'DATE') kind = 'date';
  else if (base.startsWith('DATETIME')) kind = 'datetime';
  else if (base === 'VARBINARY' || base === 'IMAGE') kind = 'image';
  else throw new Error(`Unknown type ${raw}`);
  return { kind, maxLength, identity };
}

(async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(SPEC);
  const tables = [];
  for (const def of TABLES) {
    const ws = wb.getWorksheet(def.sheet);
    if (!ws) throw new Error(`Sheet ${def.sheet} missing`);
    const columns = [];
    ws.eachRow((row, i) => {
      if (i < 5) return;
      const name = text(row.getCell(2).value);
      if (!name) return;
      const sqlType = text(row.getCell(3).value);
      const key = text(row.getCell(4).value).toUpperCase();
      const desc = text(row.getCell(5).value);
      const { kind, maxLength, identity } = parseType(sqlType);
      const col = {
        name, sqlType, kind, maxLength, desc,
        pk: /\bPK\b/.test(key),
        identity,
        notNull: /NOT NULL/.test(key),
        default: null,
      };
      const d = key.match(/DEFAULT\s+(.+)$/);
      if (d) col.default = /SYSDATETIME/.test(d[1]) ? 'now' : Number(d[1]);
      if (/\bFK\b/.test(key)) {
        const ref = desc.match(/對應\s*([A-Z_]+)\.([A-Za-z]+)/);
        if (!ref) throw new Error(`${def.sheet}.${name}: FK target not found in "${desc}"`);
        col.fk = { table: ref[1], column: ref[2] };
      }
      columns.push(col);
    });
    const ov = OVERRIDES[def.sheet];
    if (ov) {
      const at = ov.before
        ? columns.filter(c => !ov.drop.includes(c.name)).findIndex(c => c.name === ov.before)
        : columns.findIndex(c => ov.drop.includes(c.name));
      for (let i = columns.length - 1; i >= 0; i--) if (ov.drop.includes(columns[i].name)) columns.splice(i, 1);
      columns.splice(at < 0 ? columns.length : at, 0, ...ov.add);
    }
    tables.push({
      table: def.sheet,
      slug: def.slug,
      label: def.label,
      description: text(ws.getCell('A2').value),
      pk: columns.filter(c => c.pk).map(c => c.name),
      unique: UNIQUE[def.sheet] || [],
      display: DISPLAY[def.sheet] || null,
      ...(ov && ov.drop.length ? { dropped: ov.drop } : {}),
      columns,
    });
  }
  fs.writeFileSync(OUT, JSON.stringify({ source: path.basename(SPEC), tables }, null, 2) + '\n');
  console.log(`Wrote ${OUT}: ${tables.map(t => `${t.table}(${t.columns.length})`).join(', ')}`);
})().catch(e => { console.error(e); process.exit(1); });
