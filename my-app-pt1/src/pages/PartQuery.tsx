// 🔎 FA 備案文件 (FA Filing File) — route /parts/query. 「產生」copies the chosen Excel Template Pool
// file into the FA Filing File Pool (/api/fa-filings/generate), then opens the pool page.
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { apiFetch } from '../config/apiBase';
import { useT } from '../i18n/useI18n';
import dict from '../i18n/locales/partQuery';

const inputCls =
  'w-full px-2.5 py-1.5 border border-[#CFD6D5] rounded-md bg-white text-sm text-[#333333] focus:outline-none focus:border-[#1E6F64] focus:ring-1 focus:ring-[#1E6F64]';
const btnPrimary =
  'px-5 py-2 bg-[#1E6F64] text-white text-sm font-semibold rounded-md hover:bg-[#185A51] disabled:bg-gray-300';

const ORIGIN_COUNTRIES = ['TW', 'JP', 'CN', 'VP', 'TH', 'MY'] as const;
const EXPORT_LANGS = [
  ['zh-TW', '繁體中文'], ['en', 'English'], ['ja', '日本語'],
  ['vi', 'VN - Tiếng Việt'], ['th', 'TH - ไทย'], ['zh-CN', 'CN - 简体中文'], ['ms', 'MY - Bahasa Melayu'],
] as const;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

interface Option { value: string; label: string }
interface TemplateInfo { id: number; displayName: string; customerNo: string | null; customerName: string | null }

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) throw new Error(data.message || `HTTP ${res.status}`);
  return data as T;
}

export default function PartQuery() {
  const t = useT(dict);
  const navigate = useNavigate();
  const [customerNo, setCustomerNo] = useState('');
  const [customers, setCustomers] = useState<Option[]>([]);
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  const [templateId, setTemplateId] = useState('');
  const [exportLang, setExportLang] = useState<string>('zh-TW');
  const [origin, setOrigin] = useState<string>('TW');
  const [partNosText, setPartNosText] = useState('');
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiJson<{ options: Option[] }>('/api/fa-master/t/customs/options')
      .then(d => setCustomers(d.options))
      .catch(err => setError(errText(err)));
    apiJson<{ templates: TemplateInfo[] }>('/api/fa-templates')
      .then(d => setTemplates(d.templates))
      .catch(err => setError(errText(err)));
  }, []);

  // 範本依客戶篩選：選了客戶 → 該客戶的範本 + 未指定客戶的共用範本；未選客戶 → 全部
  const customerTemplates = useMemo(
    () => templates.filter(tp => !customerNo || !tp.customerNo || tp.customerNo === customerNo),
    [templates, customerNo],
  );
  useEffect(() => {
    if (templateId && !customerTemplates.some(tp => String(tp.id) === templateId)) setTemplateId('');
  }, [customerTemplates, templateId]);

  const generate = async () => {
    const partNos = partNosText.split(/[\r\n,;\t]+/).map(s => s.trim()).filter(Boolean);
    if (partNos.length === 0) { setError(t('needInput')); return; }
    if (!templateId) { setError(t('needTemplate')); return; }
    setGenerating(true);
    setError(null);
    try {
      const data = await apiJson<{ file: { id: number }; filled: boolean; notFound: string[] }>('/api/fa-filings/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerNo,
          customer: customers.find(c => c.value === customerNo)?.label || customerNo,
          templateId: Number(templateId),
          lang: exportLang,
          origin,
          partNos,
        }),
      });
      const notes: string[] = [];
      if (!data.filled) notes.push(t('notFilled'));
      if (data.notFound?.length) notes.push(t('notFoundInMaster', { list: data.notFound.join(', ') }));
      if (notes.length) window.alert(notes.join('\n\n'));
      navigate(`/fa-filings?new=${data.file.id}`);
    } catch (err) {
      setError(errText(err));
      setGenerating(false);
    }
  };

  const label = (text: string, htmlFor?: string) => (
    <label htmlFor={htmlFor} className="text-sm font-semibold text-[#333333] md:pt-1.5">{text}</label>
  );

  return (
    <div className="max-w-6xl">
      <h1 className="text-xl font-bold text-slate-900 pb-3 mb-6 border-b border-[#E6E6E6]">{t('title')}</h1>

      <form
        onSubmit={e => { e.preventDefault(); generate(); }}
        className="grid grid-cols-1 md:grid-cols-[8rem_minmax(0,18rem)_auto] gap-x-6 gap-y-3 items-start"
      >
        {label(t('customer'), 'pq-customer')}
        <select id="pq-customer" value={customerNo} onChange={e => setCustomerNo(e.target.value)} className={inputCls}>
          <option value="">{t('selectCustomer')}</option>
          {customers.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
        </select>
        <div className="hidden md:block" />

        <div className="md:self-center">
          {label(t('partNos'), 'pq-part-nos')}
          <div className="text-xs text-gray-500">{t('partNosHint')}</div>
        </div>
        <textarea
          id="pq-part-nos"
          value={partNosText}
          onChange={e => setPartNosText(e.target.value)}
          rows={14}
          className={`${inputCls} font-mono resize-y`}
        />
        <div className="hidden md:block" />

        {label(t('language'), 'pq-lang')}
        <select id="pq-lang" value={exportLang} onChange={e => setExportLang(e.target.value)} className={inputCls}>
          {EXPORT_LANGS.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
        </select>
        <div className="hidden md:block" />

        {label(t('origin'), 'pq-origin')}
        <select id="pq-origin" value={origin} onChange={e => setOrigin(e.target.value)} className={inputCls}>
          {ORIGIN_COUNTRIES.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
        <div className="hidden md:block" />

        {label(t('template'), 'pq-template')}
        <select id="pq-template" value={templateId} onChange={e => setTemplateId(e.target.value)} className={inputCls}>
          <option value="">{customerTemplates.length ? t('selectTemplate') : t('noTemplates')}</option>
          {customerTemplates.map(tp => (
            <option key={tp.id} value={tp.id}>{tp.displayName}{tp.customerNo ? '' : ` (${t('sharedTemplate')})`}</option>
          ))}
        </select>
        <Link to="/fa-templates" className="self-center text-sm text-[#1E6F64] underline">{t('openTemplatePool')}</Link>

        <div className="hidden md:block" />
        <div className="flex gap-3 flex-wrap items-center">
          <button type="submit" disabled={generating} className={btnPrimary}>{generating ? t('generating') : t('generate')}</button>
          <Link to="/fa-filings" className="text-sm text-[#1E6F64] underline">{t('openPool')}</Link>
        </div>
        <div className="hidden md:block" />
      </form>

      {error && (
        <div className="mt-6 p-3 rounded-md bg-red-50 border border-red-200 text-sm text-red-700 whitespace-pre-wrap">❌ {error}</div>
      )}
    </div>
  );
}
