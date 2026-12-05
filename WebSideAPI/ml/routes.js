// ==========================================
// 🤖 CatBoost / XGBoost / LightGBM analysis of Excel-pool sheets
//    GET  /api/ml/status        → is the Python ML stack installed
//    GET  /api/ml/sheet-info    → sheet names + headers/column stats of one sheet
//    POST /api/ml/analyze       → train + evaluate CatBoost / XGBoost / LightGBM (ml/analyze.py)
//    POST /api/ml/save-result   → write an analysis result as a new pool workbook
//
// The heavy lifting is a Python child process (ml/analyze.py) running in the venv at
// ml/.venv (see ml/README.md). Jobs run one at a time — the server is small and the
// libraries are CPU-bound.
// ==========================================
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const ExcelJS = require('exceljs');

const ML_DIR = __dirname;
const VENV_PYTHON = path.join(ML_DIR, '.venv', 'bin', 'python');
const ML_PYTHON = process.env.ML_PYTHON || (fs.existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3');
const ANALYZE_SCRIPT = path.join(ML_DIR, 'analyze.py');
const JOB_TIMEOUT_MS = 180 * 1000;
const MAX_ROWS = 100000;
const MAX_QUEUED = 3;

// ExcelJS cell value → plain JSON value (number / string / boolean / null)
function plainCellValue(v) {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (typeof v === 'object') {
        if ('result' in v) return plainCellValue(v.result);
        if (Array.isArray(v.richText)) return v.richText.map(t => t.text).join('');
        if ('text' in v) return plainCellValue(v.text);
        return null; // { error: '#N/A' } and other shapes
    }
    if (typeof v === 'string') {
        const s = v.trim();
        return s === '' ? null : s;
    }
    return v;
}

function columnLetter(n) {
    let s = '';
    while (n > 0) {
        const m = (n - 1) % 26;
        s = String.fromCharCode(65 + m) + s;
        n = Math.floor((n - 1) / 26);
    }
    return s;
}

// Reads one sheet as { headers, rows, rowNumbers }; header names are made unique and
// blank headers become "Column X" so every column is addressable.
function readSheetTable(worksheet, headerRow) {
    const headerCells = worksheet.getRow(headerRow);
    const colCount = Math.max(headerCells.cellCount, worksheet.actualColumnCount || 0);
    const headers = [];
    const seen = new Map();
    for (let c = 1; c <= colCount; c++) {
        let name = plainCellValue(headerCells.getCell(c).value);
        name = name === null ? `Column ${columnLetter(c)}` : String(name).replace(/\s+/g, ' ').trim();
        const n = (seen.get(name) || 0) + 1;
        seen.set(name, n);
        headers.push(n > 1 ? `${name} (${n})` : name);
    }
    // Trim trailing columns that have no header and no data
    const rows = [];
    const rowNumbers = [];
    worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
        if (rowNumber <= headerRow || rows.length >= MAX_ROWS) return;
        const values = [];
        let any = false;
        for (let c = 1; c <= headers.length; c++) {
            const v = plainCellValue(row.getCell(c).value);
            if (v !== null) any = true;
            values.push(v);
        }
        if (any) {
            rows.push(values);
            rowNumbers.push(rowNumber);
        }
    });
    let keep = headers.length;
    while (keep > 0 && headers[keep - 1].startsWith('Column ') && rows.every(r => r[keep - 1] === null)) keep--;
    return {
        headers: headers.slice(0, keep),
        rows: rows.map(r => r.slice(0, keep)),
        rowNumbers,
    };
}

function columnStats(table) {
    return table.headers.map((name, i) => {
        let blanks = 0, numeric = 0;
        const unique = new Set();
        table.rows.forEach(r => {
            const v = r[i];
            if (v === null) { blanks++; return; }
            if (typeof v === 'number' || (typeof v === 'string' && v !== '' && !Number.isNaN(Number(v)))) numeric++;
            if (unique.size <= 1000) unique.add(String(v));
        });
        const filled = table.rows.length - blanks;
        return {
            name,
            blanks,
            filled,
            unique: unique.size,
            numeric: filled > 0 && numeric / filled >= 0.9,
        };
    });
}

function runPython(job) {
    return new Promise((resolve, reject) => {
        const child = spawn(ML_PYTHON, [ANALYZE_SCRIPT], { cwd: ML_DIR, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
        let out = '', err = '';
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`Analysis timed out after ${JOB_TIMEOUT_MS / 1000}s`));
        }, JOB_TIMEOUT_MS);
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { err += d; });
        child.on('error', e => { clearTimeout(timer); reject(e); });
        child.on('close', code => {
            clearTimeout(timer);
            try {
                resolve(JSON.parse(out));
            } catch {
                reject(new Error(`ML worker exited with code ${code}: ${(err || out).slice(-800)}`));
            }
        });
        child.stdin.end(JSON.stringify(job));
    });
}

// One job at a time; a few more may wait.
let queue = Promise.resolve();
let pending = 0;
function enqueue(fn) {
    if (pending >= MAX_QUEUED) return null;
    pending++;
    const p = queue.then(fn, fn);
    queue = p.catch(() => {}).finally(() => { pending--; });
    return p;
}

module.exports = function registerMlRoutes(app, deps) {
    const {
        msg, resolvePoolFileAccess, getUserPoolDir, readPoolMeta, writePoolMeta,
        readPoolGroups, uniquePoolName, defaultDisplayName,
    } = deps;

    async function openSheet(req, res, { fileName, sheet }) {
        const access = await resolvePoolFileAccess(req, fileName);
        if (!access) {
            res.status(404).json({ success: false, message: msg(req, 'fileNotFoundOrNoAccess') });
            return null;
        }
        const ext = path.extname(access.fullPath).toLowerCase();
        if (ext !== '.xlsx' && ext !== '.xlsm') {
            res.status(400).json({ success: false, message: msg(req, 'mlOnlyXlsx') });
            return null;
        }
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(access.fullPath);
        const sheets = workbook.worksheets.filter(ws => ws.state !== 'veryHidden').map(ws => ws.name);
        const worksheet = (sheet && workbook.getWorksheet(sheet)) || workbook.getWorksheet(sheets[0]);
        if (!worksheet) {
            res.status(404).json({ success: false, message: msg(req, 'mlSheetNotFound') });
            return null;
        }
        return { access, sheets, worksheet };
    }

    app.get('/api/ml/status', (req, res) => {
        const child = spawn(ML_PYTHON, ['-c', 'import catboost, xgboost, lightgbm, sklearn; print(catboost.__version__, xgboost.__version__, lightgbm.__version__)']);
        let out = '';
        child.stdout.on('data', d => { out += d; });
        child.on('error', () => res.json({ success: true, available: false }));
        child.on('close', code => {
            if (res.headersSent) return;
            const [catboost, xgboost, lightgbm] = out.trim().split(/\s+/);
            res.json({ success: true, available: code === 0, catboost: catboost || null, xgboost: xgboost || null, lightgbm: lightgbm || null });
        });
    });

    app.get('/api/ml/sheet-info', async (req, res) => {
        try {
            const headerRow = Math.max(1, parseInt(req.query.headerRow, 10) || 1);
            const opened = await openSheet(req, res, { fileName: req.query.fileName, sheet: req.query.sheet });
            if (!opened) return;
            const table = readSheetTable(opened.worksheet, headerRow);
            return res.json({
                success: true,
                sheets: opened.sheets,
                sheet: opened.worksheet.name,
                headerRow,
                rowCount: table.rows.length,
                columns: columnStats(table),
                preview: table.rows.slice(0, 8),
            });
        } catch (err) {
            console.error('❌ ML sheet-info 失敗:', err.message);
            return res.status(500).json({ success: false, message: err.message });
        }
    });

    app.post('/api/ml/analyze', async (req, res) => {
        const { fileName, sheet, target, features, task, models, testSize } = req.body || {};
        const headerRow = Math.max(1, parseInt(req.body && req.body.headerRow, 10) || 1);
        if (!fileName || !target || !Array.isArray(features) || features.length === 0) {
            return res.status(400).json({ success: false, message: msg(req, 'mlParamsMissing') });
        }
        try {
            const opened = await openSheet(req, res, { fileName, sheet });
            if (!opened) return;
            const table = readSheetTable(opened.worksheet, headerRow);
            const job = {
                headers: table.headers,
                rows: table.rows,
                rowNumbers: table.rowNumbers,
                target,
                features,
                task: ['regression', 'classification'].includes(task) ? task : 'auto',
                models: Array.isArray(models) ? models : ['catboost', 'xgboost', 'lightgbm'],
                testSize: Number(testSize) || 0.2,
            };
            const started = Date.now();
            const run = enqueue(() => runPython(job));
            if (!run) return res.status(429).json({ success: false, message: msg(req, 'mlBusy') });
            const result = await run;
            if (!result.success) return res.status(400).json(result);
            console.log(`🤖 ML 分析完成: ${path.basename(opened.access.fullPath)} / ${opened.worksheet.name} → ${target} (${result.task}, ${Date.now() - started}ms)`);
            return res.json({ ...result, fileName: path.basename(opened.access.fullPath), sheet: opened.worksheet.name, headerRow });
        } catch (err) {
            console.error('❌ ML 分析失敗:', err.message);
            return res.status(500).json({ success: false, message: msg(req, 'mlFailed', { error: err.message }) });
        }
    });

    // Writes the result the page already has (no re-training) to a new workbook in the
    // requester's own pool, filed in the same group as the source when it's their file.
    app.post('/api/ml/save-result', async (req, res) => {
        const { fileName, result } = req.body || {};
        if (!fileName || !result || !result.models) {
            return res.status(400).json({ success: false, message: msg(req, 'mlParamsMissing') });
        }
        try {
            const userDir = getUserPoolDir(req.user.email);
            const meta = readPoolMeta(userDir);
            const ownSource = !req.body.owner || String(req.body.owner).toLowerCase() === String(req.user.email).toLowerCase();
            const sourceName = path.basename(String(fileName));
            const sourceDisplay = (ownSource && meta[sourceName] && meta[sourceName].displayName) || defaultDisplayName(sourceName);
            const modelNames = Object.keys(result.models).filter(m => result.models[m] && !result.models[m].error);
            const label = { catboost: 'CatBoost', xgboost: 'XGBoost', lightgbm: 'LightGBM' };
            const isReg = result.task === 'regression';

            const wb = new ExcelJS.Workbook();
            const headerStyle = row => {
                row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
                row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E6F64' } };
            };

            const summary = wb.addWorksheet('Summary');
            summary.columns = [{ width: 26 }, { width: 18 }, { width: 18 }];
            summary.addRow(['ML Analysis']).font = { bold: true, size: 14 };
            [['Source file', sourceName], ['Sheet', result.sheet], ['Target', result.target],
             ['Task', result.task], ['Features', (result.features || []).join(', ')],
             ['Train rows', result.nTrain], ['Test rows', result.nTest], ['Blank-target rows', result.nUnlabeled],
             ['Created', new Date().toISOString().replace('T', ' ').slice(0, 19)]].forEach(r => summary.addRow(r));
            summary.addRow([]);
            const metricKeys = isReg ? ['r2', 'rmse', 'mae', 'mape'] : ['accuracy', 'f1', 'auc'];
            headerStyle(summary.addRow(['Metric', ...modelNames.map(m => label[m])]));
            metricKeys.forEach(k => summary.addRow([k.toUpperCase(), ...modelNames.map(m => result.models[m].metrics[k] ?? null)]));
            (result.warnings || []).forEach(w => summary.addRow(['Warning', w]));

            const imp = wb.addWorksheet('Feature Importance');
            imp.columns = [{ width: 28 }, ...modelNames.map(() => ({ width: 16 }))];
            headerStyle(imp.addRow(['Feature', ...modelNames.map(m => `${label[m]} (%)`)]));
            (result.features || []).forEach(f => imp.addRow([f, ...modelNames.map(m => {
                const hit = (result.models[m].importance || []).find(x => x.feature === f);
                return hit ? hit.importance : null;
            })]));

            const test = wb.addWorksheet('Test Predictions');
            test.columns = [{ width: 10 }, { width: 16 }, ...modelNames.map(() => ({ width: 16 }))];
            headerStyle(test.addRow(['Row', `Actual ${result.target}`, ...modelNames.map(m => label[m])]));
            (result.testPredictions || []).forEach(p => test.addRow([p.row, p.actual, ...modelNames.map(m => p[m])]));

            if ((result.forecasts || []).length) {
                const fc = wb.addWorksheet('Forecast');
                const feats = result.features || [];
                const predCols = modelNames.flatMap(m => isReg ? [label[m]] : [label[m], `${label[m]} confidence`]);
                fc.columns = [{ width: 10 }, ...feats.map(() => ({ width: 14 })), ...predCols.map(() => ({ width: 18 }))];
                headerStyle(fc.addRow(['Row', ...feats, ...predCols]));
                result.forecasts.forEach(p => fc.addRow([
                    p.row, ...feats.map(f => p.inputs ? p.inputs[f] : null),
                    ...modelNames.flatMap(m => isReg ? [p[m]] : [p[m], p[`${m}Confidence`]]),
                ]));
            }

            const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
            const displayName = `${sourceDisplay} - ML ${result.target} ${stamp}`.slice(0, 120);
            const targetName = uniquePoolName(userDir, `${defaultDisplayName(sourceName)}_ML_${stamp}.xlsx`);
            await wb.xlsx.writeFile(path.join(userDir, targetName));

            const entry = { displayName, updatedAt: new Date().toISOString() };
            const groupId = ownSource && meta[sourceName] && meta[sourceName].groupId;
            if (groupId && readPoolGroups(userDir).some(g => g.id === groupId)) entry.groupId = groupId;
            meta[targetName] = entry;
            writePoolMeta(userDir, meta);
            console.log(`💾 ML 分析結果已存入檔案池: ${targetName}`);
            return res.json({ success: true, message: msg(req, 'mlResultSaved', { name: displayName }), fileName: targetName, displayName });
        } catch (err) {
            console.error('❌ 儲存 ML 分析結果失敗:', err.message);
            return res.status(500).json({ success: false, message: err.message });
        }
    });
};
