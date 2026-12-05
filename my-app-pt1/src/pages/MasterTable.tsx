// FA 備案系統 > Master Data — one schema-driven page for all 8 master tables.
// Route /master/:table (slug from config/masterTables.ts), backed by
// /api/fa-master/* (WebSideAPI/fa-master/routes.js, shared SQLite file).
// Column names are shown in English as-is; the descriptions come from the spec workbook.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { apiFetch } from '../config/apiBase';
import { useT } from '../i18n/useI18n';
import dict from '../i18n/locales/masterData';

type Kind = 'text' | 'int' | 'decimal' | 'bool' | 'date' | 'datetime' | 'image';
interface Column {
  name: string;
  sqlType: string;
  kind: Kind;
  maxLength: number | null;
  desc: string;
  pk: boolean;
  identity: boolean;
  notNull: boolean;
  default: number | 'now' | null;
  fk?: { table: string; column: string };
}
interface TableDef {
  table: string;
  slug: string;
  label: string;
  description: string;
  pk: string[];
  columns: Column[];
}
type Row = Record<string, string | number | null>;
type FormValues = Record<string, string | boolean>;
interface Option { value: string | number; label: string }
// Picture columns: rows carry only the byte size; the editor tracks what to send.
type PicEdit = { action: 'keep' } | { action: 'clear' } | { action: 'set'; dataUrl: string };
const PIC_MAX_MB = 5;
const PIC_TYPES = ['image/png', 'image/jpeg', 'image/gif']; // what Excel can hold

const AUTO_COLS = new Set(['CreatedAt', 'UpdatedAt', 'CreatedBy', 'UpdatedBy']);
const PAGE_SIZE = 50;

const inputCls =
  'w-full px-2.5 py-1.5 border border-[#CFD6D5] rounded-md bg-white text-sm text-[#333333] focus:outline-none focus:border-[#1E6F64] focus:ring-1 focus:ring-[#1E6F64] disabled:bg-[#F3F4F4] disabled:text-[#666666]';
const btnPrimary =
  'px-5 py-2 bg-[#1E6F64] text-white text-sm font-semibold rounded-md hover:bg-[#185A51] disabled:bg-gray-300';
const btnSecondary =
  'px-5 py-2 bg-white border border-[#CFD6D5] text-[#333333] text-sm font-semibold rounded-md hover:bg-[#F0F8F6] disabled:opacity-50';
const btnDanger =
  'px-5 py-2 bg-white border border-red-300 text-red-700 text-sm font-semibold rounded-md hover:bg-red-50 disabled:opacity-50';

let schemaPromise: Promise<TableDef[]> | null = null;
function loadSchema(): Promise<TableDef[]> {
  if (!schemaPromise) {
    schemaPromise = apiFetch('/api/fa-master/schema')
      .then(r => r.json())
      .then(j => {
        if (!j.success) throw new Error(j.message || 'schema');
        return j.tables as TableDef[];
      })
      .catch(e => { schemaPromise = null; throw e; });
  }
  return schemaPromise;
}

const isLong = (c: Column) => c.sqlType.toUpperCase().includes('MAX') || (c.maxLength ?? 0) >= 1000;

function toForm(c: Column, v: string | number | null | undefined): string | boolean {
  if (c.kind === 'bool') return v === 1 || v === '1';
  if (v == null) return '';
  if (c.kind === 'datetime') return String(v).replace(' ', 'T').slice(0, 16);
  return String(v);
}

function display(c: Column, v: string | number | null | undefined): string {
  if (v == null || v === '') return '';
  if (c.kind === 'bool') return v === 1 || v === '1' ? '✓' : '';
  if (c.kind === 'image') return `🖼 ${Math.max(1, Math.round(Number(v) / 1024))} KB`;
  return String(v);
}

export default function MasterTable() {
  const t = useT(dict);
  const { table: slug } = useParams();
  const [tables, setTables] = useState<TableDef[] | null>(null);
  const [schemaError, setSchemaError] = useState('');

  useEffect(() => {
    loadSchema().then(setTables).catch(e => setSchemaError(String(e.message || e)));
  }, []);

  const def = tables?.find(x => x.slug === slug);

  if (schemaError) return <ErrorBox text={schemaError} />;
  if (!tables) return <div className="p-6 text-gray-500">{t('loading')}</div>;
  if (!def) return <ErrorBox text={t('unknownTable')} />;
  // key= resets all page state when switching between the 8 nodes
  return <TableScreen key={def.slug} def={def} tables={tables} />;
}

function ErrorBox({ text }: { text: string }) {
  return <div className="p-3 rounded-md bg-red-50 border border-red-200 text-sm text-red-700">❌ {text}</div>;
}

function TableScreen({ def, tables }: { def: TableDef; tables: TableDef[] }) {
  const t = useT(dict);
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<{ col: string; dir: 'asc' | 'desc' } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState<{ mode: EditMode; row: Row | null } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    const p = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
    if (query) p.set('q', query);
    if (sort) { p.set('sort', sort.col); p.set('dir', sort.dir); }
    try {
      const j = await apiFetch(`/api/fa-master/t/${def.slug}?${p}`).then(r => r.json());
      if (!j.success) throw new Error(j.message);
      setRows(j.rows);
      setTotal(j.total);
    } catch (e) {
      setError(String((e as Error).message || e));
    } finally {
      setLoading(false);
    }
  }, [def.slug, page, query, sort]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(''), 2500);
    return () => clearTimeout(id);
  }, [notice]);

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const toggleSort = (col: string) => {
    setPage(1);
    setSort(s => (s?.col === col ? (s.dir === 'asc' ? { col, dir: 'desc' } : null) : { col, dir: 'asc' }));
  };

  return (
    <div>
      <div className="flex items-start justify-between gap-4 mb-4 flex-wrap">
        <div className="min-w-0">
          <h1 className="text-xl font-bold text-slate-900 mb-1">
            {def.label} <span className="text-sm font-normal text-[#666666] ml-1">{def.table}</span>
          </h1>
          {def.description && <p className="text-sm text-gray-500 max-w-3xl">{def.description}</p>}
        </div>
        <button type="button" className={btnPrimary} onClick={() => setEditing({ mode: 'new', row: null })}>
          + {t('newRecord')}
        </button>
      </div>

      <form
        className="flex gap-2 mb-4 max-w-xl"
        onSubmit={e => { e.preventDefault(); setPage(1); setQuery(search.trim()); }}
      >
        <input className={inputCls} value={search} placeholder={t('searchPlaceholder')} onChange={e => setSearch(e.target.value)} />
        <button type="submit" className={btnSecondary}>{t('search')}</button>
        {query && (
          <button type="button" className={btnSecondary} onClick={() => { setSearch(''); setQuery(''); setPage(1); }}>
            {t('clear')}
          </button>
        )}
      </form>

      {error && <div className="mb-4"><ErrorBox text={error} /></div>}
      {notice && <div className="mb-4 p-3 rounded-md bg-[#E5F3F0] border border-[#B9DED6] text-sm text-[#1E6F64]">✓ {notice}</div>}

      <div className="overflow-auto border border-[#E6E6E6] rounded-md max-h-[calc(100vh-320px)]">
        <table className="min-w-full text-sm">
          <thead className="bg-[#F0F8F6] text-[#1E6F64] sticky top-0 z-10">
            <tr>
              {def.columns.map(c => (
                <th
                  key={c.name}
                  title={c.desc}
                  onClick={() => { if (c.kind !== 'image') toggleSort(c.name); }}
                  className={`px-3 py-2 text-left font-semibold whitespace-nowrap select-none ${c.kind === 'image' ? '' : 'cursor-pointer hover:bg-[#E5F3F0]'}`}
                >
                  {c.name}
                  {sort?.col === c.name && <span className="ml-1">{sort.dir === 'asc' ? '▲' : '▼'}</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={def.columns.length} className="px-3 py-6 text-gray-500">{t('loading')}</td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={def.columns.length} className="px-3 py-6 text-gray-500">{t('noRows')}</td></tr>
            ) : rows.map((r, i) => (
              <tr
                key={def.pk.map(k => r[k]).join('|') || i}
                onClick={() => setEditing({ mode: 'edit', row: r })}
                className="border-t border-[#EEEEEE] hover:bg-[#F0F8F6] cursor-pointer"
              >
                {def.columns.map(c => (
                  <td
                    key={c.name}
                    className={`px-3 py-2 whitespace-nowrap max-w-xs truncate ${c.pk ? 'font-medium text-[#1E6F64]' : ''} ${AUTO_COLS.has(c.name) ? 'text-gray-500' : ''} ${c.kind === 'bool' ? 'text-center' : ''}`}
                    title={r[c.name] != null && c.kind !== 'image' ? String(r[c.name]) : ''}
                  >
                    {display(c, r[c.name])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex items-center gap-3 mt-3 text-sm text-[#666666]">
        <span>{t('totalRows', { count: total })}</span>
        <div className="flex items-center gap-2 ml-auto">
          <button type="button" className={btnSecondary} disabled={page <= 1} onClick={() => setPage(p => p - 1)}>‹</button>
          <span>{t('pageOf', { page, pages })}</span>
          <button type="button" className={btnSecondary} disabled={page >= pages} onClick={() => setPage(p => p + 1)}>›</button>
        </div>
      </div>

      {editing && (
        <Editor
          key={editing.mode}
          def={def}
          tables={tables}
          mode={editing.mode}
          row={editing.row}
          onClose={() => setEditing(null)}
          onCopy={() => setEditing(e => (e ? { mode: 'copy', row: e.row } : e))}
          onDone={msg => { setEditing(null); setNotice(msg); load(); }}
        />
      )}
    </div>
  );
}

// 'copy' = a new record prefilled from `row` (keys and audit columns cleared; its
// pictures are copied server-side unless replaced or removed here)
type EditMode = 'new' | 'edit' | 'copy';

function Editor({ def, tables, mode, row, onClose, onCopy, onDone }: {
  def: TableDef;
  tables: TableDef[];
  mode: EditMode;
  row: Row | null;
  onClose: () => void;
  onCopy: () => void;
  onDone: (msg: string) => void;
}) {
  const t = useT(dict);
  const isNew = mode !== 'edit';
  const [values, setValues] = useState<FormValues>(() => {
    const v: FormValues = {};
    for (const c of def.columns) {
      const blank = !row || (mode === 'copy' && (c.pk || c.identity || AUTO_COLS.has(c.name)));
      v[c.name] = !blank ? toForm(c, row![c.name]) : c.kind === 'bool' ? c.default === 1 : '';
    }
    return v;
  });
  const [pics, setPics] = useState<Record<string, PicEdit>>(() =>
    Object.fromEntries(def.columns.filter(c => c.kind === 'image').map(c => [c.name, { action: 'keep' } as PicEdit])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const key = row ? Object.fromEntries(def.pk.map(k => [k, row[k]])) : null;

  const payload = () => {
    const out: Record<string, string | boolean | null> = {};
    for (const c of def.columns) {
      if (c.identity || AUTO_COLS.has(c.name)) continue;
      if (!isNew && c.pk) continue;
      if (c.kind === 'image') {
        const p = pics[c.name];
        if (p?.action === 'set') out[c.name] = p.dataUrl;
        else if (p?.action === 'clear') out[c.name] = null;
        continue; // 'keep' → leave the stored picture alone
      }
      const v = values[c.name];
      out[c.name] = typeof v === 'string' && v.trim() === '' ? null : v;
    }
    return out;
  };

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const j = await apiFetch(`/api/fa-master/t/${def.slug}`, {
        method: isNew ? 'POST' : 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(mode === 'new' ? { values: payload() }
          : mode === 'copy' ? { values: payload(), copyFrom: key }
          : { key, values: payload() }),
      }).then(r => r.json());
      if (!j.success) throw new Error(j.message);
      onDone(j.message || t('saved'));
    } catch (e) {
      setError(String((e as Error).message || e));
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!window.confirm(t('confirmDelete'))) return;
    setBusy(true);
    setError('');
    try {
      const j = await apiFetch(`/api/fa-master/t/${def.slug}/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key }),
      }).then(r => r.json());
      if (!j.success) throw new Error(j.message);
      onDone(j.message || t('deleted'));
    } catch (e) {
      setError(String((e as Error).message || e));
      setBusy(false);
    }
  };

  const set = (name: string, v: string | boolean) => setValues(s => ({ ...s, [name]: v }));

  const fields = def.columns.filter(c => !isNew || !(c.identity || AUTO_COLS.has(c.name)));
  const picCols = fields.filter(c => c.kind === 'image');
  const firstPic = picCols[0]?.name;

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center p-4 overflow-y-auto" onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="bg-white rounded-xl shadow-xl w-full max-w-4xl my-6">
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#E6E6E6]">
          <h2 className="text-lg font-bold text-slate-900">
            {mode === 'new' ? t('newRecord') : mode === 'copy' ? t('copyRecord') : t('editRecord')} — {def.label}
            {mode === 'copy' && key && (
              <span className="ml-2 text-sm font-normal text-[#666666]">{t('copiedFrom', { key: Object.values(key).join(' / ') })}</span>
            )}
          </h2>
          <button type="button" onClick={onClose} disabled={busy} aria-label={t('close')} className="text-2xl leading-none text-[#666666] hover:text-[#1E6F64]">×</button>
        </div>

        <form
          className="px-6 py-5 grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4"
          onSubmit={e => { e.preventDefault(); save(); }}
        >
          {mode === 'copy' && (
            <div className="md:col-span-2 p-3 rounded-md bg-[#E5F3F0] border border-[#B9DED6] text-sm text-[#1E6F64]">
              {t('copyHint', { keys: def.pk.filter(k => !def.columns.find(c => c.name === k)?.identity).join(', ') || '—' })}
            </div>
          )}
          {fields.map(c => {
            if (c.kind === 'image') {
              // all picture columns share one full-width row, placed where the first one is
              if (c.name !== firstPic) return null;
              return (
                <div key="__pictures" className="md:col-span-2 grid grid-cols-1 sm:grid-cols-3 gap-4">
                  {picCols.map(pc => (
                    <PictureField
                      key={pc.name}
                      col={pc}
                      edit={pics[pc.name] ?? { action: 'keep' }}
                      stored={row != null && row[pc.name] != null}
                      src={row ? { slug: def.slug, key: key!, version: String(row.UpdatedAt ?? '') } : null}
                      disabled={busy}
                      onChange={p => setPics(s => ({ ...s, [pc.name]: p }))}
                      onError={setError}
                    />
                  ))}
                </div>
              );
            }
            const readOnly = AUTO_COLS.has(c.name) || c.identity || (!isNew && c.pk);
            const required = c.notNull && c.default == null && !c.identity && !AUTO_COLS.has(c.name);
            const id = `fa-${c.name}`;
            const v = values[c.name];
            let control;
            if (c.kind === 'bool') {
              control = (
                <label className="flex items-center gap-2 text-sm py-1.5">
                  <input id={id} type="checkbox" checked={v === true} disabled={readOnly} onChange={e => set(c.name, e.target.checked)} className="w-4 h-4 accent-[#1E6F64]" />
                  {c.name}
                </label>
              );
            } else if (c.fk && !readOnly && tables.some(x => x.table === c.fk!.table)) {
              control = (
                <FkPicker
                  id={id}
                  slug={tables.find(x => x.table === c.fk!.table)!.slug}
                  value={String(v)}
                  required={required}
                  disabled={busy}
                  onChange={nv => set(c.name, nv)}
                />
              );
            } else if (c.kind === 'text' && isLong(c)) {
              control = <textarea id={id} rows={3} className={inputCls} value={String(v)} disabled={readOnly} required={required} maxLength={c.maxLength ?? undefined} onChange={e => set(c.name, e.target.value)} />;
            } else {
              const type = c.kind === 'int' || c.kind === 'decimal' ? 'number'
                : c.kind === 'date' ? 'date'
                : c.kind === 'datetime' && !readOnly ? 'datetime-local'
                : 'text';
              control = (
                <input
                  id={id}
                  type={type}
                  step={c.kind === 'decimal' ? 'any' : c.kind === 'int' ? 1 : undefined}
                  className={inputCls}
                  value={readOnly && c.kind === 'datetime' ? String(v).replace('T', ' ') : String(v)}
                  disabled={readOnly}
                  required={required}
                  maxLength={c.maxLength ?? undefined}
                  onChange={e => set(c.name, e.target.value)}
                />
              );
            }
            return (
              <div key={c.name} className={c.kind === 'text' && isLong(c) ? 'md:col-span-2' : ''}>
                {c.kind !== 'bool' && (
                  <label htmlFor={id} className="block text-sm font-semibold text-[#333333] mb-1">
                    {c.name}{required && <span className="text-red-600 ml-0.5">*</span>}
                    <span className="ml-2 text-xs font-normal text-[#94A3B8]">{c.sqlType}</span>
                  </label>
                )}
                {control}
                {c.desc && <p className="mt-1 text-xs text-[#666666]">{c.desc}</p>}
              </div>
            );
          })}

          {error && <div className="md:col-span-2"><ErrorBox text={error} /></div>}

          <div className="md:col-span-2 flex items-center gap-2 pt-2 border-t border-[#E6E6E6]">
            {mode === 'edit' && (
              <>
                <button type="button" className={btnDanger} disabled={busy} onClick={remove}>{t('delete')}</button>
                <button type="button" className={btnSecondary} disabled={busy} onClick={onCopy} title={t('copyTitle')}>⧉ {t('copy')}</button>
              </>
            )}
            <div className="ml-auto flex gap-2">
              <button type="button" className={btnSecondary} disabled={busy} onClick={onClose}>{t('cancel')}</button>
              <button type="submit" className={btnPrimary} disabled={busy}>{busy ? t('saving') : t('save')}</button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

// Fetches a stored picture with the bearer token (an <img src> can't send it).
function useStoredPicture(src: { slug: string; key: Record<string, unknown>; version: string } | null, col: string, enabled: boolean) {
  const [url, setUrl] = useState<string | null>(null);
  const keyJson = src ? JSON.stringify(src.key) : '';
  useEffect(() => {
    if (!src || !enabled) return;
    let objectUrl: string | null = null;
    let cancelled = false;
    const p = new URLSearchParams({ col, key: keyJson, v: src.version });
    apiFetch(`/api/fa-master/t/${src.slug}/image?${p}`)
      .then(r => (r.ok ? r.blob() : null))
      .then(b => {
        if (!b || cancelled) return;
        objectUrl = URL.createObjectURL(b);
        setUrl(objectUrl);
      })
      .catch(() => { /* shows the empty state */ });
    return () => { cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [src?.slug, src?.version, keyJson, col, enabled]); // eslint-disable-line react-hooks/exhaustive-deps
  return src && enabled ? url : null;
}

function PictureField({ col, edit, stored, src, disabled, onChange, onError }: {
  col: Column;
  edit: PicEdit;
  stored: boolean;
  src: { slug: string; key: Record<string, unknown>; version: string } | null;
  disabled: boolean;
  onChange: (p: PicEdit) => void;
  onError: (msg: string) => void;
}) {
  const t = useT(dict);
  const fileRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const storedUrl = useStoredPicture(src, col.name, stored);

  const shown = edit.action === 'set' ? edit.dataUrl : edit.action === 'clear' ? null : storedUrl;
  const hasStored = stored && edit.action !== 'set';

  const take = (file: File | null | undefined) => {
    if (!file) return;
    if (!PIC_TYPES.includes(file.type)) { onError(t('pictureBadType')); return; }
    if (file.size > PIC_MAX_MB * 1024 * 1024) { onError(t('pictureTooBig', { max: PIC_MAX_MB })); return; }
    const reader = new FileReader();
    reader.onload = () => { onError(''); onChange({ action: 'set', dataUrl: String(reader.result) }); };
    reader.readAsDataURL(file);
  };

  const pick = () => { if (!disabled) fileRef.current?.click(); };

  return (
    <div>
      <div className="block text-sm font-semibold text-[#333333] mb-1">
        {col.name}
        <span className="ml-2 text-xs font-normal text-[#94A3B8]">{col.sqlType}</span>
      </div>
      <div
        role="button"
        tabIndex={0}
        onClick={pick}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } }}
        onPaste={e => take(Array.from(e.clipboardData.files)[0])}
        onDragOver={e => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={e => { e.preventDefault(); setDragOver(false); if (!disabled) take(e.dataTransfer.files[0]); }}
        className={`relative h-40 rounded-md border-2 border-dashed flex items-center justify-center overflow-hidden cursor-pointer focus:outline-none focus:border-[#1E6F64] ${dragOver ? 'border-[#1E6F64] bg-[#E5F3F0]' : 'border-[#CFD6D5] bg-[#FAFBFB] hover:bg-[#F0F8F6]'}`}
      >
        {shown ? (
          <img src={shown} alt={col.name} className="max-h-full max-w-full object-contain" />
        ) : (
          <span className="text-sm text-[#94A3B8] px-3 text-center">
            {edit.action === 'clear' ? t('pictureRemoved') : stored ? t('loading') : t('pictureNone')}
          </span>
        )}
      </div>
      <input
        ref={fileRef}
        type="file"
        accept={PIC_TYPES.join(',')}
        className="hidden"
        onChange={e => { take(e.target.files?.[0]); e.target.value = ''; }}
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1.5 text-xs">
        <button type="button" disabled={disabled} onClick={pick} className="font-semibold text-[#1E6F64] hover:underline disabled:opacity-50">
          {shown || hasStored ? t('pictureReplace') : t('pictureChoose')}
        </button>
        {edit.action === 'keep' && stored && (
          <button type="button" disabled={disabled} onClick={() => onChange({ action: 'clear' })} className="font-semibold text-red-700 hover:underline disabled:opacity-50">
            {t('pictureRemove')}
          </button>
        )}
        {edit.action !== 'keep' && (
          <button type="button" disabled={disabled} onClick={() => onChange({ action: 'keep' })} className="font-semibold text-[#666666] hover:underline disabled:opacity-50">
            {t('pictureUndo')}
          </button>
        )}
        {shown && (
          <a href={shown} target="_blank" rel="noreferrer" className="text-[#666666] hover:underline" onClick={e => e.stopPropagation()}>
            {t('pictureOpen')}
          </a>
        )}
      </div>
      <p className="mt-1 text-xs text-[#666666]">{t('pictureHint', { max: PIC_MAX_MB })}</p>
    </div>
  );
}

// Type-to-search picker for FK columns (e.g. PartNo): asks the server for matches as
// you type instead of loading the whole referenced table into a <select>.
function FkPicker({ id, slug, value, required, disabled, onChange }: {
  id: string;
  slug: string;
  value: string;
  required: boolean;
  disabled: boolean;
  onChange: (v: string) => void;
}) {
  const t = useT(dict);
  const [text, setText] = useState('');
  const [known, setKnown] = useState<{ value: string; label: string }>({ value: '', label: '' });
  const label = value && known.value === value ? known.label : '';
  const [open, setOpen] = useState(false);
  const [opts, setOpts] = useState<Option[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  // label of the stored value (edit / copy)
  useEffect(() => {
    if (!value || known.value === value) return;
    let cancelled = false;
    apiFetch(`/api/fa-master/t/${slug}/options?value=${encodeURIComponent(value)}`)
      .then(r => r.json())
      .then(j => { if (!cancelled) setKnown({ value, label: j.success && j.options[0] ? j.options[0].label : value }); })
      .catch(() => { if (!cancelled) setKnown({ value, label: value }); });
    return () => { cancelled = true; };
  }, [slug, value, known.value]);

  // debounced search while open
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const h = window.setTimeout(() => {
      setLoading(true);
      apiFetch(`/api/fa-master/t/${slug}/options?limit=50&q=${encodeURIComponent(text.trim())}`)
        .then(r => r.json())
        .then(j => {
          if (cancelled || !j.success) return;
          setOpts(j.options);
          setMore(!!j.more);
          setActive(0);
        })
        .catch(() => { /* keep previous list */ })
        .finally(() => { if (!cancelled) setLoading(false); });
    }, 200);
    return () => { cancelled = true; window.clearTimeout(h); };
  }, [open, slug, text]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!boxRef.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  useEffect(() => {
    listRef.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const pick = (o: Option) => {
    onChange(String(o.value));
    setKnown({ value: String(o.value), label: o.label });
    setText('');
    setOpen(false);
  };

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (!open) setOpen(true); else setActive(a => Math.min(a + 1, opts.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter' && open) { e.preventDefault(); if (opts[active]) pick(opts[active]); }
    else if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); setOpen(false); }
  };

  return (
    <div ref={boxRef} className="relative">
      <div className="flex gap-1">
        <input
          id={id}
          type="text"
          autoComplete="off"
          className={inputCls}
          placeholder={value ? label || value : t('fkSearchPlaceholder')}
          value={open ? text : value ? label || value : ''}
          disabled={disabled}
          onFocus={() => { setText(''); setOpen(true); }}
          onChange={e => { setText(e.target.value); setOpen(true); }}
          onKeyDown={onKey}
        />
        {value && !disabled && (
          <button type="button" aria-label={t('fkClear')} title={t('fkClear')} onClick={() => onChange('')}
            className="px-2 text-lg leading-none text-[#666666] hover:text-red-600">×</button>
        )}
      </div>
      {/* keeps native "required" validation working on the hidden value */}
      <input tabIndex={-1} aria-hidden="true" className="absolute opacity-0 pointer-events-none h-0 w-0 bottom-0 left-4"
        value={value} required={required} onChange={() => { /* controlled by picker */ }} />
      {open && (
        <ul ref={listRef} role="listbox" className="absolute z-20 mt-1 w-full max-h-64 overflow-y-auto bg-white border border-[#CFD6D5] rounded-md shadow-lg text-sm">
          {opts.map((o, i) => (
            <li
              key={String(o.value)}
              role="option"
              aria-selected={String(o.value) === value}
              onMouseDown={e => { e.preventDefault(); pick(o); }}
              onMouseEnter={() => setActive(i)}
              className={`px-3 py-1.5 cursor-pointer ${i === active ? 'bg-[#E5F3F0]' : ''} ${String(o.value) === value ? 'font-semibold text-[#1E6F64]' : 'text-[#333333]'}`}
            >
              {o.label}
            </li>
          ))}
          {!loading && opts.length === 0 && <li className="px-3 py-2 text-[#94A3B8]">{t('fkNoMatch')}</li>}
          {more && <li className="px-3 py-1.5 text-xs text-[#94A3B8] border-t border-[#E6E6E6]">{t('fkMore')}</li>}
          {loading && opts.length === 0 && <li className="px-3 py-2 text-[#94A3B8]">…</li>}
        </ul>
      )}
    </div>
  );
}
