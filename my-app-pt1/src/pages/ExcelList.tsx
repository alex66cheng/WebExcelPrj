// src/pages/LikeExcelList.tsx
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { apiFetch } from '../config/apiBase';
import EditDeadlineControl from '../components/EditDeadlineControl';
import { formatDeadline, isDeadlinePassed } from '../utils/editDeadline';
import { useT } from '../i18n/useI18n';
import dict from '../i18n/locales/excelList';

interface ExcelPoolFile {
  fileName: string;    // 實體檔案名稱（檔案池內唯一，下載/匯入皆以此為準）
  displayName: string; // 顯示別名（可自訂，不影響實體檔名）
  ext: string;         // 副檔名 xlsx / xls / xlsm / csv
  editable: boolean;   // 是否可於線上編輯器開啟 (僅 xlsx / xlsm)
  size: number;        // 檔案大小 (bytes)
  uploadedAt: string;  // 上傳（最後異動）時間 ISO 字串
  editDeadline: string | null; // ⏰ 編輯期限，超過後共同編輯者唯讀
  groupId?: string | null;     // 🗂️ 所屬群組（null = 未分組；只有「我的檔案」才有）
}

// 🗂️ 檔案群組：邏輯資料夾，只存在中繼資料裡，不搬動實體檔案
interface PoolGroup {
  id: string;
  name: string;
  createdAt: string;
}

// 左側群組清單的選取狀態：全部 / 未分組 / 某個群組 id
type GroupSelection = 'all' | 'ungrouped' | string;

// 拖曳檔案列到群組時使用的自訂 dataTransfer 類型（與上傳區的 OS 檔案拖曳區分）
const DRAG_TYPE = 'application/x-excel-pool-files';

// 別人邀請「我」共同編輯的檔案：多帶一個擁有者 email
interface SharedPoolFile extends ExcelPoolFile {
  ownerEmail: string;
}

const EXT_STYLE: Record<string, string> = {
  xlsx: 'bg-green-100 text-green-700',
  xlsm: 'bg-emerald-100 text-emerald-700',
  xlsb: 'bg-teal-100 text-teal-700',
  xls: 'bg-lime-100 text-lime-700',
  csv: 'bg-sky-100 text-sky-700'
};

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

// ⏰ 名稱旁的編輯期限標籤：未到期顯示「可編輯至…」，到期顯示「唯讀」
function DeadlineBadge({ editDeadline }: { editDeadline: string | null }) {
  const t = useT(dict);
  if (!editDeadline) return null;
  const expired = isDeadlinePassed(editDeadline);
  return (
    <span
      title={t('badgeTitle', { deadline: formatDeadline(editDeadline) })}
      className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-semibold ${expired ? 'bg-red-50 text-red-600' : 'bg-amber-50 text-amber-700'}`}
    >
      {expired ? t('badgeExpired') : t('badgeUntil', { deadline: formatDeadline(editDeadline) })}
    </span>
  );
}

function formatTime(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function LikeExcelList() {
  const t = useT(dict);
  const [files, setFiles] = useState<ExcelPoolFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [extFilter, setExtFilter] = useState<string>('all');
  const [isDragging, setIsDragging] = useState(false);
  // 正在編輯別名的檔案（實體檔名）與編輯中的暫存文字
  const [editingFile, setEditingFile] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [savingName, setSavingName] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();

  // 「與我共享」分頁：其他人邀請我共同編輯的檔案
  const [activeTab, setActiveTab] = useState<'mine' | 'shared'>('mine');
  const [sharedFiles, setSharedFiles] = useState<SharedPoolFile[]>([]);
  const [sharedLoading, setSharedLoading] = useState(true);

  // 邀請共同編輯彈窗
  const [inviteTarget, setInviteTarget] = useState<ExcelPoolFile | null>(null);
  const [inviteEmailInput, setInviteEmailInput] = useState('');
  const [inviteList, setInviteList] = useState<string[]>([]);
  const [inviteLoading, setInviteLoading] = useState(false);

  // 🗂️ 群組
  const [groups, setGroups] = useState<PoolGroup[]>([]);
  const [selectedGroup, setSelectedGroup] = useState<GroupSelection>('all');
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editingGroupName, setEditingGroupName] = useState('');
  const [dropTargetGroup, setDropTargetGroup] = useState<GroupSelection | null>(null);
  // 🗂️ 群組面板顯示/隱藏（記在瀏覽器，下次開啟沿用）
  const [groupPanelOpen, setGroupPanelOpen] = useState<boolean>(() => {
    try { return localStorage.getItem('excelList.groupPanelOpen') !== '0'; } catch { return true; }
  });
  const toggleGroupPanel = () => setGroupPanelOpen(prev => {
    const next = !prev;
    try { localStorage.setItem('excelList.groupPanelOpen', next ? '1' : '0'); } catch { /* ignore */ }
    return next;
  });
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());

  // 讀取伺服器端 Excel 檔案池清單
  const loadFiles = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/excel-pool/list');
      const data = await res.json();
      if (!data.success) throw new Error(data.message || t('errLoadList'));
      setFiles(data.files as ExcelPoolFile[]);
    } catch (err) {
      setMessage({ type: 'error', text: t('errConnectPool', { error: (err as Error).message }) });
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    loadFiles();
  }, [loadFiles]);

  const loadGroups = useCallback(async () => {
    try {
      const res = await apiFetch('/api/excel-pool/groups');
      const data = await res.json();
      if (!data.success) throw new Error(data.message);
      setGroups(data.groups as PoolGroup[]);
    } catch (err) {
      setMessage({ type: 'error', text: t('errGroupWith', { error: (err as Error).message }) });
    }
  }, [t]);

  useEffect(() => {
    loadGroups();
  }, [loadGroups]);

  // 被選取的群組若已被刪除，退回「全部檔案」
  useEffect(() => {
    if (selectedGroup !== 'all' && selectedGroup !== 'ungrouped' && !groups.some(g => g.id === selectedGroup)) {
      setSelectedGroup('all');
    }
  }, [groups, selectedGroup]);

  // 切換群組時清掉勾選，避免對看不到的檔案做批次動作
  useEffect(() => {
    setSelectedFiles(new Set());
  }, [selectedGroup]);

  // --- 群組操作 ---
  const groupRequest = async (path: string, init: RequestInit) => {
    const res = await apiFetch(path, {
      ...init,
      headers: { 'Content-Type': 'application/json' }
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || res.statusText);
    return data;
  };

  const submitNewGroup = async () => {
    const name = newGroupName.trim();
    if (!name) return;
    try {
      const data = await groupRequest('/api/excel-pool/groups', { method: 'POST', body: JSON.stringify({ name }) });
      setGroups(prev => [...prev, data.group as PoolGroup]);
      setSelectedGroup(data.group.id);
      setCreatingGroup(false);
      setNewGroupName('');
    } catch (err) {
      setMessage({ type: 'error', text: t('errGroupWith', { error: (err as Error).message }) });
    }
  };

  const submitRenameGroup = async (groupId: string) => {
    const name = editingGroupName.trim();
    if (!name) return;
    try {
      const data = await groupRequest(`/api/excel-pool/groups/${encodeURIComponent(groupId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ name })
      });
      setGroups(prev => prev.map(g => (g.id === groupId ? { ...g, name: data.group.name } : g)));
      setEditingGroupId(null);
    } catch (err) {
      setMessage({ type: 'error', text: t('errGroupWith', { error: (err as Error).message }) });
    }
  };

  const handleDeleteGroup = async (group: PoolGroup) => {
    if (!window.confirm(t('confirmDeleteGroup', { name: group.name }))) return;
    try {
      const data = await groupRequest(`/api/excel-pool/groups/${encodeURIComponent(group.id)}`, { method: 'DELETE' });
      setGroups(prev => prev.filter(g => g.id !== group.id));
      setFiles(prev => prev.map(f => (f.groupId === group.id ? { ...f, groupId: null } : f)));
      setMessage({ type: 'success', text: data.message });
    } catch (err) {
      setMessage({ type: 'error', text: t('errGroupWith', { error: (err as Error).message }) });
    }
  };

  const moveFilesToGroup = async (fileNames: string[], groupId: string | null) => {
    if (fileNames.length === 0) return;
    try {
      const data = await groupRequest('/api/excel-pool/move-to-group', {
        method: 'POST',
        body: JSON.stringify({ fileNames, groupId })
      });
      const moved = new Set<string>(data.fileNames);
      setFiles(prev => prev.map(f => (moved.has(f.fileName) ? { ...f, groupId } : f)));
      setSelectedFiles(new Set());
    } catch (err) {
      setMessage({ type: 'error', text: t('errGroupWith', { error: (err as Error).message }) });
    }
  };

  const toggleFileSelected = (fileName: string) => {
    setSelectedFiles(prev => {
      const next = new Set(prev);
      if (next.has(fileName)) next.delete(fileName);
      else next.add(fileName);
      return next;
    });
  };

  // 拖曳檔案列：若該列已被勾選，連同其他勾選的檔案一起拖
  const handleRowDragStart = (e: React.DragEvent<HTMLTableRowElement>, fileName: string) => {
    const names = selectedFiles.has(fileName) ? Array.from(selectedFiles) : [fileName];
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(names));
    e.dataTransfer.effectAllowed = 'move';
  };

  const groupDropProps = (target: GroupSelection) => ({
    onDragOver: (e: React.DragEvent<HTMLElement>) => {
      if (target === 'all' || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      setDropTargetGroup(target);
    },
    onDragLeave: () => setDropTargetGroup(prev => (prev === target ? null : prev)),
    onDrop: (e: React.DragEvent<HTMLElement>) => {
      setDropTargetGroup(null);
      const raw = e.dataTransfer.getData(DRAG_TYPE);
      if (!raw || target === 'all') return;
      e.preventDefault();
      moveFilesToGroup(JSON.parse(raw) as string[], target === 'ungrouped' ? null : target);
    }
  });

  // 讀取別人邀請「我」共同編輯的檔案清單
  const loadSharedFiles = useCallback(async () => {
    setSharedLoading(true);
    try {
      const res = await apiFetch('/api/excel-pool/shared-with-me');
      const data = await res.json();
      if (!data.success) throw new Error(data.message || t('errLoadShared'));
      setSharedFiles(data.files as SharedPoolFile[]);
    } catch (err) {
      setMessage({ type: 'error', text: t('errLoadSharedFiles', { error: (err as Error).message }) });
    } finally {
      setSharedLoading(false);
    }
  }, [t]);

  useEffect(() => {
    loadSharedFiles();
  }, [loadSharedFiles]);

  // 上傳檔案（支援多檔）
  const uploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const formData = new FormData();
    // groupId 放在檔案前面，multer 解析到檔案時就已經拿得到這個欄位
    if (selectedGroup !== 'all' && selectedGroup !== 'ungrouped') formData.append('groupId', selectedGroup);
    Array.from(fileList).forEach(f => formData.append('files', f));

    setUploading(true);
    setMessage(null);
    try {
      const res = await apiFetch('/api/excel-pool/upload', { method: 'POST', body: formData });
      const data = await res.json();
      if (!data.success) throw new Error(data.message || t('errUpload'));
      setMessage({ type: 'success', text: data.message });
      await loadFiles();
    } catch (err) {
      setMessage({ type: 'error', text: t('errUploadWith', { error: (err as Error).message }) });
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDelete = async (fileName: string) => {
    if (!window.confirm(t('confirmDelete', { name: fileName }))) return;
    try {
      const res = await apiFetch(`/api/excel-pool/${encodeURIComponent(fileName)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!data.success) throw new Error(data.message || t('errDelete'));
      setMessage({ type: 'success', text: t('deleted', { name: fileName }) });
      await loadFiles();
    } catch (err) {
      setMessage({ type: 'error', text: t('errDeleteWith', { error: (err as Error).message }) });
    }
  };

  // --- 別名編輯 ---
  const startEditName = (file: ExcelPoolFile) => {
    setEditingFile(file.fileName);
    setEditingName(file.displayName);
  };

  const cancelEditName = () => {
    setEditingFile(null);
    setEditingName('');
  };

  const submitEditName = async (fileName: string) => {
    const newName = editingName.trim();
    if (!newName) {
      setMessage({ type: 'error', text: t('errNameEmpty') });
      return;
    }
    setSavingName(true);
    try {
      const res = await apiFetch(`/api/excel-pool/${encodeURIComponent(fileName)}/name`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: newName })
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.message || t('errRename'));
      setFiles(prev => prev.map(f => (f.fileName === fileName ? { ...f, displayName: data.displayName } : f)));
      setMessage({ type: 'success', text: t('renamed', { name: data.displayName }) });
      cancelEditName();
    } catch (err) {
      setMessage({ type: 'error', text: t('errRenameWith', { error: (err as Error).message }) });
    } finally {
      setSavingName(false);
    }
  };

  // --- 開啟線上編輯器 ---
  // ownerEmail 有帶值時，代表這是「別人共享給我」的檔案：帶著 owner 參數開啟，
  // 讓 likeexcel 頁面存取檔案擁有者的檔案池，並加入同一個即時協作房間。
  const handleOpen = (file: ExcelPoolFile, ownerEmail?: string) => {
    if (!file.editable) {
      setMessage({
        type: 'error',
        text: t('errNotEditable', { ext: file.ext })
      });
      return;
    }
    const ownerQuery = ownerEmail ? `&owner=${encodeURIComponent(ownerEmail)}` : '';
    navigate(`/like-excel?poolFile=${encodeURIComponent(file.fileName)}${ownerQuery}`);
  };

  // 📜 檔案修訂紀錄頁（受邀者檢視別人的檔案時帶 owner）
  const openHistory = (file: ExcelPoolFile, ownerEmail?: string) => {
    const ownerQuery = ownerEmail ? `&owner=${encodeURIComponent(ownerEmail)}` : '';
    navigate(`/file-revisions?poolFile=${encodeURIComponent(file.fileName)}${ownerQuery}`);
  };

  // 🤖 CatBoost / XGBoost 分析頁
  const openMl = (file: ExcelPoolFile, ownerEmail?: string) => {
    const ownerQuery = ownerEmail ? `&owner=${encodeURIComponent(ownerEmail)}` : '';
    navigate(`/ml-analysis?poolFile=${encodeURIComponent(file.fileName)}${ownerQuery}`);
  };

  const handleDownload = async (file: ExcelPoolFile, ownerEmail?: string) => {
    try {
      const ownerQuery = ownerEmail ? `?owner=${encodeURIComponent(ownerEmail)}` : '';
      const res = await apiFetch(`/api/excel-pool/download/${encodeURIComponent(file.fileName)}${ownerQuery}`);
      if (!res.ok) throw new Error(t('errDownload'));
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch (err) {
      setMessage({ type: 'error', text: t('errDownloadWith', { error: (err as Error).message }) });
    }
  };

  // --- 邀請共同編輯 ---
  const openInviteModal = (file: ExcelPoolFile) => {
    setInviteTarget(file);
    setInviteEmailInput('');
    setInviteList([]);
    apiFetch(`/api/excel-pool/${encodeURIComponent(file.fileName)}/shares`)
      .then(res => res.json())
      .then(data => { if (data.success) setInviteList(data.invitedEmails || []); })
      .catch(err => console.error('讀取共同編輯名單失敗:', err));
  };

  const submitInvite = () => {
    const email = inviteEmailInput.trim();
    if (!email || !inviteTarget) return;

    setInviteLoading(true);
    apiFetch(`/api/excel-pool/${encodeURIComponent(inviteTarget.fileName)}/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    })
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.message || t('errInvite'));
        return data;
      })
      .then(() => {
        setInviteList(prev => (prev.includes(email) ? prev : [...prev, email]));
        setInviteEmailInput('');
      })
      .catch(err => setMessage({ type: 'error', text: t('errInviteWith', { error: (err as Error).message }) }))
      .finally(() => setInviteLoading(false));
  };

  const revokeInvite = (email: string) => {
    if (!inviteTarget) return;
    apiFetch(`/api/excel-pool/${encodeURIComponent(inviteTarget.fileName)}/invite/${encodeURIComponent(email)}`, {
      method: 'DELETE'
    })
      .then(() => setInviteList(prev => prev.filter(e => e !== email)))
      .catch(err => console.error('取消共同編輯權限失敗:', err));
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    uploadFiles(e.dataTransfer.files);
  };

  // 搜尋（別名 + 實體檔名）與副檔名篩選
  const filteredFiles = files.filter(item => {
    const keyword = searchTerm.toLowerCase();
    const matchesSearch =
      item.fileName.toLowerCase().includes(keyword) ||
      item.displayName.toLowerCase().includes(keyword);
    const matchesExt = extFilter === 'all' || item.ext === extFilter;
    const matchesGroup =
      selectedGroup === 'all' ||
      (selectedGroup === 'ungrouped' ? !item.groupId : item.groupId === selectedGroup);
    return matchesSearch && matchesExt && matchesGroup;
  });

  const groupFileCount = (groupId: string | null) => files.filter(f => (f.groupId || null) === groupId).length;
  const currentGroup = groups.find(g => g.id === selectedGroup) || null;
  const visibleSelected = filteredFiles.filter(f => selectedFiles.has(f.fileName)).map(f => f.fileName);
  const allVisibleSelected = filteredFiles.length > 0 && visibleSelected.length === filteredFiles.length;

  const totalSize = files.reduce((sum, f) => sum + f.size, 0);
  const latestUpload = files.length > 0 ? formatTime(files[0].uploadedAt) : '—';
  const availableExts = Array.from(new Set(files.map(f => f.ext))).sort();

  return (
    <div className="flex flex-col h-full text-slate-800">

      {/* 頂部標頭與操作 */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between pb-5 mb-6 border-b border-gray-100 gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">{t('title')}</h1>
          <p className="text-sm text-gray-500 mt-1">{t('subtitle')}</p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={loadFiles}
            disabled={loading || uploading}
            className="bg-white hover:bg-slate-50 text-slate-600 border border-gray-300 px-3 py-2.5 rounded-xl font-semibold text-sm transition-all disabled:opacity-50"
          >
            {t('refresh')}
          </button>
          <button
            onClick={() => navigate('/like-excel?new=1')}
            className="bg-white hover:bg-slate-50 text-[#1E6F64] border border-[#6BBBAE] px-3 py-2.5 rounded-xl font-semibold text-sm transition-all"
          >
            {t('newSheet')}
          </button>
          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
            className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2.5 rounded-xl font-semibold text-sm shadow-sm transition-all flex items-center gap-2 disabled:opacity-60"
          >
            {uploading ? t('uploading') : t('upload')}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".xlsx,.xls,.xlsm,.xlsb,.csv"
            className="hidden"
            onChange={(e) => uploadFiles(e.target.files)}
          />
        </div>
      </div>

      {/* 操作結果訊息 */}
      {message && (
        <div
          className={`mb-4 px-4 py-3 rounded-xl text-sm font-medium border flex items-center justify-between ${
            message.type === 'success'
              ? 'bg-green-50 border-green-200 text-green-800'
              : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          <span>{message.type === 'success' ? '✅' : '⚠️'} {message.text}</span>
          <button onClick={() => setMessage(null)} className="text-xs opacity-60 hover:opacity-100">✕</button>
        </div>
      )}

      {/* 分頁切換：我的檔案 / 與我共享 */}
      <div className="flex gap-1 mb-4 border-b border-gray-200">
        <button
          onClick={() => setActiveTab('mine')}
          className={`px-4 py-2 text-sm font-semibold border-b-2 transition-colors ${
            activeTab === 'mine' ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-400 hover:text-slate-600'
          }`}
        >
          {t('tabMine')}
        </button>
        <button
          onClick={() => setActiveTab('shared')}
          className={`px-4 py-2 text-sm font-semibold border-b-2 transition-colors ${
            activeTab === 'shared' ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-400 hover:text-slate-600'
          }`}
        >
          {t('tabShared')} {sharedFiles.length > 0 && `(${sharedFiles.length})`}
        </button>
      </div>

      {activeTab === 'mine' && (
      <>
      {/* 拖曳上傳區 */}
      <div
        onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        onClick={() => fileInputRef.current?.click()}
        className={`mb-6 border-2 border-dashed rounded-xl p-6 text-center cursor-pointer transition-colors ${
          isDragging ? 'border-blue-500 bg-blue-50/60' : 'border-gray-300 bg-gray-50/60 hover:bg-gray-50'
        }`}
      >
        <div className="text-3xl mb-1">📁</div>
        <div className="text-sm font-semibold text-slate-700">{t('dropTitle')}</div>
        <div className="text-xs text-gray-400 mt-1">{t('dropHint')}</div>
        {currentGroup && (
          <div className="text-xs font-semibold text-[#1E6F64] mt-2">🗂️ {t('uploadInto', { name: currentGroup.name })}</div>
        )}
      </div>

      {/* 關鍵數據儀表板小卡 (KPI) */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
        <div className="bg-slate-50 border border-slate-200/60 p-4 rounded-xl">
          <span className="text-xs font-bold text-slate-400 uppercase">{t('statTotal')}</span>
          <div className="text-2xl font-bold text-slate-800 mt-1">{t('statCount', { n: files.length })}</div>
        </div>
        <div className="bg-[#F0F8F6] border border-[#C6E6DF] p-4 rounded-xl">
          <span className="text-xs font-bold text-[#1E6F64] uppercase">{t('statSize')}</span>
          <div className="text-2xl font-bold text-[#0E3B36] mt-1">{formatSize(totalSize)}</div>
        </div>
        <div className="bg-blue-50/50 border border-blue-100 p-4 rounded-xl">
          <span className="text-xs font-bold text-blue-600 uppercase">{t('statLatest')}</span>
          <div className="text-xl font-bold text-blue-700 mt-1.5">{latestUpload}</div>
        </div>
      </div>

      {/* 🗂️ 左側群組清單 + 右側檔案清單 */}
      <div className="flex flex-col lg:flex-row gap-4 flex-1 min-h-0">
      {groupPanelOpen && (
      <aside className="lg:w-60 shrink-0 bg-white border border-gray-200 rounded-xl shadow-sm p-3 self-start w-full">
        <div className="flex items-center justify-between px-1 mb-2">
          <span className="text-xs font-bold text-slate-400 uppercase tracking-wider">{t('groupsTitle')}</span>
          <button
            type="button"
            onClick={toggleGroupPanel}
            title={t('hideGroups')}
            className="text-xs text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded px-1.5 py-0.5"
          >
            ◀ {t('hide')}
          </button>
        </div>
        <nav className="flex flex-col gap-0.5">
          {([
            { key: 'all', label: t('groupAll'), icon: '📚', count: files.length },
            { key: 'ungrouped', label: t('groupUngrouped'), icon: '📂', count: groupFileCount(null) }
          ] as const).map(item => (
            <button
              key={item.key}
              onClick={() => setSelectedGroup(item.key)}
              {...groupDropProps(item.key)}
              className={`flex items-center gap-2 w-full text-left px-3 py-2 rounded-lg text-sm transition-colors ${
                dropTargetGroup === item.key
                  ? 'bg-blue-100 ring-2 ring-blue-400'
                  : selectedGroup === item.key ? 'bg-[#E5F3F0] text-[#0E3B36] font-semibold' : 'text-slate-600 hover:bg-slate-50'
              }`}
            >
              <span>{item.icon}</span>
              <span className="flex-1 truncate">{item.label}</span>
              <span className="text-xs text-slate-400">{item.count}</span>
            </button>
          ))}

          {groups.length > 0 && <div className="border-t border-gray-100 my-1.5" />}

          {groups.map(group => (
            editingGroupId === group.id ? (
              <div key={group.id} className="flex items-center gap-1 px-1 py-1">
                <input
                  autoFocus
                  value={editingGroupName}
                  maxLength={60}
                  onChange={(e) => setEditingGroupName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') submitRenameGroup(group.id);
                    if (e.key === 'Escape') setEditingGroupId(null);
                  }}
                  onBlur={() => setEditingGroupId(null)}
                  className="flex-1 min-w-0 p-1.5 border border-blue-400 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
            ) : (
              <div
                key={group.id}
                role="button"
                tabIndex={0}
                onClick={() => setSelectedGroup(group.id)}
                onKeyDown={(e) => { if (e.key === 'Enter') setSelectedGroup(group.id); }}
                {...groupDropProps(group.id)}
                className={`group/grp cursor-pointer flex items-center gap-2 w-full text-left px-3 py-2 rounded-lg text-sm transition-colors ${
                  dropTargetGroup === group.id
                    ? 'bg-blue-100 ring-2 ring-blue-400'
                    : selectedGroup === group.id ? 'bg-[#E5F3F0] text-[#0E3B36] font-semibold' : 'text-slate-600 hover:bg-slate-50'
                }`}
              >
                <span>🗂️</span>
                <span className="flex-1 truncate" title={group.name}>{group.name}</span>
                <span className="text-xs text-slate-400 group-hover/grp:hidden">{groupFileCount(group.id)}</span>
                <span className="hidden group-hover/grp:flex items-center gap-1">
                  <button
                    onClick={(e) => { e.stopPropagation(); setEditingGroupId(group.id); setEditingGroupName(group.name); }}
                    title={t('renameGroup')}
                    className="text-xs text-slate-400 hover:text-blue-600"
                  >
                    ✏️
                  </button>
                  <button
                    onClick={(e) => { e.stopPropagation(); handleDeleteGroup(group); }}
                    title={t('deleteGroup')}
                    className="text-xs text-slate-400 hover:text-red-600"
                  >
                    🗑️
                  </button>
                </span>
              </div>
            )
          ))}
        </nav>

        <div className="mt-2 pt-2 border-t border-gray-100">
          {creatingGroup ? (
            <div className="flex items-center gap-1">
              <input
                autoFocus
                value={newGroupName}
                maxLength={60}
                placeholder={t('newGroupPlaceholder')}
                onChange={(e) => setNewGroupName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') submitNewGroup();
                  if (e.key === 'Escape') { setCreatingGroup(false); setNewGroupName(''); }
                }}
                className="flex-1 min-w-0 p-1.5 border border-blue-400 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <button
                onClick={submitNewGroup}
                disabled={!newGroupName.trim()}
                className="text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white px-2 py-1.5 rounded-lg disabled:opacity-50"
              >
                {t('create')}
              </button>
            </div>
          ) : (
            <button
              onClick={() => setCreatingGroup(true)}
              className="w-full text-left px-3 py-2 rounded-lg text-sm font-semibold text-[#1E6F64] hover:bg-[#F0F8F6] transition-colors"
            >
              {t('newGroup')}
            </button>
          )}
          {groups.length > 0 && <p className="text-[11px] text-slate-400 px-1 mt-2">{t('dragHint')}</p>}
        </div>
      </aside>
      )}

      <div className="flex-1 min-w-0 flex flex-col">
      {/* 工具列：搜尋與條件過濾 */}
      <div className="flex flex-col sm:flex-row gap-3 mb-4 bg-gray-50 p-3 rounded-xl border border-gray-200">
        {!groupPanelOpen && (
          <button
            type="button"
            onClick={toggleGroupPanel}
            title={t('showGroups')}
            className="shrink-0 flex items-center gap-1.5 px-3 py-2 bg-white border border-gray-300 rounded-lg text-sm font-medium text-slate-700 hover:bg-[#E5F3F0]"
          >
            🗂️ <span className="max-w-[10rem] truncate">
              {selectedGroup === 'all' ? t('groupAll') : selectedGroup === 'ungrouped' ? t('groupUngrouped') : (currentGroup?.name ?? t('groupsTitle'))}
            </span> ▶
          </button>
        )}
        <div className="flex-1 relative">
          <span className="absolute inset-y-0 left-0 flex items-center pl-3 text-gray-400 text-sm">🔍</span>
          <input
            type="text"
            placeholder={t('searchPlaceholder')}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full p-2 pl-9 bg-white border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>

        <select
          value={extFilter}
          onChange={(e) => setExtFilter(e.target.value)}
          className="p-2 bg-white border border-gray-300 rounded-lg text-sm font-medium text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          <option value="all">{t('allFormats')}</option>
          {availableExts.map(ext => (
            <option key={ext} value={ext}>.{ext}</option>
          ))}
        </select>
      </div>

      {/* 🗂️ 批次移動：勾選檔案後選擇目標群組 */}
      {visibleSelected.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 mb-4 px-3 py-2 rounded-xl border border-blue-200 bg-blue-50/60 text-sm">
          <span className="font-semibold text-blue-800">{t('selectedCount', { n: visibleSelected.length })}</span>
          <select
            value=""
            onChange={(e) => {
              const v = e.target.value;
              if (v) moveFilesToGroup(visibleSelected, v === '__ungrouped' ? null : v);
            }}
            className="p-1.5 bg-white border border-gray-300 rounded-lg text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            <option value="">{t('moveTo')}</option>
            <option value="__ungrouped">📂 {t('groupUngrouped')}</option>
            {groups.map(g => <option key={g.id} value={g.id}>🗂️ {g.name}</option>)}
          </select>
          <button onClick={() => setSelectedFiles(new Set())} className="text-xs font-semibold text-slate-500 hover:text-slate-700">
            {t('clearSelection')}
          </button>
        </div>
      )}

      {/* 檔案清單表格區 */}
      <div className="flex-1 border border-gray-200 rounded-xl overflow-hidden bg-white shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-gray-200 text-slate-400 text-xs font-bold uppercase tracking-wider">
                <th className="pl-4 pr-0 py-4 w-8">
                  <input
                    type="checkbox"
                    title={t('selectAll')}
                    checked={allVisibleSelected}
                    onChange={() => setSelectedFiles(allVisibleSelected ? new Set() : new Set(filteredFiles.map(f => f.fileName)))}
                    className="accent-blue-600"
                  />
                </th>
                <th className="p-4">{t('colNameEditable')}</th>
                <th className="p-4">{t('colFileName')}</th>
                <th className="p-4 w-40">{t('colGroup')}</th>
                <th className="p-4 w-24">{t('colFormat')}</th>
                <th className="p-4 w-28 text-right">{t('colSize')}</th>
                <th className="p-4 w-40">{t('colUploaded')}</th>
                <th className="p-4 w-56 text-center">{t('colActions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 text-sm">
              {loading ? (
                <tr>
                  <td colSpan={8} className="text-center p-10 text-gray-400 italic bg-gray-50/30">
                    {t('loadingPool')}
                  </td>
                </tr>
              ) : filteredFiles.length > 0 ? (
                filteredFiles.map((item) => (
                  <tr
                    key={item.fileName}
                    draggable={editingFile !== item.fileName}
                    onDragStart={(e) => handleRowDragStart(e, item.fileName)}
                    className={`transition-colors group ${selectedFiles.has(item.fileName) ? 'bg-blue-50/60' : 'hover:bg-slate-50/80'}`}
                  >
                    <td className="pl-4 pr-0 py-4">
                      <input
                        type="checkbox"
                        checked={selectedFiles.has(item.fileName)}
                        onChange={() => toggleFileSelected(item.fileName)}
                        className="accent-blue-600"
                      />
                    </td>
                    {/* 顯示名稱（別名）：可就地編輯 */}
                    <td className="p-4 font-medium text-slate-900">
                      {editingFile === item.fileName ? (
                        <div className="flex items-center gap-1.5">
                          <input
                            autoFocus
                            type="text"
                            value={editingName}
                            maxLength={120}
                            onChange={(e) => setEditingName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') submitEditName(item.fileName);
                              if (e.key === 'Escape') cancelEditName();
                            }}
                            className="flex-1 min-w-0 p-1.5 border border-blue-400 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                          />
                          <button
                            onClick={() => submitEditName(item.fileName)}
                            disabled={savingName}
                            className="text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white px-2.5 py-1.5 rounded-lg disabled:opacity-50"
                          >
                            {t('save')}
                          </button>
                          <button
                            onClick={cancelEditName}
                            className="text-xs font-semibold bg-[#F0F8F6] hover:bg-[#E5F3F0] text-[#1E6F64] px-2.5 py-1.5 rounded-lg"
                          >
                            {t('cancel')}
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <span>📄</span>
                          <span className="truncate max-w-xs" title={item.displayName}>{item.displayName}</span>
                          <DeadlineBadge editDeadline={item.editDeadline} />
                          <button
                            onClick={() => startEditName(item)}
                            title={t('rename')}
                            className="opacity-0 group-hover:opacity-100 text-xs text-slate-400 hover:text-blue-600 transition-opacity shrink-0"
                          >
                            ✏️
                          </button>
                        </div>
                      )}
                    </td>
                    {/* 實體檔案名稱 */}
                    <td className="p-4 text-slate-500">
                      <span className="font-mono text-xs truncate max-w-xs inline-block align-middle" title={item.fileName}>
                        {item.fileName}
                      </span>
                    </td>
                    {/* 🗂️ 所屬群組：直接下拉切換 */}
                    <td className="p-4">
                      <select
                        value={item.groupId || ''}
                        onChange={(e) => moveFilesToGroup([item.fileName], e.target.value || null)}
                        className="w-full max-w-[10rem] p-1.5 bg-white border border-gray-200 rounded-lg text-xs text-slate-600 focus:outline-none focus:ring-2 focus:ring-blue-500"
                      >
                        <option value="">{t('groupUngrouped')}</option>
                        {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                      </select>
                    </td>
                    {/* 副檔名標籤 */}
                    <td className="p-4">
                      <span className={`px-2 py-1 rounded text-xs font-semibold uppercase ${EXT_STYLE[item.ext] || 'bg-slate-100 text-slate-700'}`}>
                        {item.ext}
                      </span>
                    </td>
                    {/* 檔案大小 */}
                    <td className="p-4 text-right font-mono font-medium text-slate-600">
                      {formatSize(item.size)}
                    </td>
                    {/* 上傳時間 */}
                    <td className="p-4 text-xs text-slate-500">
                      {formatTime(item.uploadedAt)}
                    </td>
                    {/* 操作按鈕 */}
                    <td className="p-4 text-center whitespace-nowrap">
                      <button
                        onClick={() => handleOpen(item)}
                        disabled={!item.editable}
                        title={item.editable ? t('openTitle') : t('openUnsupported', { ext: item.ext })}
                        className="text-[#1E6F64] hover:text-[#0E3B36] font-semibold text-xs bg-[#F0F8F6] hover:bg-[#E5F3F0] px-2.5 py-1.5 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-[#F0F8F6]"
                      >
                        {t('open')}
                      </button>
                      <button
                        onClick={() => handleDownload(item)}
                        className="ml-2 text-blue-600 hover:text-blue-800 font-semibold text-xs bg-blue-50 hover:bg-blue-100 px-2.5 py-1.5 rounded-lg transition-colors"
                      >
                        {t('download')}
                      </button>
                      <button
                        onClick={() => openHistory(item)}
                        title={t('historyTitle')}
                        className="ml-2 text-[#1E6F64] hover:text-[#0E3B36] font-semibold text-xs bg-[#F0F8F6] hover:bg-[#E5F3F0] px-2.5 py-1.5 rounded-lg transition-colors"
                      >
                        {t('history')}
                      </button>
                      <button
                        onClick={() => openMl(item)}
                        disabled={!item.editable}
                        title={t('mlTitle')}
                        className="ml-2 text-[#1E6F64] hover:text-[#0E3B36] font-semibold text-xs bg-[#F0F8F6] hover:bg-[#E5F3F0] px-2.5 py-1.5 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {t('ml')}
                      </button>
                      <button
                        onClick={() => openInviteModal(item)}
                        className="ml-2 text-[#1E6F64] hover:text-[#0E3B36] font-semibold text-xs bg-[#F0F8F6] hover:bg-[#E5F3F0] px-2.5 py-1.5 rounded-lg transition-colors"
                      >
                        {t('invite')}
                      </button>
                      <button
                        onClick={() => handleDelete(item.fileName)}
                        className="ml-2 text-red-600 hover:text-red-800 font-semibold text-xs bg-red-50 hover:bg-red-100 px-2.5 py-1.5 rounded-lg transition-colors"
                      >
                        {t('delete')}
                      </button>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={8} className="text-center p-10 text-gray-400 italic bg-gray-50/30">
                    {files.length === 0
                      ? t('emptyPool')
                      : selectedGroup !== 'all' && !searchTerm && extFilter === 'all'
                        ? t('emptyGroup')
                        : t('emptyFiltered')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      </div>
      </div>
      </>
      )}

      {activeTab === 'shared' && (
        <div className="flex-1 border border-gray-200 rounded-xl overflow-hidden bg-white shadow-sm">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-gray-200 text-slate-400 text-xs font-bold uppercase tracking-wider">
                  <th className="p-4">{t('colName')}</th>
                  <th className="p-4">{t('colOwner')}</th>
                  <th className="p-4 w-24">{t('colFormat')}</th>
                  <th className="p-4 w-28 text-right">{t('colSize')}</th>
                  <th className="p-4 w-40">{t('colModified')}</th>
                  <th className="p-4 w-40 text-center">{t('colActions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 text-sm">
                {sharedLoading ? (
                  <tr>
                    <td colSpan={6} className="text-center p-10 text-gray-400 italic bg-gray-50/30">
                      {t('loadingShared')}
                    </td>
                  </tr>
                ) : sharedFiles.length > 0 ? (
                  sharedFiles.map((item) => (
                    <tr key={`${item.ownerEmail}:${item.fileName}`} className="hover:bg-slate-50/80 transition-colors">
                      <td className="p-4 font-medium text-slate-900">
                        <div className="flex items-center gap-2">
                          <span>📄</span>
                          <span className="truncate max-w-xs" title={item.displayName}>{item.displayName}</span>
                          <DeadlineBadge editDeadline={item.editDeadline} />
                        </div>
                      </td>
                      <td className="p-4 text-slate-500 text-xs">{item.ownerEmail}</td>
                      <td className="p-4">
                        <span className={`px-2 py-1 rounded text-xs font-semibold uppercase ${EXT_STYLE[item.ext] || 'bg-slate-100 text-slate-700'}`}>
                          {item.ext}
                        </span>
                      </td>
                      <td className="p-4 text-right font-mono font-medium text-slate-600">
                        {formatSize(item.size)}
                      </td>
                      <td className="p-4 text-xs text-slate-500">
                        {formatTime(item.uploadedAt)}
                      </td>
                      <td className="p-4 text-center whitespace-nowrap">
                        <button
                          onClick={() => handleOpen(item, item.ownerEmail)}
                          disabled={!item.editable}
                          title={item.editable ? t('openTitle') : t('openUnsupported', { ext: item.ext })}
                          className="text-[#1E6F64] hover:text-[#0E3B36] font-semibold text-xs bg-[#F0F8F6] hover:bg-[#E5F3F0] px-2.5 py-1.5 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-[#F0F8F6]"
                        >
                          {t('open')}
                        </button>
                        <button
                          onClick={() => handleDownload(item, item.ownerEmail)}
                          className="ml-2 text-blue-600 hover:text-blue-800 font-semibold text-xs bg-blue-50 hover:bg-blue-100 px-2.5 py-1.5 rounded-lg transition-colors"
                        >
                          {t('download')}
                        </button>
                        <button
                          onClick={() => openHistory(item, item.ownerEmail)}
                          title={t('historyTitle')}
                          className="ml-2 text-[#1E6F64] hover:text-[#0E3B36] font-semibold text-xs bg-[#F0F8F6] hover:bg-[#E5F3F0] px-2.5 py-1.5 rounded-lg transition-colors"
                        >
                          {t('history')}
                        </button>
                        <button
                          onClick={() => openMl(item, item.ownerEmail)}
                          disabled={!item.editable}
                          title={t('mlTitle')}
                          className="ml-2 text-[#1E6F64] hover:text-[#0E3B36] font-semibold text-xs bg-[#F0F8F6] hover:bg-[#E5F3F0] px-2.5 py-1.5 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          {t('ml')}
                        </button>
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={6} className="text-center p-10 text-gray-400 italic bg-gray-50/30">
                      {t('emptyShared')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 🌟 邀請共同編輯對話框 */}
      {inviteTarget && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg shadow-xl p-6 w-96 max-w-[90vw]">
            <h3 className="text-lg font-bold text-slate-800 mb-1">{t('inviteTitle')}</h3>
            <p className="text-xs text-slate-500 mb-4 truncate" title={inviteTarget.fileName}>
              {t('inviteFile', { name: inviteTarget.displayName })}
            </p>

            <label className="block text-sm font-medium text-slate-700 mb-1">{t('inviteEmailLabel')}</label>
            <div className="flex gap-2 mb-4">
              <input
                type="email"
                value={inviteEmailInput}
                onChange={(e) => setInviteEmailInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') submitInvite(); }}
                placeholder="name@example.com"
                className="flex-1 border border-slate-300 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500 focus:border-violet-500"
                autoFocus
              />
              <button
                onClick={submitInvite}
                disabled={inviteLoading || !inviteEmailInput.trim()}
                className="px-4 py-2 text-sm font-medium text-white bg-violet-600 hover:bg-violet-700 rounded transition-colors disabled:opacity-50"
              >
                {t('invite')}
              </button>
            </div>

            <EditDeadlineControl
              fileName={inviteTarget.fileName}
              editDeadline={inviteTarget.editDeadline}
              onSaved={(editDeadline) => {
                setInviteTarget(prev => (prev ? { ...prev, editDeadline } : prev));
                setFiles(prev => prev.map(f => (f.fileName === inviteTarget.fileName ? { ...f, editDeadline } : f)));
              }}
              onError={(msg) => setMessage({ type: 'error', text: t('errDeadlineWith', { error: msg }) })}
            />

            <div className="text-xs font-semibold text-slate-500 mb-1">{t('invitedList')}</div>
            <div className="max-h-40 overflow-y-auto border border-slate-200 rounded divide-y divide-slate-100">
              {inviteList.length === 0 ? (
                <div className="text-xs text-slate-400 italic p-3">{t('noInvites')}</div>
              ) : (
                inviteList.map((email) => (
                  <div key={email} className="flex items-center justify-between px-3 py-2 text-sm text-slate-700">
                    <span className="truncate">{email}</span>
                    <button
                      onClick={() => revokeInvite(email)}
                      className="text-xs text-red-600 hover:text-red-800 font-semibold ml-2 shrink-0"
                    >
                      {t('remove')}
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="flex justify-end mt-4">
              <button
                onClick={() => setInviteTarget(null)}
                className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 hover:bg-slate-100 rounded transition-colors"
              >
                {t('close')}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
