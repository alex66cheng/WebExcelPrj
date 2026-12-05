// 📑 FA 備案系統 > Excel 範本池 — routes /fa-templates (list + upload) and /fa-templates/:id (config).
// Backed by /api/fa-templates (WebSideAPI/fa-master/templates.js). A template's config is its
// display name, customer, sheet, data start row and Excel column → master table.field mappings.
// Two layouts: 'row' (one row per part number, mappings are column letters) and 'sheet'
// (one sheet per part number, the sheet is a form and mappings are cell addresses like E3).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { apiFetch } from '../config/apiBase';
import { useT } from '../i18n/useI18n';
import dict from '../i18n/locales/faTemplates';

// column: a column letter (row type) or a cell address on the form sheet (sheet type)
interface Mapping { column: string; header: string; table: string; field: string; lang?: string; country?: string }
type TemplateType = 'row' | 'sheet';

// PARTS_LANGUAGE holds one row per language, so its mappings also pick a language
const LANG_TABLE = 'PARTS_LANGUAGE';
// PARTS_ORIGIN holds one row per country of origin, and PARTS_ATTACHMENT rows belong to
// one of those, so mappings to either table also pick a CountryCode
const ORIGIN_TABLES = new Set(['PARTS_ORIGIN', 'PARTS_ATTACHMENT']);
// Not a master table: the running number of each part row (1, 2, 3…), see fa-master/filings.js
const ITEM_NO_TABLE: SchemaTable = {
  table: 'ITEM_NO', slug: '', label: 'Item No.',
  columns: [{ name: 'ItemNo', sqlType: 'INT', desc: '1, 2, 3… one per part row' }],
};
const COUNTRY_CODES = ['TW', 'JP', 'CN', 'VN', 'TH', 'MY'];
interface Template {
  id: number;
  displayName: string;
  originalName: string;
  fileSize: number | null;
  customerNo: string | null;
  customerName: string | null;
  templateType: TemplateType;
  sheetName: string | null;
  startRow: number;
  mappings: Mapping[];
  remark: string | null;
  createdAt: string | null;
  createdBy: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
}
interface SheetInfo { name: string; hidden: boolean; rowCount: number; columnCount: number }
interface Merge { top: number; left: number; bottom: number; right: number }
interface Preview { sheet: string; columns: string[]; rows: { row: number; cells: string[] }[]; rowCount: number; merges?: Merge[] }
interface SchemaColumn { name: string; desc?: string; sqlType: string; kind?: string; identity?: boolean }
interface SchemaTable { table: string; slug: string; label: string; columns: SchemaColumn[] }
interface Option { value: string; label: string }

const inputCls =
  'w-full px-2.5 py-1.5 border border-[#CFD6D5] rounded-md bg-white text-sm text-[#333333] focus:outline-none focus:border-[#1E6F64] focus:ring-1 focus:ring-[#1E6F64]';
const btnPrimary =
  'px-5 py-2 bg-[#1E6F64] text-white text-sm font-semibold rounded-md hover:bg-[#185A51] disabled:bg-gray-300';
const btnSecondary =
  'px-4 py-2 bg-white border border-[#CFD6D5] text-[#333333] text-sm font-semibold rounded-md hover:bg-[#F0F8F6] disabled:opacity-50';
const btnLink = 'text-sm text-[#1E6F64] hover:underline disabled:opacity-50';

const colIndex = (col: string) => [...col].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const CELL_RE = /^([A-Z]{1,3})(\d{1,7})$/;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function apiJson<T = Record<string, unknown>>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) throw new Error(data.message || `HTTP ${res.status}`);
  return data as T;
}

async function downloadTemplate(tpl: Template) {
  const res = await apiFetch(`/api/fa-templates/${tpl.id}/download`);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.message || `HTTP ${res.status}`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${tpl.displayName}${tpl.originalName.match(/\.[^.]+$/)?.[0] || '.xlsx'}`;
  a.click();
  URL.revokeObjectURL(url);
}

// ============================== list ==============================
export function FaTemplateList() {
  const t = useT(dict);
  const navigate = useNavigate();
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [search, setSearch] = useState('');
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const data = await apiJson<{ templates: Template[] }>('/api/fa-templates');
      setTemplates(data.templates);
    } catch (err) {
      setError(`${t('loadFailed')}: ${errText(err)}`);
      setTemplates([]);
    }
  }, [t]);
  useEffect(() => { load(); }, [load]);

  const onUpload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    setError('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const data = await apiJson<{ template: Template }>('/api/fa-templates/upload', { method: 'POST', body: fd });
      navigate(`/fa-templates/${data.template.id}`);
    } catch (err) {
      setError(errText(err));
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const onDelete = async (tpl: Template) => {
    if (!window.confirm(t('confirmDelete', { name: tpl.displayName }))) return;
    try {
      await apiJson(`/api/fa-templates/${tpl.id}/delete`, { method: 'POST' });
      setTemplates(list => (list || []).filter(x => x.id !== tpl.id));
    } catch (err) {
      setError(errText(err));
    }
  };

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return templates || [];
    return (templates || []).filter(x =>
      [x.displayName, x.originalName, x.customerNo, x.customerName].some(v => (v || '').toLowerCase().includes(term)));
  }, [templates, search]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-[#1E6F64]">{t('title')}</h1>
          <p className="text-sm text-[#666666] mt-1">{t('subtitle')}</p>
        </div>
        <div className="flex items-center gap-2">
          <input className={`${inputCls} w-64`} placeholder={t('search')} value={search} onChange={e => setSearch(e.target.value)} />
          <input ref={fileRef} type="file" accept=".xlsx,.xlsm" className="hidden" onChange={e => onUpload(e.target.files?.[0])} />
          <button className={btnPrimary} disabled={uploading} onClick={() => fileRef.current?.click()}>
            {uploading ? t('uploading') : t('upload')}
          </button>
        </div>
      </div>

      {error && <div className="px-3 py-2 rounded-md bg-red-50 border border-red-200 text-sm text-red-700">{error}</div>}

      <div className="overflow-x-auto border border-[#E2E8E7] rounded-lg">
        <table className="w-full text-sm">
          <thead className="bg-[#F0F8F6] text-[#1E6F64]">
            <tr>
              {(['colName', 'colType', 'colCustomer', 'colSheet', 'colStartRow', 'colMappings', 'colUpdated', 'colActions'] as const).map(k => (
                <th key={k} className="text-left font-semibold px-3 py-2 whitespace-nowrap">{t(k)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {templates === null && (
              <tr><td colSpan={8} className="px-3 py-6 text-center text-[#94A3B8]">…</td></tr>
            )}
            {templates !== null && filtered.length === 0 && (
              <tr><td colSpan={8} className="px-3 py-6 text-center text-[#94A3B8]">{t('empty')}</td></tr>
            )}
            {filtered.map(tpl => (
              <tr key={tpl.id} className="border-t border-[#E2E8E7] hover:bg-[#FAFCFC]">
                <td className="px-3 py-2">
                  <Link to={`/fa-templates/${tpl.id}`} className="font-medium text-[#1E6F64] hover:underline">{tpl.displayName}</Link>
                  <div className="text-xs text-[#94A3B8]">{tpl.originalName}</div>
                </td>
                <td className="px-3 py-2 whitespace-nowrap">{tpl.templateType === 'sheet' ? t('typeSheetShort') : t('typeRowShort')}</td>
                <td className="px-3 py-2">
                  {tpl.customerNo
                    ? <>{tpl.customerNo}{tpl.customerName && <span className="text-[#666666]"> · {tpl.customerName}</span>}</>
                    : <span className="text-[#94A3B8]">{t('notConfigured')}</span>}
                </td>
                <td className="px-3 py-2">{tpl.sheetName || '—'}</td>
                <td className="px-3 py-2">{tpl.templateType === 'sheet' ? '—' : tpl.startRow}</td>
                <td className="px-3 py-2">
                  {tpl.mappings.length > 0 ? tpl.mappings.length : <span className="text-[#94A3B8]">{t('notConfigured')}</span>}
                </td>
                <td className="px-3 py-2 whitespace-nowrap text-[#666666]">{tpl.updatedAt || tpl.createdAt}</td>
                <td className="px-3 py-2 whitespace-nowrap">
                  <div className="flex gap-3">
                    <Link to={`/fa-templates/${tpl.id}`} className={btnLink}>{t('configure')}</Link>
                    <button className={btnLink} onClick={() => downloadTemplate(tpl).catch(e => setError(errText(e)))}>{t('download')}</button>
                    <button className="text-sm text-red-600 hover:underline" onClick={() => onDelete(tpl)}>{t('delete')}</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ============================== config ==============================
let schemaPromise: Promise<SchemaTable[]> | null = null;
function loadSchema(): Promise<SchemaTable[]> {
  if (!schemaPromise) {
    schemaPromise = apiJson<{ tables: SchemaTable[] }>('/api/fa-master/schema')
      // Picture columns (PARTS_MASTER / PARTS_ATTACHMENT Picture1-9) map as one virtual field, Image:
      // every non-empty picture is placed side by side in the cell (fa-master/filings.js)
      .then(d => d.tables.map(tb => {
        // PARTS_MASTER.Dimension: virtual field, Length*Width*Height + DimensionUnit
        // (e.g. "120*80*45 MM"), built in fa-master/filings.js
        if (tb.table === 'PARTS_MASTER') {
          const dimension: SchemaColumn = {
            name: 'Dimension', kind: 'text', sqlType: 'L*W*H UNIT',
            desc: 'Length*Width*Height + DimensionUnit, e.g. 120*80*45 MM',
          };
          const at = tb.columns.findIndex(c => c.name === 'DimensionUnit') + 1 || tb.columns.length;
          tb = { ...tb, columns: [...tb.columns.slice(0, at), dimension, ...tb.columns.slice(at)] };
        }
        const pics = tb.columns.filter(c => c.kind === 'image');
        if (!pics.length) return tb;
        const image: SchemaColumn = {
          name: 'Image', kind: 'image', sqlType: 'IMAGE',
          desc: `${pics.map(c => c.name).join(' + ')} (all non-empty pictures)`,
        };
        return { ...tb, columns: [...tb.columns.filter(c => c.kind !== 'image'), image] };
      }).concat(ITEM_NO_TABLE))
      .catch(e => { schemaPromise = null; throw e; });
  }
  return schemaPromise;
}

interface Form { displayName: string; customerNo: string; templateType: TemplateType; sheetName: string; startRow: string; remark: string; mappings: Mapping[] }

const toForm = (tpl: Template): Form => ({
  displayName: tpl.displayName,
  customerNo: tpl.customerNo || '',
  templateType: tpl.templateType === 'sheet' ? 'sheet' : 'row',
  sheetName: tpl.sheetName || '',
  startRow: String(tpl.startRow),
  remark: tpl.remark || '',
  mappings: tpl.mappings.map(mp => ({ ...mp })),
});

export function FaTemplateConfig() {
  const t = useT(dict);
  const { id } = useParams();
  const [template, setTemplate] = useState<Template | null>(null);
  const [sheets, setSheets] = useState<SheetInfo[]>([]);
  const [form, setForm] = useState<Form | null>(null);
  const [savedJson, setSavedJson] = useState('');
  const [schema, setSchema] = useState<SchemaTable[]>([]);
  const [customers, setCustomers] = useState<Option[]>([]);
  const [languages, setLanguages] = useState<Option[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewRows, setPreviewRows] = useState(20);
  const [saving, setSaving] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const applyTemplate = useCallback((tpl: Template) => {
    setTemplate(tpl);
    const f = toForm(tpl);
    setForm(f);
    setSavedJson(JSON.stringify(f));
  }, []);

  const loadTemplate = useCallback(async () => {
    try {
      const data = await apiJson<{ template: Template; sheets: SheetInfo[] }>(`/api/fa-templates/${id}`);
      applyTemplate(data.template);
      setSheets(data.sheets);
    } catch (err) {
      setError(errText(err));
    }
  }, [id, applyTemplate]);

  useEffect(() => { loadTemplate(); }, [loadTemplate]);
  useEffect(() => {
    loadSchema().then(setSchema).catch(err => setError(errText(err)));
    apiJson<{ options: Option[] }>('/api/fa-master/t/customs/options')
      .then(d => setCustomers(d.options))
      .catch(() => { /* customer list falls back to the saved value */ });
    apiJson<{ options: Option[] }>('/api/fa-master/t/languages/options')
      .then(d => setLanguages(d.options))
      .catch(err => setError(errText(err)));
  }, []);

  const sheetName = form?.sheetName || '';
  const fileKey = template ? `${template.originalName}|${template.updatedAt}` : '';
  useEffect(() => {
    if (!id || !fileKey) return;
    let cancelled = false;
    const p = new URLSearchParams({ rows: String(previewRows) });
    if (sheetName) p.set('sheet', sheetName);
    apiJson<Preview>(`/api/fa-templates/${id}/preview?${p}`)
      .then(d => { if (!cancelled) setPreview(d); })
      .catch(err => { if (!cancelled) setError(errText(err)); });
    return () => { cancelled = true; };
    // fileKey changes when the workbook is replaced, so the preview reloads
  }, [id, sheetName, previewRows, fileKey]);

  const dirty = form ? JSON.stringify(form) !== savedJson : false;
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const startRow = Math.max(1, parseInt(form?.startRow || '', 10) || 1);
  const headerRowIdx = startRow - 1; // 1-based row number of the header, 0 = none

  // header text per column letter, read from the row above the start row
  const headerByColumn = useMemo(() => {
    const map: Record<string, string> = {};
    const row = preview?.rows.find(r => r.row === headerRowIdx);
    preview?.columns.forEach((col, i) => { map[col] = (row?.cells[i] || '').trim(); });
    return map;
  }, [preview, headerRowIdx]);

  const isSheet = form?.templateType === 'sheet';

  // sheet type: text of a preview cell, and the merged area it belongs to
  const cellText = (row: number, col: number) => {
    const r = preview?.rows.find(x => x.row === row);
    return (r?.cells[col - 1] || '').trim();
  };
  const mergeAt = (row: number, col: number) =>
    preview?.merges?.find(m => row >= m.top && row <= m.bottom && col >= m.left && col <= m.right);
  // label of a form cell: the text to its left (outside its merged area), else the text above
  const labelForCell = (addr: string) => {
    const mm = addr.match(CELL_RE);
    if (!mm) return '';
    const row = Number(mm[2]), col = colIndex(mm[1]);
    const box = mergeAt(row, col) || { top: row, left: col, bottom: row, right: col };
    return (box.left > 1 ? cellText(box.top, box.left - 1) : '') || (box.top > 1 ? cellText(box.top - 1, box.left) : '');
  };

  const tableByName = useMemo(() => new Map(schema.map(s => [s.table, s])), [schema]);

  const update = (patch: Partial<Form>) => setForm(f => (f ? { ...f, ...patch } : f));
  const setMappings = (fn: (list: Mapping[]) => Mapping[]) => setForm(f => (f ? { ...f, mappings: fn(f.mappings) } : f));

  // new rows reuse the table of the last mapping, since templates usually fill one table
  const lastTable = () => form?.mappings[form.mappings.length - 1]?.table || '';
  const addMapping = (column = '') => setMappings(list => {
    if (column && list.some(mp => mp.column === column)) return list;
    const last = list[list.length - 1];
    const header = column ? (isSheet ? labelForCell(column) : headerByColumn[column] || '') : '';
    return [...list, {
      column, header, table: lastTable(), field: '',
      ...(last?.table === LANG_TABLE && last.lang ? { lang: last.lang } : {}),
      ...(ORIGIN_TABLES.has(last?.table ?? '') && last.country ? { country: last.country } : {}),
    }];
  });

  // guess a field whose name or description matches the header text
  const guessField = (table: string, header: string) => {
    const def = tableByName.get(table);
    if (def?.columns.length === 1) return def.columns[0].name; // e.g. Item No. → ItemNo
    if (!def || !header) return '';
    const h = header.toLowerCase().replace(/[\s_\-.:：()（）]/g, '');
    const hit = def.columns.find(c => !c.identity && (
      c.name.toLowerCase() === h ||
      (c.desc && h.length >= 2 && c.desc.toLowerCase().replace(/\s/g, '').includes(h))));
    return hit ? hit.name : '';
  };

  const autoMap = () => setMappings(list => {
    const used = new Set(list.map(mp => mp.column));
    const table = lastTable();
    const added = (preview?.columns || [])
      .filter(col => headerByColumn[col] && !used.has(col))
      .map(col => ({ column: col, header: headerByColumn[col], table, field: guessField(table, headerByColumn[col]) }));
    return [...list, ...added];
  });

  const validate = (): string | null => {
    if (!form) return null;
    const seen = new Set<string>();
    for (const mp of form.mappings) {
      if (!mp.column || !mp.table || !mp.field) return t('incomplete');
      if (isSheet && !CELL_RE.test(mp.column)) return t('badCell', { col: mp.column });
      if (mp.table === LANG_TABLE && !mp.lang) return t('needLanguage', { col: mp.column });
      if (ORIGIN_TABLES.has(mp.table) && !mp.country) return t('needCountry', { col: mp.column, table: mp.table });
      if (seen.has(mp.column)) return t('duplicateColumn', { col: mp.column });
      seen.add(mp.column);
    }
    return null;
  };

  const save = async () => {
    if (!form) return;
    const problem = validate();
    if (problem) { setError(problem); return; }
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const data = await apiJson<{ template: Template; message: string }>(`/api/fa-templates/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...form, startRow: Number(form.startRow) }),
      });
      applyTemplate(data.template);
      setNotice(data.message || t('saved'));
    } catch (err) {
      setError(errText(err));
    } finally {
      setSaving(false);
    }
  };

  const replaceFile = async (file: File | undefined) => {
    if (!file) return;
    setReplacing(true);
    setError('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const data = await apiJson<{ template: Template }>(`/api/fa-templates/${id}/file`, { method: 'POST', body: fd });
      // keep unsaved edits, only take the new file info and sheet
      setTemplate(data.template);
      update({ sheetName: data.template.sheetName || '' });
      const info = await apiJson<{ sheets: SheetInfo[] }>(`/api/fa-templates/${id}`);
      setSheets(info.sheets);
    } catch (err) {
      setError(errText(err));
    } finally {
      setReplacing(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  if (!form || !template) {
    return (
      <div className="flex flex-col gap-3">
        <Link to="/fa-templates" className={btnLink}>{t('back')}</Link>
        {error ? <div className="px-3 py-2 rounded-md bg-red-50 border border-red-200 text-sm text-red-700">{error}</div>
          : <div className="text-sm text-[#94A3B8]">…</div>}
      </div>
    );
  }

  const mappedColumns = new Set(form.mappings.map(mp => mp.column));
  // sheet type: every preview cell covered by a mapping (a merged area counts as a whole)
  const mappedCells = new Set<string>();
  if (isSheet) {
    for (const mp of form.mappings) {
      const mm = mp.column.match(CELL_RE);
      if (!mm) continue;
      const row = Number(mm[2]), col = colIndex(mm[1]);
      const box = mergeAt(row, col) || { top: row, left: col, bottom: row, right: col };
      for (let r = box.top; r <= box.bottom; r++) for (let c = box.left; c <= box.right; c++) mappedCells.add(`${r}:${c}`);
    }
  }
  const clickCell = (row: number, colNo: number) => {
    const box = mergeAt(row, colNo);
    const r = box ? box.top : row, c = box ? box.left : colNo;
    addMapping(`${preview?.columns[c - 1] ?? ''}${r}`);
  };
  // switching layout: the other layout's mappings make no sense, keep them only while empty
  const setType = (templateType: TemplateType) => {
    if (templateType === form.templateType) return;
    if (form.mappings.length && !window.confirm(t('confirmTypeChange'))) return;
    update({ templateType, mappings: [] });
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link to="/fa-templates" className={btnLink}>{t('back')}</Link>
          <h1 className="text-xl font-semibold text-[#1E6F64] mt-1">{form.displayName || template.displayName}</h1>
        </div>
        <div className="flex items-center gap-3">
          {dirty && <span className="text-sm text-amber-600">{t('unsaved')}</span>}
          {!dirty && notice && <span className="text-sm text-[#1E6F64]">{notice}</span>}
          <button className={btnSecondary} onClick={() => downloadTemplate(template).catch(e => setError(errText(e)))}>{t('download')}</button>
          <button className={btnPrimary} disabled={saving || !dirty} onClick={save}>{saving ? t('saving') : t('save')}</button>
        </div>
      </div>

      {error && <div className="px-3 py-2 rounded-md bg-red-50 border border-red-200 text-sm text-red-700">{error}</div>}

      {/* ---------- settings ---------- */}
      <section className="border border-[#E2E8E7] rounded-lg p-4">
        <h2 className="text-sm font-semibold text-[#1E6F64] mb-3">{t('settings')}</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-[#666666]">{t('fileName')}</span>
            <input className={inputCls} value={form.displayName} onChange={e => update({ displayName: e.target.value })} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-[#666666]">{t('customer')}</span>
            <select className={inputCls} value={form.customerNo} onChange={e => update({ customerNo: e.target.value })}>
              <option value="">{t('noCustomer')}</option>
              {form.customerNo && !customers.some(c => c.value === form.customerNo) && (
                <option value={form.customerNo}>{form.customerNo}</option>
              )}
              {customers.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-[#666666]">{t('templateType')}</span>
            <select className={inputCls} value={form.templateType} onChange={e => setType(e.target.value as TemplateType)}>
              <option value="row">{t('typeRow')}</option>
              <option value="sheet">{t('typeSheet')}</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-[#666666]">{isSheet ? t('formSheet') : t('sheet')}</span>
            <select className={inputCls} value={form.sheetName} onChange={e => update({ sheetName: e.target.value })}>
              {sheets.map(s => (
                <option key={s.name} value={s.name}>{s.name}{s.hidden ? ` ${t('hiddenSheet')}` : ''}</option>
              ))}
            </select>
            {isSheet && <span className="text-xs text-[#94A3B8]">{t('formSheetHint')}</span>}
          </label>
          {!isSheet && (
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-[#666666]">{t('startRow')}</span>
              <input type="number" min={1} className={inputCls} value={form.startRow} onChange={e => update({ startRow: e.target.value })} />
              <span className="text-xs text-[#94A3B8]">{t('startRowHint')}</span>
            </label>
          )}
          <div className="flex flex-col gap-1 text-sm md:col-span-2">
            <span className="text-[#666666]">{t('originalFile')}</span>
            <div className="flex items-center gap-3">
              <span className="truncate">{template.originalName}</span>
              <input ref={fileRef} type="file" accept=".xlsx,.xlsm" className="hidden" onChange={e => replaceFile(e.target.files?.[0])} />
              <button className={btnLink} disabled={replacing} onClick={() => fileRef.current?.click()}>
                {replacing ? t('uploading') : t('replaceFile')}
              </button>
            </div>
          </div>
          <label className="flex flex-col gap-1 text-sm md:col-span-2">
            <span className="text-[#666666]">{t('remark')}</span>
            <input className={inputCls} value={form.remark} onChange={e => update({ remark: e.target.value })} />
          </label>
        </div>
      </section>

      {/* ---------- preview ---------- */}
      <section className="border border-[#E2E8E7] rounded-lg p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <div>
            <h2 className="text-sm font-semibold text-[#1E6F64]">{t('preview')}</h2>
            <p className="text-xs text-[#94A3B8]">{isSheet ? t('previewHintSheet') : t('previewHint')}</p>
          </div>
          <label className="flex items-center gap-2 text-sm text-[#666666]">
            {t('previewRows')}
            <select className={`${inputCls} w-20`} value={previewRows} onChange={e => setPreviewRows(Number(e.target.value))}>
              {[10, 20, 40, 60].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
        </div>
        <div className="overflow-auto max-h-[420px] border border-[#E2E8E7] rounded">
          {preview ? (
            <table className="text-xs border-collapse">
              <thead className="sticky top-0 z-10">
                <tr>
                  <th className="bg-[#F3F4F4] border border-[#E2E8E7] px-2 py-1 sticky left-0 z-20" />
                  {preview.columns.map(col => (
                    <th
                      key={col}
                      title={isSheet ? undefined : t('addMapping')}
                      onClick={isSheet ? undefined : () => addMapping(col)}
                      className={`border border-[#E2E8E7] px-2 py-1 font-semibold min-w-[80px] ${isSheet ? 'bg-[#F3F4F4] text-[#333333]' : `cursor-pointer ${mappedColumns.has(col) ? 'bg-[#1E6F64] text-white' : 'bg-[#F3F4F4] text-[#333333] hover:bg-[#E5F3F0]'}`}`}
                    >
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.rows.map(r => {
                  const isHeader = !isSheet && r.row === headerRowIdx;
                  const isStart = !isSheet && r.row === startRow;
                  const isData = !isSheet && r.row >= startRow;
                  return (
                    <tr key={r.row} className={isHeader ? 'bg-[#FFF7E0]' : isData ? 'bg-[#F0F8F6]' : ''}>
                      <th
                        onClick={isSheet ? undefined : () => update({ startRow: String(r.row) })}
                        className={`sticky left-0 border border-[#E2E8E7] px-2 py-1 text-right whitespace-nowrap ${isSheet ? '' : 'cursor-pointer'} ${isStart ? 'bg-[#1E6F64] text-white' : isHeader ? 'bg-[#FDE8B0]' : 'bg-[#F3F4F4] hover:bg-[#E5F3F0]'}`}
                      >
                        {isHeader && <span className="mr-1 text-[10px] font-normal">{t('headerRow')}</span>}
                        {isStart && <span className="mr-1 text-[10px] font-normal">{t('dataStart')}</span>}
                        {r.row}
                      </th>
                      {r.cells.map((v, i) => isSheet ? (
                        <td
                          key={i}
                          title={v || t('addMapping')}
                          onClick={() => clickCell(r.row, i + 1)}
                          className={`border border-[#E2E8E7] px-2 py-1 max-w-[220px] truncate cursor-pointer ${mappedCells.has(`${r.row}:${i + 1}`) ? 'bg-[#1E6F64] text-white' : 'hover:bg-[#E5F3F0]'}`}
                        >{v}</td>
                      ) : (
                        <td key={i} className="border border-[#E2E8E7] px-2 py-1 max-w-[220px] truncate" title={v}>{v}</td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <div className="p-4 text-sm text-[#94A3B8]">…</div>
          )}
        </div>
      </section>

      {/* ---------- mappings ---------- */}
      <section className="border border-[#E2E8E7] rounded-lg p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h2 className="text-sm font-semibold text-[#1E6F64]">{t('mappings')}</h2>
          <div className="flex gap-2">
            <button className={btnSecondary} onClick={() => addMapping()}>{t('addMapping')}</button>
            {!isSheet && <button className={btnSecondary} disabled={!preview} onClick={autoMap}>{t('autoMap')}</button>}
            <button className={btnSecondary} disabled={form.mappings.length === 0} onClick={() => setMappings(() => [])}>{t('clearMappings')}</button>
          </div>
        </div>

        {form.mappings.length === 0 ? (
          <div className="text-sm text-[#94A3B8] py-4 text-center">{t('noMappings')}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-[#666666]">
                <tr>
                  <th className="text-left font-medium px-2 py-1 w-28">{isSheet ? t('mapCell') : t('mapColumn')}</th>
                  <th className="text-left font-medium px-2 py-1">{t('mapHeader')}</th>
                  <th className="text-left font-medium px-2 py-1">{t('mapTable')}</th>
                  <th className="text-left font-medium px-2 py-1">{t('mapField')}</th>
                  <th className="text-left font-medium px-2 py-1 w-44">{t('mapLanguageCountry')}</th>
                  <th className="w-16" />
                </tr>
              </thead>
              <tbody>
                {form.mappings.map((mp, idx) => {
                  const def = tableByName.get(mp.table);
                  const fieldDesc = def?.columns.find(c => c.name === mp.field)?.desc;
                  const dup = mp.column && form.mappings.some((o, j) => j !== idx && o.column === mp.column);
                  const setRow = (patch: Partial<Mapping>) =>
                    setMappings(list => list.map((o, j) => (j === idx ? { ...o, ...patch } : o)));
                  return (
                    <tr key={idx} className="border-t border-[#E2E8E7] align-top">
                      <td className="px-2 py-1.5">
                        {isSheet ? (
                          <input
                            className={`${inputCls} uppercase ${dup || (mp.column && !CELL_RE.test(mp.column)) ? 'border-red-400' : ''}`}
                            placeholder={t('cellPlaceholder')}
                            value={mp.column}
                            onChange={e => {
                              const column = e.target.value.replace(/[$\s]/g, '').toUpperCase();
                              setRow({ column, ...(CELL_RE.test(column) && !mp.header ? { header: labelForCell(column) } : {}) });
                            }}
                          />
                        ) : (
                        <select
                          className={`${inputCls} ${dup ? 'border-red-400' : ''}`}
                          value={mp.column}
                          onChange={e => setRow({ column: e.target.value, header: headerByColumn[e.target.value] || '' })}
                        >
                          <option value="" />
                          {mp.column && !preview?.columns.includes(mp.column) && <option value={mp.column}>{mp.column}</option>}
                          {(preview?.columns || []).map(col => (
                            <option key={col} value={col}>{col}{headerByColumn[col] ? ` · ${headerByColumn[col].slice(0, 20)}` : ''}</option>
                          ))}
                        </select>
                        )}
                      </td>
                      <td className="px-2 py-1.5">
                        <input className={inputCls} value={mp.header} onChange={e => setRow({ header: e.target.value })} />
                      </td>
                      <td className="px-2 py-1.5">
                        <select className={inputCls} value={mp.table} onChange={e => setRow({ table: e.target.value, field: guessField(e.target.value, mp.header), lang: e.target.value === LANG_TABLE ? mp.lang : undefined, country: ORIGIN_TABLES.has(e.target.value) ? mp.country : undefined })}>
                          <option value="">{t('pickTable')}</option>
                          {schema.map(s => <option key={s.table} value={s.table}>{s.label} ({s.table})</option>)}
                        </select>
                      </td>
                      <td className="px-2 py-1.5">
                        <select className={inputCls} value={mp.field} disabled={!def} onChange={e => setRow({ field: e.target.value })}>
                          <option value="">{t('pickField')}</option>
                          {(def?.columns || []).map(c => (
                            <option key={c.name} value={c.name}>{c.kind === 'image' ? '🖼 ' : ''}{c.name}{c.desc ? ` — ${c.desc.slice(0, 30)}` : ''}</option>
                          ))}
                        </select>
                        {fieldDesc && <div className="text-xs text-[#94A3B8] mt-1">{fieldDesc}</div>}
                      </td>
                      <td className="px-2 py-1.5">
                        {mp.table === LANG_TABLE ? (
                          <select
                            className={`${inputCls} ${mp.lang ? '' : 'border-red-400'}`}
                            value={mp.lang || ''}
                            onChange={e => setRow({ lang: e.target.value || undefined })}
                          >
                            <option value="">{t('pickLanguage')}</option>
                            {mp.lang && !languages.some(l => l.value === mp.lang) && <option value={mp.lang}>{mp.lang}</option>}
                            {languages.map(l => <option key={l.value} value={l.value}>{l.label}</option>)}
                          </select>
                        ) : ORIGIN_TABLES.has(mp.table) ? (
                          <select
                            className={`${inputCls} ${mp.country ? '' : 'border-red-400'}`}
                            value={mp.country || ''}
                            onChange={e => setRow({ country: e.target.value || undefined })}
                          >
                            <option value="">{t('pickCountry')}</option>
                            {mp.country && !COUNTRY_CODES.includes(mp.country) && <option value={mp.country}>{mp.country}</option>}
                            {COUNTRY_CODES.map(c => <option key={c} value={c}>{c}</option>)}
                          </select>
                        ) : (
                          <span className="text-[#CFD6D5]">—</span>
                        )}
                      </td>
                      <td className="px-2 py-1.5 text-right">
                        <button className="text-sm text-red-600 hover:underline" onClick={() => setMappings(list => list.filter((_, j) => j !== idx))}>
                          {t('remove')}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
