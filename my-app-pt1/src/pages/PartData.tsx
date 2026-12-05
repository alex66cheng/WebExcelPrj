// 🔩 零件資料維護 (Component data) — list + create/revise form.
// Routes: /parts (list), /parts/new, /parts/:id  — backed by /api/parts (MongoDB).
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { apiFetch } from '../config/apiBase';
import { useT } from '../i18n/useI18n';
import dict from '../i18n/locales/partData';

type TextField =
  | 'partNo' | 'customerCode' | 'nameEn' | 'nameZh' | 'material' | 'composition'
  | 'ratedPower' | 'brand' | 'model' | 'tensileStrength' | 'diameter' | 'origin'
  | 'unit' | 'description' | 'machine' | 'netWeight' | 'hsCode' | 'declaration1'
  | 'declaration2' | 'qa' | 'bodyBrandModel' | 'extraInfo' | 'confirmedBy';

type PartForm = Record<TextField, string> & { images: string[]; imageNone: boolean[] };

interface PartRow {
  _id: string;
  partNo: string;
  customerCode?: string;
  nameEn?: string;
  nameZh?: string;
  brand?: string;
  model?: string;
  unit?: string;
  updatedBy?: string;
  updatedAt?: string;
}

// Two-column grid, laid out in the same order as the original 零件資料維護 screen.
const FIELD_PAIRS: [TextField, TextField][] = [
  ['partNo', 'customerCode'],
  ['nameEn', 'nameZh'],
  ['material', 'composition'],
  ['ratedPower', 'brand'],
  ['model', 'tensileStrength'],
  ['diameter', 'origin'],
  ['unit', 'description'],
  ['machine', 'netWeight'],
  ['hsCode', 'declaration1'],
  ['declaration2', 'qa'],
  ['bodyBrandModel', 'extraInfo'],
];

const KEY_FIELDS: TextField[] = ['partNo', 'customerCode'];

function emptyForm(): PartForm {
  const f = {} as PartForm;
  for (const [a, b] of FIELD_PAIRS) { f[a] = ''; f[b] = ''; }
  f.confirmedBy = '';
  f.images = ['', '', ''];
  f.imageNone = [false, false, false];
  return f;
}

function normalize(part: Partial<PartForm>): PartForm {
  const f = emptyForm();
  for (const k of Object.keys(f) as (keyof PartForm)[]) {
    if (k === 'images' || k === 'imageNone') continue;
    const v = part[k];
    if (typeof v === 'string') f[k] = v;
  }
  f.images = [0, 1, 2].map(i => part.images?.[i] || '');
  f.imageNone = [0, 1, 2].map(i => !!part.imageNone?.[i]);
  return f;
}

// Shrink photos before storing them (they're kept inline in the MongoDB document).
function fileToResizedDataUrl(file: File, maxSide = 1280, quality = 0.85): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('image decode failed'));
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve(reader.result as string);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  });
}

const inputCls =
  'w-full px-2.5 py-1.5 border border-[#CFD6D5] rounded-md bg-white text-sm text-[#333333] focus:outline-none focus:border-[#1E6F64] focus:ring-1 focus:ring-[#1E6F64]';
const keyInputCls =
  'w-full px-2.5 py-1.5 border border-[#CFD6D5] rounded-md bg-[#E5F3F0] text-sm text-[#333333] focus:outline-none focus:border-[#1E6F64] focus:ring-1 focus:ring-[#1E6F64]';
const btnPrimary =
  'px-5 py-2 bg-[#1E6F64] text-white text-sm font-semibold rounded-md hover:bg-[#185A51] disabled:bg-gray-300';
const btnSecondary =
  'px-5 py-2 bg-white border border-[#CFD6D5] text-[#333333] text-sm font-semibold rounded-md hover:bg-[#F0F8F6]';

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------
export function PartList() {
  const t = useT(dict);
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [rows, setRows] = useState<PartRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async (q: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/parts?q=${encodeURIComponent(q)}`);
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || t('loadFailed'));
      setRows(data.parts || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="max-w-6xl">
      <div className="flex items-start justify-between gap-4 mb-6 flex-wrap">
        <div>
          <h1 className="text-xl font-bold text-slate-900 mb-1">{t('listTitle')}</h1>
          <p className="text-sm text-gray-500">{t('listSubtitle')}</p>
        </div>
        <button type="button" className={btnPrimary} onClick={() => navigate('/parts/new')}>
          + {t('add')}
        </button>
      </div>

      <form
        className="flex gap-2 mb-4 max-w-xl"
        onSubmit={e => { e.preventDefault(); load(query); }}
      >
        <input
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder={t('searchPlaceholder')}
          className={inputCls}
        />
        <button type="submit" className={btnSecondary}>{t('search')}</button>
      </form>

      {error && (
        <div className="mb-4 p-3 rounded-md bg-red-50 border border-red-200 text-sm text-red-700">❌ {error}</div>
      )}

      <div className="overflow-auto border border-[#E6E6E6] rounded-md">
        <table className="min-w-full text-sm">
          <thead className="bg-[#F0F8F6] text-[#1E6F64]">
            <tr>
              {(['partNo', 'customerCode', 'nameEn', 'nameZh', 'brand', 'model', 'unit'] as const).map(k => (
                <th key={k} className="px-3 py-2 text-left font-semibold whitespace-nowrap">{t(k)}</th>
              ))}
              <th className="px-3 py-2 text-left font-semibold whitespace-nowrap">{t('updatedBy')}</th>
              <th className="px-3 py-2 text-left font-semibold whitespace-nowrap">{t('updatedAt')}</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={9} className="px-3 py-6 text-center text-gray-500">{t('loading')}</td></tr>
            )}
            {!loading && rows.length === 0 && (
              <tr><td colSpan={9} className="px-3 py-6 text-center text-gray-500">{t('noData')}</td></tr>
            )}
            {!loading && rows.map(r => (
              <tr
                key={r._id}
                onClick={() => navigate(`/parts/${r._id}`)}
                className="border-t border-[#EEEEEE] hover:bg-[#F0F8F6] cursor-pointer"
              >
                <td className="px-3 py-2 font-medium text-[#1E6F64] whitespace-nowrap">
                  <Link to={`/parts/${r._id}`} onClick={e => e.stopPropagation()}>{r.partNo}</Link>
                </td>
                <td className="px-3 py-2 whitespace-nowrap">{r.customerCode}</td>
                <td className="px-3 py-2">{r.nameEn}</td>
                <td className="px-3 py-2">{r.nameZh}</td>
                <td className="px-3 py-2">{r.brand}</td>
                <td className="px-3 py-2">{r.model}</td>
                <td className="px-3 py-2 whitespace-nowrap">{r.unit}</td>
                <td className="px-3 py-2 text-gray-500 whitespace-nowrap">{r.updatedBy}</td>
                <td className="px-3 py-2 text-gray-500 whitespace-nowrap">
                  {r.updatedAt ? new Date(r.updatedAt).toLocaleString() : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Create / revise form
// ---------------------------------------------------------------------------
export function PartEditor() {
  const t = useT(dict);
  const navigate = useNavigate();
  const { id } = useParams();
  const isNew = !id;

  const [form, setForm] = useState<PartForm>(emptyForm);
  const savedRef = useRef<string>(JSON.stringify(emptyForm()));
  const [loading, setLoading] = useState(!isNew);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fileInputs = useRef<(HTMLInputElement | null)[]>([]);

  useEffect(() => {
    if (isNew) {
      const f = emptyForm();
      setForm(f);
      savedRef.current = JSON.stringify(f);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    apiFetch(`/api/parts/${id}`)
      .then(async res => {
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.message || t('loadFailed'));
        if (cancelled) return;
        const f = normalize(data.part);
        setForm(f);
        savedRef.current = JSON.stringify(f);
      })
      .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, isNew]);

  const dirty = JSON.stringify(form) !== savedRef.current;

  const setField = (k: TextField, v: string) => {
    setForm(prev => ({ ...prev, [k]: v }));
    setNotice(null);
  };

  const setImage = (i: number, dataUrl: string) => {
    setForm(prev => {
      const images = [...prev.images];
      images[i] = dataUrl;
      const imageNone = [...prev.imageNone];
      if (dataUrl) imageNone[i] = false;
      return { ...prev, images, imageNone };
    });
    setNotice(null);
  };

  const setNone = (i: number, checked: boolean) => {
    setForm(prev => {
      const imageNone = [...prev.imageNone];
      imageNone[i] = checked;
      const images = [...prev.images];
      if (checked) images[i] = '';
      return { ...prev, images, imageNone };
    });
    setNotice(null);
  };

  const onPickFile = async (i: number, file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError(t('notImage'));
      return;
    }
    try {
      setImage(i, await fileToResizedDataUrl(file));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      const input = fileInputs.current[i];
      if (input) input.value = '';
    }
  };

  const save = async () => {
    if (!form.partNo.trim()) {
      setError(t('partNoRequired'));
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch(isNew ? '/api/parts' : `/api/parts/${id}`, {
        method: isNew ? 'POST' : 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || t('saveFailed'));
      const f = normalize(data.part);
      setForm(f);
      savedRef.current = JSON.stringify(f);
      setNotice(data.message);
      if (isNew) navigate(`/parts/${data.part._id}`, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!id || !window.confirm(t('confirmDelete', { partNo: form.partNo }))) return;
    try {
      const res = await apiFetch(`/api/parts/${id}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message);
      navigate('/parts');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const goBack = () => {
    if (dirty && !window.confirm(t('unsaved'))) return;
    navigate('/parts');
  };

  if (loading) return <div className="p-6 text-gray-500">{t('loading')}</div>;

  const label = (k: TextField) => (
    <label htmlFor={`part-${k}`} className="text-sm font-semibold text-[#333333] md:pt-1.5">{t(k)}</label>
  );
  const input = (k: TextField) => (
    <input
      id={`part-${k}`}
      value={form[k]}
      onChange={e => setField(k, e.target.value)}
      title={form[k]}
      className={KEY_FIELDS.includes(k) ? keyInputCls : inputCls}
    />
  );

  return (
    <div className="max-w-5xl">
      <h1 className="text-xl font-bold text-slate-900 pb-3 mb-6 border-b border-[#E6E6E6]">
        {isNew ? t('newTitle') : t('editTitle')}
      </h1>

      <form
        onSubmit={e => { e.preventDefault(); save(); }}
        className="grid grid-cols-1 md:grid-cols-[minmax(8rem,11rem)_1fr_minmax(8rem,11rem)_1fr] gap-x-6 gap-y-3 items-start"
      >
        {FIELD_PAIRS.map(([a, b]) => (
          <div key={a} className="contents">
            {label(a)}
            {input(a)}
            {label(b)}
            {input(b)}
          </div>
        ))}

        {/* 設備圖片 (1,2,3) */}
        <div className="text-sm font-semibold text-[#333333] md:pt-1.5 md:self-center">{t('images')}</div>
        <div className="md:col-span-3 grid grid-cols-1 sm:grid-cols-3 gap-4">
          {[0, 1, 2].map(i => (
            <div key={i} className="flex flex-col gap-2">
              <div className="aspect-[4/5] border border-[#CFD6D5] rounded-md bg-[#FAFAFA] flex items-center justify-center overflow-hidden">
                {form.images[i] ? (
                  <a href={form.images[i]} target="_blank" rel="noreferrer" className="w-full h-full">
                    <img src={form.images[i]} alt={`${t('images')} ${i + 1}`} className="w-full h-full object-contain" />
                  </a>
                ) : (
                  <span className="text-xs text-gray-400">{form.imageNone[i] ? t('none') : t('noImage')}</span>
                )}
              </div>
              <input
                ref={el => { fileInputs.current[i] = el; }}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={e => onPickFile(i, e.target.files?.[0])}
              />
              <div className="flex items-center gap-3 text-sm flex-wrap">
                <button type="button" className="px-3 py-1 border border-[#CFD6D5] rounded-md bg-white hover:bg-[#F0F8F6]" onClick={() => fileInputs.current[i]?.click()}>
                  {t('chooseFile')}
                </button>
                <button
                  type="button"
                  disabled={!form.images[i]}
                  className="text-[#1E6F64] underline disabled:text-gray-300 disabled:no-underline"
                  onClick={() => setImage(i, '')}
                >
                  {t('remove')}
                </button>
                <label className="flex items-center gap-1 cursor-pointer">
                  <input type="checkbox" checked={form.imageNone[i]} onChange={e => setNone(i, e.target.checked)} />
                  {t('none')}
                </label>
              </div>
            </div>
          ))}
        </div>

        {/* 確認人員 */}
        {label('confirmedBy')}
        <div className="md:col-span-3 max-w-sm">{input('confirmedBy')}</div>

        <div className="hidden md:block" />
        <div className="md:col-span-3 flex items-center gap-3 flex-wrap pt-2">
          <button type="submit" disabled={saving} className={btnPrimary}>
            {saving ? t('saving') : t('save')}
          </button>
          <button type="button" onClick={goBack} className={btnSecondary}>{t('back')}</button>
          {!isNew && (
            <button type="button" onClick={remove} className="ml-auto text-sm text-red-600 hover:underline">
              {t('deleteRecord')}
            </button>
          )}
        </div>
      </form>

      {error && (
        <div className="mt-4 p-3 rounded-md bg-red-50 border border-red-200 text-sm text-red-700 whitespace-pre-wrap">❌ {error}</div>
      )}
      {notice && (
        <div className="mt-4 p-3 rounded-md bg-green-50 border border-green-200 text-sm text-green-700">✅ {notice}</div>
      )}
    </div>
  );
}
