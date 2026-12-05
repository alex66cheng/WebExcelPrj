// 🤖 ML Analysis — route /ml-analysis (?poolFile=&owner=), backed by /api/ml/* (WebSideAPI/ml/routes.js).
// Picks a sheet from the Excel pool, trains CatBoost / XGBoost / LightGBM on it, and shows
// metrics, feature importance, test-set fit and predictions for blank-target rows.
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
  ScatterChart, Scatter, ReferenceLine,
} from 'recharts';
import { apiFetch } from '../config/apiBase';
import { useT } from '../i18n/useI18n';
import dict from '../i18n/locales/mlAnalysis';

type ModelKey = 'catboost' | 'xgboost' | 'lightgbm';
const ALL_MODELS: ModelKey[] = ['catboost', 'xgboost', 'lightgbm'];
type Cell = string | number | boolean | null;

interface PoolFile {
  fileName: string;
  displayName: string;
  editable: boolean;
  ownerEmail?: string;
}

interface ColumnInfo {
  name: string;
  blanks: number;
  filled: number;
  unique: number;
  numeric: boolean;
}

interface SheetInfo {
  sheets: string[];
  sheet: string;
  headerRow: number;
  rowCount: number;
  columns: ColumnInfo[];
  preview: Cell[][];
}

interface ModelResult {
  error?: string;
  metrics: Record<string, number | null | number[][]>;
  importance: { feature: string; importance: number }[];
  trainSeconds: number;
}

interface Prediction {
  row: number;
  actual?: Cell;
  inputs?: Record<string, Cell>;
  catboost?: Cell;
  xgboost?: Cell;
  lightgbm?: Cell;
  catboostConfidence?: number;
  xgboostConfidence?: number;
  lightgbmConfidence?: number;
}

interface AnalysisResult {
  success: boolean;
  message?: string;
  task: 'regression' | 'classification';
  target: string;
  features: string[];
  classes: string[] | null;
  nTrain: number;
  nTest: number;
  nUnlabeled: number;
  models: Partial<Record<ModelKey, ModelResult>>;
  testPredictions: Prediction[];
  forecasts: Prediction[];
  warnings: string[];
  fileName: string;
  sheet: string;
}

const MODEL_LABEL: Record<ModelKey, string> = { catboost: 'CatBoost', xgboost: 'XGBoost', lightgbm: 'LightGBM' };
const MODEL_COLOR: Record<ModelKey, string> = { catboost: '#1E6F64', xgboost: '#D98E2B', lightgbm: '#5B6BC0' };
const REG_METRICS = [
  { key: 'r2', label: 'R²', higher: true },
  { key: 'rmse', label: 'RMSE', higher: false },
  { key: 'mae', label: 'MAE', higher: false },
  { key: 'mape', label: 'MAPE %', higher: false },
];
const CLS_METRICS = [
  { key: 'accuracy', label: 'Accuracy', higher: true },
  { key: 'f1', label: 'F1', higher: true },
  { key: 'auc', label: 'AUC', higher: true },
];
const TABLE_LIMIT = 200;

const inputCls =
  'w-full px-2.5 py-1.5 border border-[#CFD6D5] rounded-md bg-white text-sm text-[#333333] focus:outline-none focus:border-[#1E6F64] focus:ring-1 focus:ring-[#1E6F64]';
const btnPrimary =
  'px-5 py-2 bg-[#1E6F64] text-white text-sm font-semibold rounded-md hover:bg-[#185A51] disabled:bg-gray-300';
const btnSecondary =
  'px-4 py-2 bg-white border border-[#CFD6D5] text-[#333333] text-sm font-semibold rounded-md hover:bg-[#F0F8F6] disabled:text-gray-400';
const card = 'bg-white border border-[#E2E8E7] rounded-xl p-4';

const fileKey = (f: { fileName: string; ownerEmail?: string }) => `${f.ownerEmail || ''}|${f.fileName}`;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function fmt(v: Cell | undefined, digits = 3): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return v.toLocaleString();
    return Math.abs(v) >= 1000 ? v.toLocaleString(undefined, { maximumFractionDigits: 1 }) : v.toFixed(digits);
  }
  return String(v);
}

// ID-like: text column where (almost) every value is different — useless as a feature.
const looksLikeId = (c: ColumnInfo) => !c.numeric && c.filled >= 10 && c.unique >= c.filled * 0.95;

async function getJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init);
  const data = await res.json().catch(() => ({ success: false, message: `HTTP ${res.status}` }));
  if (!res.ok || data.success === false) throw new Error(data.message || `HTTP ${res.status}`);
  return data as T;
}

export default function MlAnalysis() {
  const t = useT(dict);
  const [searchParams] = useSearchParams();

  const [engine, setEngine] = useState<{ available: boolean; catboost?: string; xgboost?: string; lightgbm?: string } | null>(null);
  const [files, setFiles] = useState<PoolFile[]>([]);
  const [selected, setSelected] = useState('');
  const [sheet, setSheet] = useState('');
  const [headerRow, setHeaderRow] = useState(1);
  const [info, setInfo] = useState<SheetInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(false);

  const [target, setTarget] = useState('');
  const [features, setFeatures] = useState<string[]>([]);
  const [task, setTask] = useState<'auto' | 'regression' | 'classification'>('auto');
  const [models, setModels] = useState<ModelKey[]>(ALL_MODELS);
  const [testSize, setTestSize] = useState(0.2);

  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'error' | 'success'; text: string } | null>(null);

  const selectedFile = files.find(f => fileKey(f) === selected);

  // Engine status + file list (own + shared with me); preselect ?poolFile=&owner=
  useEffect(() => {
    getJson<{ available: boolean; catboost?: string; xgboost?: string; lightgbm?: string }>('/api/ml/status')
      .then(setEngine)
      .catch(() => setEngine({ available: false }));
    Promise.all([
      getJson<{ files: PoolFile[] }>('/api/excel-pool/list').catch(() => ({ files: [] as PoolFile[] })),
      getJson<{ files: PoolFile[] }>('/api/excel-pool/shared-with-me').catch(() => ({ files: [] as PoolFile[] })),
    ]).then(([own, shared]) => {
      const all = [...own.files, ...shared.files].filter(f => f.editable);
      setFiles(all);
      const wanted = searchParams.get('poolFile');
      if (wanted) {
        const key = fileKey({ fileName: wanted, ownerEmail: searchParams.get('owner') || undefined });
        if (all.some(f => fileKey(f) === key)) setSelected(key);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load sheet info whenever file / sheet / header row changes
  useEffect(() => {
    if (!selectedFile) { setInfo(null); return; }
    let cancelled = false;
    setLoadingInfo(true);
    setMessage(null);
    const qs = new URLSearchParams({ fileName: selectedFile.fileName, headerRow: String(headerRow) });
    if (sheet) qs.set('sheet', sheet);
    if (selectedFile.ownerEmail) qs.set('owner', selectedFile.ownerEmail);
    getJson<SheetInfo>(`/api/ml/sheet-info?${qs}`)
      .then(data => {
        if (cancelled) return;
        setInfo(data);
        if (!sheet) setSheet(data.sheet);
        // Default target: last column; features: everything else that isn't an ID column
        const cols = data.columns;
        const defaultTarget = cols.length ? cols[cols.length - 1].name : '';
        setTarget(prev => (cols.some(c => c.name === prev) ? prev : defaultTarget));
        setFeatures(cols.filter(c => c.name !== defaultTarget && !looksLikeId(c) && c.filled > 0).map(c => c.name));
        setResult(null);
      })
      .catch(err => { if (!cancelled) { setInfo(null); setMessage({ type: 'error', text: t('errLoad', { error: errText(err) }) }); } })
      .finally(() => { if (!cancelled) setLoadingInfo(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, sheet, headerRow]);

  const chooseFile = (key: string) => {
    setSelected(key);
    setSheet('');
    setHeaderRow(1);
    setResult(null);
  };

  const chooseTarget = (name: string) => {
    setTarget(name);
    setFeatures(prev => prev.filter(f => f !== name));
  };

  const toggleFeature = (name: string) =>
    setFeatures(prev => (prev.includes(name) ? prev.filter(f => f !== name) : [...prev, name]));

  const toggleModel = (m: ModelKey) =>
    setModels(prev => (prev.includes(m) ? prev.filter(x => x !== m) : [...prev, m]));

  const run = async () => {
    if (!selectedFile || !target || features.length === 0 || models.length === 0) return;
    setRunning(true);
    setMessage(null);
    setResult(null);
    try {
      const data = await getJson<AnalysisResult>('/api/ml/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: selectedFile.fileName,
          owner: selectedFile.ownerEmail,
          sheet, headerRow, target, features, task, models, testSize,
        }),
      });
      setResult(data);
    } catch (err) {
      setMessage({ type: 'error', text: errText(err) });
    } finally {
      setRunning(false);
    }
  };

  const save = async () => {
    if (!result || !selectedFile) return;
    setSaving(true);
    try {
      const data = await getJson<{ message: string }>('/api/ml/save-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: selectedFile.fileName, owner: selectedFile.ownerEmail, result }),
      });
      setMessage({ type: 'success', text: data.message });
    } catch (err) {
      setMessage({ type: 'error', text: errText(err) });
    } finally {
      setSaving(false);
    }
  };

  const okModels = useMemo(
    () => (result ? (Object.keys(result.models) as ModelKey[]).filter(m => result.models[m] && !result.models[m]!.error) : []),
    [result]
  );

  return (
    <div className="flex flex-col gap-5 text-[#333333]">
      <div>
        <h1 className="text-xl font-bold text-[#1E6F64]">{t('title')}</h1>
        <p className="text-sm text-gray-500 mt-1">{t('subtitle')}</p>
        {engine && !engine.available && (
          <p className="mt-2 text-sm text-red-600">{t('engineMissing')}</p>
        )}
        {engine?.available && (
          <p className="mt-1 text-xs text-gray-400">CatBoost {engine.catboost} · XGBoost {engine.xgboost} · LightGBM {engine.lightgbm}</p>
        )}
      </div>

      {/* ---- Data source ---- */}
      <div className={`${card} grid gap-4 md:grid-cols-[2fr_1fr_120px]`}>
        <label className="text-sm font-medium flex flex-col gap-1">
          {t('file')}
          <select className={inputCls} value={selected} onChange={e => chooseFile(e.target.value)}>
            <option value="">{t('chooseFile')}</option>
            {files.map(f => (
              <option key={fileKey(f)} value={fileKey(f)}>
                {f.displayName}{f.ownerEmail ? ` ${t('sharedSuffix', { owner: f.ownerEmail })}` : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm font-medium flex flex-col gap-1">
          {t('sheet')}
          <select className={inputCls} value={sheet} disabled={!info} onChange={e => { setSheet(e.target.value); setHeaderRow(1); }}>
            {(info?.sheets || []).map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <label className="text-sm font-medium flex flex-col gap-1">
          {t('headerRow')}
          <input type="number" min={1} max={50} className={inputCls} value={headerRow} disabled={!info}
            onChange={e => setHeaderRow(Math.max(1, Number(e.target.value) || 1))} />
        </label>
      </div>

      {loadingInfo && <p className="text-sm text-gray-500">{t('loading')}</p>}

      {message && (
        <div className={`px-4 py-2 rounded-md text-sm ${message.type === 'error' ? 'bg-red-50 text-red-700 border border-red-200' : 'bg-[#E5F3F0] text-[#1E6F64] border border-[#BFE3DB]'}`}>
          {message.text}
          {message.type === 'success' && <Link to="/like-excel-list" className="ml-3 underline font-semibold">{t('openList')}</Link>}
        </div>
      )}

      {info && !loadingInfo && (
        <>
          {/* ---- Preview ---- */}
          <details className={card}>
            <summary className="cursor-pointer text-sm font-semibold">
              {t('preview')} <span className="font-normal text-gray-500">· {t('rows', { count: info.rowCount })}</span>
            </summary>
            <div className="overflow-x-auto mt-3">
              <table className="text-xs border-collapse">
                <thead>
                  <tr>{info.columns.map(c => <th key={c.name} className="px-2 py-1 bg-[#F0F8F6] border border-[#E2E8E7] whitespace-nowrap">{c.name}</th>)}</tr>
                </thead>
                <tbody>
                  {info.preview.map((r, i) => (
                    <tr key={i}>{r.map((v, j) => <td key={j} className="px-2 py-1 border border-[#E2E8E7] whitespace-nowrap">{fmt(v)}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>

          {/* ---- Setup ---- */}
          <div className={`${card} flex flex-col gap-4`}>
            <div className="grid gap-4 md:grid-cols-[2fr_1fr_1fr]">
              <label className="text-sm font-medium flex flex-col gap-1">
                {t('target')}
                <select className={inputCls} value={target} onChange={e => chooseTarget(e.target.value)}>
                  <option value="">{t('chooseTarget')}</option>
                  {info.columns.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}
                </select>
              </label>
              <label className="text-sm font-medium flex flex-col gap-1">
                {t('task')}
                <select className={inputCls} value={task} onChange={e => setTask(e.target.value as typeof task)}>
                  <option value="auto">{t('taskAuto')}</option>
                  <option value="regression">{t('taskRegression')}</option>
                  <option value="classification">{t('taskClassification')}</option>
                </select>
              </label>
              <label className="text-sm font-medium flex flex-col gap-1">
                {t('testSize')}
                <select className={inputCls} value={testSize} onChange={e => setTestSize(Number(e.target.value))}>
                  {[0.1, 0.2, 0.25, 0.3, 0.4].map(v => <option key={v} value={v}>{Math.round(v * 100)}%</option>)}
                </select>
              </label>
            </div>

            <div>
              <div className="flex items-center gap-3 text-sm font-medium mb-2">
                {t('features')}
                <button className="text-xs text-[#1E6F64] underline" onClick={() => setFeatures(info.columns.filter(c => c.name !== target).map(c => c.name))}>{t('selectAll')}</button>
                <button className="text-xs text-[#1E6F64] underline" onClick={() => setFeatures([])}>{t('selectNone')}</button>
              </div>
              <div className="flex flex-wrap gap-2">
                {info.columns.filter(c => c.name !== target).map(c => {
                  const on = features.includes(c.name);
                  return (
                    <button key={c.name} onClick={() => toggleFeature(c.name)}
                      className={`text-left px-3 py-1.5 rounded-lg border text-xs transition-colors ${on ? 'border-[#1E6F64] bg-[#E5F3F0]' : 'border-[#CFD6D5] bg-white text-gray-500 hover:bg-[#F0F8F6]'}`}>
                      <span className="font-semibold">{on ? '☑' : '☐'} {c.name}</span>
                      <span className="block text-[10px] text-gray-500">
                        {c.numeric ? t('numeric') : t('text')}
                        {c.blanks > 0 && ` · ${t('blanks', { count: c.blanks })}`}
                        {looksLikeId(c) && ` · ${t('idHint')}`}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4">
              <span className="text-sm font-medium">{t('models')}</span>
              {ALL_MODELS.map(m => (
                <label key={m} className="flex items-center gap-1.5 text-sm cursor-pointer">
                  <input type="checkbox" checked={models.includes(m)} onChange={() => toggleModel(m)} className="accent-[#1E6F64]" />
                  <span className="inline-block w-2.5 h-2.5 rounded-full" style={{ background: MODEL_COLOR[m] }} />
                  {MODEL_LABEL[m]}
                </label>
              ))}
              <button className={`${btnPrimary} ml-auto`} onClick={run}
                disabled={running || !target || features.length === 0 || models.length === 0 || engine?.available === false}>
                {running ? t('running') : t('run')}
              </button>
            </div>
          </div>
        </>
      )}

      {result && <ResultView result={result} okModels={okModels} t={t} onSave={save} saving={saving} />}
    </div>
  );
}

// ---------------------------------------------------------------------------

type TFn = ReturnType<typeof useT<typeof dict.en>>;

function ResultView({ result, okModels, t, onSave, saving }: {
  result: AnalysisResult; okModels: ModelKey[]; t: TFn; onSave: () => void; saving: boolean;
}) {
  const isReg = result.task === 'regression';
  const metricDefs = isReg ? REG_METRICS : CLS_METRICS;

  const importanceData = useMemo(() => {
    const rows = result.features.map(f => {
      const row: Record<string, string | number> = { feature: f };
      okModels.forEach(m => {
        row[m] = result.models[m]!.importance.find(x => x.feature === f)?.importance ?? 0;
      });
      return row;
    });
    const score = (r: Record<string, string | number>) => okModels.reduce((s, m) => s + Number(r[m] || 0), 0);
    return rows.sort((a, b) => score(b) - score(a));
  }, [result, okModels]);

  const scatterRange = useMemo(() => {
    if (!isReg) return null;
    const vals: number[] = [];
    result.testPredictions.forEach(p => {
      if (typeof p.actual === 'number') vals.push(p.actual);
      okModels.forEach(m => { const v = p[m]; if (typeof v === 'number') vals.push(v); });
    });
    if (!vals.length) return null;
    return [Math.min(...vals), Math.max(...vals)];
  }, [result, okModels, isReg]);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-sm text-gray-600">
          {t('summary', {
            task: isReg ? t('regression') : t('classification'),
            train: result.nTrain, test: result.nTest, blank: result.nUnlabeled,
          })}
        </p>
        <button className={`${btnSecondary} ml-auto`} onClick={onSave} disabled={saving}>
          {saving ? t('saving') : t('saveToPool')}
        </button>
      </div>

      {result.warnings.length > 0 && (
        <div className="px-4 py-2 rounded-md text-sm bg-amber-50 text-amber-800 border border-amber-200">
          <b>{t('warnings')}:</b> {result.warnings.join(' · ')}
        </div>
      )}
      {(Object.keys(result.models) as ModelKey[]).filter(m => result.models[m]?.error).map(m => (
        <div key={m} className="px-4 py-2 rounded-md text-sm bg-red-50 text-red-700 border border-red-200">
          {MODEL_LABEL[m]}: {result.models[m]!.error}
        </div>
      ))}

      {/* ---- Metrics ---- */}
      <div className={card}>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-gray-500">
              <th className="py-1.5">{t('metric')}</th>
              {okModels.map(m => (
                <th key={m} className="py-1.5 text-right" style={{ color: MODEL_COLOR[m] }}>{MODEL_LABEL[m]}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {metricDefs.map(def => {
              const vals = okModels.map(m => result.models[m]!.metrics[def.key] as number | null);
              const nums = vals.filter((v): v is number => typeof v === 'number');
              const bestVal = nums.length > 1 ? (def.higher ? Math.max(...nums) : Math.min(...nums)) : null;
              return (
                <tr key={def.key} className="border-t border-[#EEF2F1]">
                  <td className="py-1.5 font-medium">{def.label}</td>
                  {vals.map((v, i) => (
                    <td key={okModels[i]} className={`py-1.5 text-right tabular-nums ${v === bestVal ? 'font-bold text-[#1E6F64]' : ''}`}>
                      {fmt(v)}{v === bestVal && <span className="ml-1 text-[10px] font-normal">★ {t('best')}</span>}
                    </td>
                  ))}
                </tr>
              );
            })}
            <tr className="border-t border-[#EEF2F1] text-gray-500">
              <td className="py-1.5">{t('trainTime')}</td>
              {okModels.map(m => <td key={m} className="py-1.5 text-right tabular-nums">{result.models[m]!.trainSeconds}s</td>)}
            </tr>
          </tbody>
        </table>
        <p className="text-xs text-gray-500 mt-2">{isReg ? t('metricHelpReg') : t('metricHelpCls')}</p>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        {/* ---- Feature importance ---- */}
        <div className={card}>
          <h3 className="text-sm font-semibold mb-2">{t('importance')}</h3>
          <ResponsiveContainer width="100%" height={Math.max(220, importanceData.length * (okModels.length * 14 + 12) + 50)}>
            <BarChart data={importanceData} layout="vertical" margin={{ left: 10, right: 20 }}>
              <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#E2E8E7" />
              <XAxis type="number" tick={{ fontSize: 11 }} />
              <YAxis type="category" dataKey="feature" width={120} tick={{ fontSize: 11 }} />
              <Tooltip formatter={(v) => `${Number(v).toFixed(1)}%`} />
              <Legend />
              {okModels.map(m => <Bar key={m} dataKey={m} name={MODEL_LABEL[m]} fill={MODEL_COLOR[m]} radius={[0, 3, 3, 0]} />)}
            </BarChart>
          </ResponsiveContainer>
        </div>

        {/* ---- Actual vs predicted / confusion ---- */}
        {isReg ? (
          <div className={card}>
            <h3 className="text-sm font-semibold mb-2">{t('actualVsPred')}</h3>
            <ResponsiveContainer width="100%" height={340}>
              <ScatterChart margin={{ left: 10, right: 20, bottom: 20 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8E7" />
                <XAxis type="number" dataKey="x" name={t('actual')} domain={scatterRange || ['auto', 'auto']} tick={{ fontSize: 11 }}
                  label={{ value: t('actual'), position: 'insideBottom', offset: -10, fontSize: 12 }} />
                <YAxis type="number" dataKey="y" name={t('predicted')} domain={scatterRange || ['auto', 'auto']} tick={{ fontSize: 11 }}
                  label={{ value: t('predicted'), angle: -90, position: 'insideLeft', fontSize: 12 }} />
                <Tooltip cursor={{ strokeDasharray: '3 3' }} formatter={(v) => fmt(v as number)} />
                <Legend verticalAlign="top" />
                {scatterRange && (
                  <ReferenceLine segment={[{ x: scatterRange[0], y: scatterRange[0] }, { x: scatterRange[1], y: scatterRange[1] }]}
                    stroke="#94A3B8" strokeDasharray="4 4" />
                )}
                {okModels.map(m => (
                  <Scatter key={m} name={MODEL_LABEL[m]} fill={MODEL_COLOR[m]} fillOpacity={0.7}
                    data={result.testPredictions.map(p => ({ x: p.actual as number, y: p[m] as number }))} />
                ))}
              </ScatterChart>
            </ResponsiveContainer>
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            {okModels.map(m => (
              <ConfusionMatrix key={m} title={t('confusion', { model: MODEL_LABEL[m] })} classes={result.classes || []}
                matrix={result.models[m]!.metrics.confusion as number[][]} color={MODEL_COLOR[m]} />
            ))}
          </div>
        )}
      </div>

      {/* ---- Forecasts ---- */}
      <div className={card}>
        <h3 className="text-sm font-semibold mb-2">{t('forecasts')}</h3>
        {result.forecasts.length === 0 ? (
          <p className="text-sm text-gray-500">{t('noForecasts')}</p>
        ) : (
          <PredictionTable rows={result.forecasts} okModels={okModels} t={t} isReg={isReg} features={result.features} />
        )}
      </div>

      {/* ---- Test predictions ---- */}
      <details className={card}>
        <summary className="cursor-pointer text-sm font-semibold">{t('testPreds')} <span className="font-normal text-gray-500">({result.testPredictions.length})</span></summary>
        <div className="mt-3">
          <PredictionTable rows={result.testPredictions} okModels={okModels} t={t} isReg={isReg} showActual target={result.target} />
        </div>
      </details>
    </div>
  );
}

function PredictionTable({ rows, okModels, t, isReg, features, showActual, target }: {
  rows: Prediction[]; okModels: ModelKey[]; t: TFn; isReg: boolean;
  features?: string[]; showActual?: boolean; target?: string;
}) {
  const shown = rows.slice(0, TABLE_LIMIT);
  const th = 'px-2 py-1.5 bg-[#F0F8F6] border border-[#E2E8E7] whitespace-nowrap text-left';
  const td = 'px-2 py-1 border border-[#E2E8E7] whitespace-nowrap';
  return (
    <div className="overflow-x-auto max-h-[480px]">
      <table className="text-xs border-collapse">
        <thead className="sticky top-0">
          <tr>
            <th className={th}>{t('row')}</th>
            {(features || []).map(f => <th key={f} className={th}>{f}</th>)}
            {showActual && <th className={th}>{t('actual')} {target}</th>}
            {okModels.map(m => (
              <th key={m} className={th} style={{ color: MODEL_COLOR[m] }} colSpan={!isReg && !showActual ? 2 : 1}>{MODEL_LABEL[m]}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map(p => {
            const mismatch = showActual && !isReg;
            return (
              <tr key={p.row}>
                <td className={`${td} text-gray-500`}>{p.row}</td>
                {(features || []).map(f => <td key={f} className={td}>{fmt(p.inputs?.[f] ?? null)}</td>)}
                {showActual && <td className={`${td} font-semibold`}>{fmt(p.actual ?? null)}</td>}
                {okModels.map(m => {
                  const wrong = mismatch && String(p[m]) !== String(p.actual);
                  const conf = p[`${m}Confidence` as const];
                  return [
                    <td key={m} className={`${td} tabular-nums font-semibold ${wrong ? 'text-red-600' : ''}`} style={!wrong ? { color: MODEL_COLOR[m] } : undefined}>{fmt(p[m] ?? null, 2)}</td>,
                    !isReg && !showActual ? (
                      <td key={`${m}-c`} className={`${td} text-gray-500 tabular-nums`}>{conf != null ? `${Math.round(conf * 100)}%` : '—'}</td>
                    ) : null,
                  ];
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.length > TABLE_LIMIT && <p className="text-xs text-gray-500 mt-1">{t('showing', { count: TABLE_LIMIT })}</p>}
    </div>
  );
}

function ConfusionMatrix({ title, classes, matrix, color }: { title: string; classes: string[]; matrix: number[][]; color: string }) {
  const max = Math.max(1, ...matrix.flat());
  return (
    <div className={card}>
      <h3 className="text-sm font-semibold mb-2">{title}</h3>
      <div className="overflow-x-auto">
        <table className="text-xs border-collapse">
          <thead>
            <tr>
              <th />
              {classes.map(c => <th key={c} className="px-3 py-1 font-semibold">{c}</th>)}
            </tr>
          </thead>
          <tbody>
            {matrix.map((row, i) => (
              <tr key={i}>
                <th className="px-3 py-1 font-semibold text-right">{classes[i]}</th>
                {row.map((v, j) => (
                  <td key={j} className="w-14 h-10 text-center tabular-nums border border-white"
                    style={{ background: `${color}${Math.round((v / max) * 200 + 20).toString(16).padStart(2, '0')}`, color: v / max > 0.55 ? '#fff' : '#333' }}>
                    {v}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
