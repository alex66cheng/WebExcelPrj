// 🗃️ FA 備案系統 > FA 備案文件池 — route /fa-filings, backed by /api/fa-filings
// (WebSideAPI/fa-master/filings.js). Every workbook exported from /parts/query is stored here.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { apiFetch } from '../config/apiBase';
import { useT } from '../i18n/useI18n';
import dict from '../i18n/locales/faFilings';

interface Filing {
  id: number;
  fileName: string;
  fileSize: number | null;
  lang: string | null;
  origin: string | null;
  customer: string | null;
  templateName: string | null;
  partCount: number | null;
  partNos: string[];
  remark: string | null;
  createdAt: string | null;
  createdBy: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
}

const inputCls =
  'w-full px-2.5 py-1.5 border border-[#CFD6D5] rounded-md bg-white text-sm text-[#333333] focus:outline-none focus:border-[#1E6F64] focus:ring-1 focus:ring-[#1E6F64]';
const btnLink = 'text-sm text-[#1E6F64] hover:underline disabled:opacity-50';

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function apiJson<T = Record<string, unknown>>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) throw new Error(data.message || `HTTP ${res.status}`);
  return data as T;
}

function formatSize(n: number | null) {
  if (!n) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

async function downloadFiling(f: Filing) {
  const res = await apiFetch(`/api/fa-filings/${f.id}/download`);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.message || `HTTP ${res.status}`);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = /\.xls[xm]$/i.test(f.fileName) ? f.fileName : `${f.fileName}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function FaFilings() {
  const t = useT(dict);
  const [params] = useSearchParams();
  const newId = Number(params.get('new')) || null;
  const [files, setFiles] = useState<Filing[] | null>(null);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [editId, setEditId] = useState<number | null>(null);
  const [editName, setEditName] = useState('');
  const [editRemark, setEditRemark] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await apiJson<{ files: Filing[] }>('/api/fa-filings');
      setFiles(data.files);
    } catch (err) {
      setError(`${t('loadFailed')}: ${errText(err)}`);
      setFiles([]);
    }
  }, [t]);
  useEffect(() => { load(); }, [load]);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (files || []).filter(f =>
      (!term || [f.fileName, f.customer, f.templateName, f.remark, f.createdBy, ...f.partNos].some(v => (v || '').toLowerCase().includes(term))));
  }, [files, search]);

  const startEdit = (f: Filing) => {
    setEditId(f.id);
    setEditName(f.fileName);
    setEditRemark(f.remark || '');
  };

  const saveEdit = async () => {
    if (editId === null) return;
    setSaving(true);
    setError('');
    try {
      const data = await apiJson<{ file: Filing }>(`/api/fa-filings/${editId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: editName, remark: editRemark }),
      });
      setFiles(list => (list || []).map(x => (x.id === editId ? data.file : x)));
      setEditId(null);
    } catch (err) {
      setError(errText(err));
    } finally {
      setSaving(false);
    }
  };

  const onDelete = async (f: Filing) => {
    if (!window.confirm(t('confirmDelete', { name: f.fileName }))) return;
    try {
      await apiJson(`/api/fa-filings/${f.id}/delete`, { method: 'POST' });
      setFiles(list => (list || []).filter(x => x.id !== f.id));
    } catch (err) {
      setError(errText(err));
    }
  };

  const cols = ['colName', 'colCustomer', 'colTemplate', 'colOrigin', 'colLang', 'colParts', 'colSize', 'colCreated', 'colRemark'] as const;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-[#1E6F64]">{t('title')}</h1>
          <p className="text-sm text-[#666666] mt-1">{t('subtitle')}</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <input className={`${inputCls} w-72`} placeholder={t('search')} value={search} onChange={e => setSearch(e.target.value)} />
        </div>
      </div>

      {error && <div className="px-3 py-2 rounded-md bg-red-50 border border-red-200 text-sm text-red-700">{error}</div>}

      {files !== null && <p className="text-sm text-[#666666]">{t('total', { count: filtered.length })}</p>}

      <div className="overflow-x-auto border border-[#E2E8E7] rounded-lg">
        <table className="w-full text-sm">
          <thead className="bg-[#F0F8F6] text-[#1E6F64]">
            <tr>
              {cols.map(k => <th key={k} className="text-left font-semibold px-3 py-2 whitespace-nowrap">{t(k)}</th>)}
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {files === null && (
              <tr><td colSpan={cols.length + 1} className="px-3 py-6 text-center text-[#94A3B8]">…</td></tr>
            )}
            {files !== null && filtered.length === 0 && (
              <tr><td colSpan={cols.length + 1} className="px-3 py-6 text-center text-[#94A3B8]">{t('empty')}</td></tr>
            )}
            {filtered.map(f => {
              const editing = editId === f.id;
              return (
                <tr key={f.id} className={`border-t border-[#E2E8E7] align-top ${f.id === newId ? 'bg-[#E5F3F0]' : 'hover:bg-[#FAFCFC]'}`}>
                  <td className="px-3 py-2 min-w-[14rem]">
                    {editing
                      ? (
                        <input
                          autoFocus
                          className={inputCls}
                          value={editName}
                          onChange={e => setEditName(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter') saveEdit();
                            if (e.key === 'Escape') setEditId(null);
                          }}
                        />
                      )
                      : (
                        <div className="flex items-start gap-1.5">
                          <Link to={`/like-excel?faFiling=${f.id}`} className="font-medium text-[#1E6F64] hover:underline text-left">
                            {f.fileName}
                          </Link>
                          <button
                            type="button"
                            title={t('rename')}
                            aria-label={t('rename')}
                            onClick={() => startEdit(f)}
                            className="shrink-0 text-xs text-[#94A3B8] hover:text-[#1E6F64]"
                          >
                            ✏️
                          </button>
                        </div>
                      )}
                    {f.partNos.length > 0 && (
                      <div className="text-xs text-[#94A3B8] truncate max-w-xs" title={f.partNos.join(', ')}>{f.partNos.join(', ')}</div>
                    )}
                  </td>
                  <td className="px-3 py-2">{f.customer || '—'}</td>
                  <td className="px-3 py-2">{f.templateName || '—'}</td>
                  <td className="px-3 py-2">{f.origin || '—'}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{f.lang || '—'}</td>
                  <td className="px-3 py-2">{f.partCount ?? 0}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{formatSize(f.fileSize)}</td>
                  <td className="px-3 py-2 whitespace-nowrap text-[#666666]">
                    {f.createdAt}
                    {f.createdBy && <div className="text-xs text-[#94A3B8]">{f.createdBy}</div>}
                  </td>
                  <td className="px-3 py-2 min-w-[10rem]">
                    {editing
                      ? (
                        <input
                          className={inputCls}
                          value={editRemark}
                          onChange={e => setEditRemark(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter') saveEdit();
                            if (e.key === 'Escape') setEditId(null);
                          }}
                        />
                      )
                      : <span className="text-[#666666] whitespace-pre-wrap">{f.remark || ''}</span>}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    <div className="flex gap-3">
                      {editing ? (
                        <>
                          <button className={btnLink} disabled={saving} onClick={saveEdit}>{t('save')}</button>
                          <button className="text-sm text-[#666666] hover:underline" onClick={() => setEditId(null)}>{t('cancel')}</button>
                        </>
                      ) : (
                        <>
                          <button className={btnLink} onClick={() => downloadFiling(f).catch(e => setError(errText(e)))}>{t('download')}</button>
                          <button className={btnLink} onClick={() => startEdit(f)}>{t('edit')}</button>
                          <button className="text-sm text-red-600 hover:underline" onClick={() => onDelete(f)}>{t('delete')}</button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
