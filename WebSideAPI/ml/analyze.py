#!/usr/bin/env python3
"""
CatBoost / XGBoost / LightGBM analysis worker for WebSideAPI (/api/ml/analyze).

Reads one JSON job from stdin, writes one JSON result to stdout:

  in : { headers, rows, rowNumbers, target, features, task, models, testSize }
  out: { success, task, target, features, nTrain, nTest, nUnlabeled, classes?,
         models: { catboost?: {...}, xgboost?: {...}, lightgbm?: {...} }, testPredictions, forecasts, warnings }

Rows whose target cell is blank are not used for training: they are predicted
("forecasts") by models refit on every labelled row.
"""
import json
import math
import sys
import time
import warnings as pywarnings

pywarnings.filterwarnings('ignore')

import numpy as np
import pandas as pd
from sklearn.model_selection import train_test_split
from sklearn.metrics import (
    accuracy_score, f1_score, mean_absolute_error, mean_squared_error,
    r2_score, roc_auc_score, confusion_matrix,
)

MIN_LABELLED_ROWS = 20
MAX_PREDICTION_ROWS = 500
MODEL_NAMES = ('catboost', 'xgboost', 'lightgbm')


def fail(message):
    json.dump({'success': False, 'message': message}, sys.stdout, ensure_ascii=False)
    sys.exit(0)


def clean(v):
    if v is None:
        return None
    if isinstance(v, (np.floating, float)):
        f = float(v)
        return None if math.isnan(f) or math.isinf(f) else round(f, 6)
    if isinstance(v, np.integer):
        return int(v)
    if isinstance(v, np.bool_):
        return bool(v)
    return v


def blank_to_nan(series):
    return series.map(lambda v: np.nan if v is None or (isinstance(v, str) and v.strip() == '') else v)


def numeric_or_none(series):
    """Numeric version of the column when ≥ 90 % of its non-blank values parse as numbers."""
    non_null = series.dropna()
    if non_null.empty:
        return None
    converted = pd.to_numeric(non_null, errors='coerce')
    if converted.notna().mean() >= 0.9:
        return pd.to_numeric(series, errors='coerce')
    return None


def main():
    job = json.load(sys.stdin)
    headers = job.get('headers') or []
    rows = job.get('rows') or []
    row_numbers = job.get('rowNumbers') or list(range(2, len(rows) + 2))
    target = job.get('target')
    features = [f for f in (job.get('features') or []) if f != target]
    task = job.get('task') or 'auto'
    models = [m for m in (job.get('models') or list(MODEL_NAMES)) if m in MODEL_NAMES]
    test_size = float(job.get('testSize') or 0.2)
    test_size = min(max(test_size, 0.1), 0.5)
    warnings = []

    if not rows:
        fail('No data rows found under the header row.')
    if target not in headers:
        fail(f'Target column "{target}" not found.')
    features = [f for f in features if f in headers]
    if not features:
        fail('Select at least one feature column.')
    if not models:
        fail('Select at least one model (CatBoost / XGBoost / LightGBM).')

    df = pd.DataFrame(rows, columns=headers)
    df['__row__'] = row_numbers[:len(df)]
    for col in [target] + features:
        df[col] = blank_to_nan(df[col])

    # ---- feature typing -------------------------------------------------
    numeric_features, cat_features = [], []
    for col in features:
        num = numeric_or_none(df[col])
        if num is not None:
            df[col] = num
            numeric_features.append(col)
        else:
            df[col] = df[col].map(lambda v: 'NA' if pd.isna(v) else str(v))
            cat_features.append(col)
    dropped = [c for c in numeric_features if df[c].notna().sum() == 0]
    if dropped:
        warnings.append(f'Ignored empty columns: {", ".join(dropped)}')
        numeric_features = [c for c in numeric_features if c not in dropped]
    features = [c for c in features if c not in dropped]
    if not features:
        fail('All selected feature columns are empty.')

    # ---- task detection --------------------------------------------------
    target_num = numeric_or_none(df[target])
    labelled_mask = df[target].notna()
    if task == 'auto':
        if target_num is not None and target_num[labelled_mask].nunique() > 10:
            task = 'regression'
        else:
            task = 'classification'
    if task == 'regression':
        if target_num is None:
            fail(f'Target "{target}" is not numeric, so it cannot be used for regression. Choose classification.')
        df[target] = target_num
        labelled_mask = df[target].notna()
    else:
        df[target] = df[target].map(lambda v: v if pd.isna(v) else (
            str(int(v)) if isinstance(v, float) and v.is_integer() else str(v)))

    labelled = df[labelled_mask].copy()
    unlabelled = df[~labelled_mask].copy()

    classes = None
    if task == 'classification':
        counts = labelled[target].value_counts()
        rare = counts[counts < 2].index.tolist()
        if rare:
            warnings.append(f'Dropped classes with fewer than 2 rows: {", ".join(map(str, rare))}')
            labelled = labelled[~labelled[target].isin(rare)]
        classes = sorted(labelled[target].unique().tolist(), key=str)
        if len(classes) < 2:
            fail('Classification needs at least 2 different target values.')
        if len(classes) > 50:
            fail(f'Target has {len(classes)} classes; that is too many for classification. Try regression.')

    if len(labelled) < MIN_LABELLED_ROWS:
        fail(f'Need at least {MIN_LABELLED_ROWS} rows with a target value (found {len(labelled)}).')

    # Categories fixed over the whole sheet so train/test/forecast agree.
    cat_levels = {c: sorted(df[c].unique().tolist(), key=str) for c in cat_features}

    def matrix_for_catboost(frame):
        return frame[features].copy()

    # XGBoost and LightGBM both take pandas "category" columns natively.
    def matrix_for_xgboost(frame):
        x = frame[features].copy()
        for c in cat_features:
            x[c] = pd.Categorical(x[c], categories=cat_levels[c])
        return x

    class_index = {c: i for i, c in enumerate(classes)} if classes else None

    def encode_y(series):
        return series.map(class_index).astype(int) if classes else series.astype(float)

    stratify = labelled[target] if task == 'classification' else None
    try:
        train, test = train_test_split(labelled, test_size=test_size, random_state=42, stratify=stratify)
    except ValueError:
        train, test = train_test_split(labelled, test_size=test_size, random_state=42)
    if task == 'classification' and train[target].nunique() < len(classes):
        fail('The training split is missing some classes; add more rows or lower the test size.')

    def build(name):
        n_train = len(train)
        if name == 'catboost':
            from catboost import CatBoostClassifier, CatBoostRegressor
            params = dict(iterations=400, depth=6, learning_rate=0.05, random_seed=42,
                          verbose=0, allow_writing_files=False, thread_count=1)
            if task == 'regression':
                return CatBoostRegressor(**params)
            return CatBoostClassifier(**params)
        if name == 'lightgbm':
            from lightgbm import LGBMClassifier, LGBMRegressor
            params = dict(n_estimators=400, learning_rate=0.05, num_leaves=31 if n_train > 200 else 15,
                          min_child_samples=max(5, min(20, n_train // 20)), subsample=0.9, subsample_freq=1,
                          colsample_bytree=0.9, random_state=42, n_jobs=1, verbose=-1)
            if task == 'regression':
                return LGBMRegressor(**params)
            return LGBMClassifier(**params)
        from xgboost import XGBClassifier, XGBRegressor
        params = dict(n_estimators=400, max_depth=6 if n_train > 200 else 4, learning_rate=0.05,
                      subsample=0.9, colsample_bytree=0.9, tree_method='hist',
                      enable_categorical=True, random_state=42, n_jobs=1)
        if task == 'regression':
            return XGBRegressor(**params)
        if len(classes) > 2:
            return XGBClassifier(objective='multi:softprob', num_class=len(classes), **params)
        return XGBClassifier(objective='binary:logistic', **params)

    def fit(name, model, frame):
        y = encode_y(frame[target])
        if name == 'catboost':
            model.fit(matrix_for_catboost(frame), y, cat_features=cat_features)
        else:
            model.fit(matrix_for_xgboost(frame), y)
        return model

    def predict(name, model, frame):
        x = matrix_for_catboost(frame) if name == 'catboost' else matrix_for_xgboost(frame)
        if task == 'regression':
            return np.asarray(model.predict(x), dtype=float).ravel(), None
        proba = np.asarray(model.predict_proba(x), dtype=float)
        return proba.argmax(axis=1), proba

    results = {}
    test_preds = {}
    for name in models:
        started = time.time()
        try:
            model = fit(name, build(name), train)
        except Exception as exc:  # report per model, keep the other one
            results[name] = {'error': str(exc)}
            continue
        pred, proba = predict(name, model, test)
        metrics = {}
        if task == 'regression':
            actual = test[target].astype(float).to_numpy()
            metrics['r2'] = clean(r2_score(actual, pred))
            metrics['rmse'] = clean(math.sqrt(mean_squared_error(actual, pred)))
            metrics['mae'] = clean(mean_absolute_error(actual, pred))
            nz = actual != 0
            metrics['mape'] = clean(float(np.mean(np.abs((actual[nz] - pred[nz]) / actual[nz]))) * 100) if nz.any() else None
            test_preds[name] = [clean(v) for v in pred]
        else:
            actual = encode_y(test[target]).to_numpy()
            metrics['accuracy'] = clean(accuracy_score(actual, pred))
            metrics['f1'] = clean(f1_score(actual, pred, average='binary' if len(classes) == 2 else 'macro'))
            try:
                if len(classes) == 2:
                    metrics['auc'] = clean(roc_auc_score(actual, proba[:, 1]))
                else:
                    metrics['auc'] = clean(roc_auc_score(actual, proba, multi_class='ovr', labels=list(range(len(classes)))))
            except ValueError:
                metrics['auc'] = None
            metrics['confusion'] = confusion_matrix(actual, pred, labels=list(range(len(classes)))).tolist()
            test_preds[name] = [classes[int(i)] for i in pred]

        if name == 'catboost':
            raw_importance = model.get_feature_importance()
        elif name == 'lightgbm':  # gain, not split counts, so it is comparable to the others
            raw_importance = model.booster_.feature_importance(importance_type='gain')
        else:
            raw_importance = model.feature_importances_
        total = float(np.sum(raw_importance)) or 1.0
        importance = sorted(
            ({'feature': f, 'importance': clean(float(v) / total * 100)} for f, v in zip(features, raw_importance)),
            key=lambda d: -(d['importance'] or 0),
        )
        results[name] = {
            'metrics': metrics,
            'importance': importance,
            'trainSeconds': round(time.time() - started, 2),
            '_model': model,
        }

    ok_models = [m for m in models if 'error' not in results.get(m, {'error': 1})]
    if not ok_models:
        fail('; '.join(f'{m}: {results[m]["error"]}' for m in models))

    # ---- test-set predictions (actual vs predicted) ---------------------------
    test_rows = []
    for i, (_, row) in enumerate(test.iterrows()):
        if i >= MAX_PREDICTION_ROWS:
            break
        entry = {'row': int(row['__row__']), 'actual': clean(row[target])}
        for m in ok_models:
            entry[m] = test_preds[m][i]
        test_rows.append(entry)

    # ---- forecasts for rows with a blank target (refit on all labelled rows) --
    forecasts = []
    if len(unlabelled):
        if len(unlabelled) > MAX_PREDICTION_ROWS:
            warnings.append(f'Only the first {MAX_PREDICTION_ROWS} blank-target rows were predicted.')
            unlabelled = unlabelled.head(MAX_PREDICTION_ROWS)
        forecast_cols = {}
        for m in ok_models:
            try:
                full = fit(m, build(m), labelled)
            except Exception as exc:
                warnings.append(f'{m} refit failed, used the train-split model: {exc}')
                full = results[m]['_model']
            pred, proba = predict(m, full, unlabelled)
            if task == 'regression':
                forecast_cols[m] = ([clean(v) for v in pred], None)
            else:
                forecast_cols[m] = ([classes[int(i)] for i in pred],
                                    [clean(float(p.max())) for p in proba])
        for i, (_, row) in enumerate(unlabelled.iterrows()):
            entry = {'row': int(row['__row__']),
                     'inputs': {f: clean(row[f]) for f in features}}
            for m in ok_models:
                values, conf = forecast_cols[m]
                entry[m] = values[i]
                if conf is not None:
                    entry[f'{m}Confidence'] = conf[i]
            forecasts.append(entry)

    for m in ok_models:
        results[m].pop('_model', None)

    json.dump({
        'success': True,
        'task': task,
        'target': target,
        'features': features,
        'numericFeatures': numeric_features,
        'categoricalFeatures': cat_features,
        'classes': classes,
        'nTrain': int(len(train)),
        'nTest': int(len(test)),
        'nUnlabeled': int((~labelled_mask).sum()),
        'models': results,
        'testPredictions': test_rows,
        'forecasts': forecasts,
        'warnings': warnings,
    }, sys.stdout, ensure_ascii=False)


if __name__ == '__main__':
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # never leave Node with non-JSON output
        fail(f'Analysis failed: {exc}')
