// Array-expression support for SUMPRODUCT in the Syncfusion spreadsheet.
//
// Syncfusion's calc engine has no array evaluation: it evaluates the innermost
// function call first and collapses it to a single value, and its SUMPRODUCT
// only accepts plain ranges. So an Excel idiom like
//   =SUMPRODUCT((LEFT('2026'!$A$2:$A$400,6)=$B41)*'2026'!$E$2:$E$400)
// ends up as #NAME?/#VALUE!.
//
// Fix: wrap Parser.parseFormula. When a SUMPRODUCT call contains anything other
// than plain ranges, its arguments are compiled here into a small AST and the
// call is rewritten (only in the engine's internal parsed text, never in the
// cell's stored formula) to
//   GWARRSUMPRODUCT(<templateId>, <ref1>, <ref2>, ...)
// a custom function that receives the referenced ranges/cells from the engine
// (so dependency tracking and recalculation keep working) and evaluates the
// expression with Excel-style array broadcasting.
import { Parser } from '@syncfusion/ej2-spreadsheet';

const FN_NAME = 'GWARRSUMPRODUCT';

// ---------------------------------------------------------------- values ----
class Err {
  readonly e: string;
  constructor(e: string) { this.e = e; }
}
type Val = number | string | boolean | null | Err;
interface Arr { r: number; c: number; v: Val[] }

const E_VALUE = () => new Err('#VALUE!');
const E_NA = () => new Err('#N/A');
const E_DIV0 = () => new Err('#DIV/0!');

const scalar = (v: Val): Arr => ({ r: 1, c: 1, v: [v] });

function toNum(v: Val): number | Err {
  if (v instanceof Err) return v;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === null) return 0;
  const s = v.trim();
  if (s !== '' && !isNaN(Number(s))) return Number(s);
  return E_VALUE();
}

function toStr(v: Val): string | Err {
  if (v instanceof Err) return v;
  if (v === null) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return String(v);
}

function toBool(v: Val): boolean | Err {
  if (v instanceof Err) return v;
  if (typeof v === 'boolean') return v;
  if (v === null) return false;
  if (typeof v === 'number') return v !== 0;
  const u = v.trim().toUpperCase();
  if (u === 'TRUE') return true;
  if (u === 'FALSE') return false;
  const n = toNum(v);
  return n instanceof Err ? n : n !== 0;
}

const numLike = (v: Val): v is number | string =>
  typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v.trim())));

// Lenient Excel comparison. The engine hands us cell values as text, so a code
// typed as text and the same code typed as a number can't be told apart —
// numeric-looking values on both sides are compared as numbers.
function compare(a: Val, b: Val): number | Err {
  if (a instanceof Err) return a;
  if (b instanceof Err) return b;
  if (a === null) a = typeof b === 'string' ? '' : typeof b === 'boolean' ? false : 0;
  if (b === null) b = typeof a === 'string' ? '' : typeof a === 'boolean' ? false : 0;
  if (typeof a === 'boolean' || typeof b === 'boolean') {
    if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
    return typeof a === 'boolean' ? 1 : -1; // booleans sort after everything
  }
  if (numLike(a) && numLike(b)) return Number(a) - Number(b);
  if (typeof a === 'number') return -1; // numbers sort before text
  if (typeof b === 'number') return 1;
  const x = a.toLowerCase(), y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

// Excel-style broadcasting of N arrays to a common shape.
function broadcast(arrs: Arr[], f: (...vals: Val[]) => Val): Arr {
  let r = 1, c = 1;
  for (const a of arrs) { r = Math.max(r, a.r); c = Math.max(c, a.c); }
  const v: Val[] = new Array(r * c);
  for (let i = 0; i < r; i++) {
    for (let j = 0; j < c; j++) {
      const vals: Val[] = [];
      let bad = false;
      for (const a of arrs) {
        const ii = a.r === 1 ? 0 : i, jj = a.c === 1 ? 0 : j;
        if (ii >= a.r || jj >= a.c) { bad = true; break; }
        vals.push(a.v[ii * a.c + jj]);
      }
      v[i * c + j] = bad ? E_NA() : f(...vals);
    }
  }
  return { r, c, v };
}

// Excel date serial (1900 system) -> JS UTC date.
const serialToDate = (n: number) => new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 86400000);

// ------------------------------------------------------------------- AST ----
type Node =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'bool'; v: boolean }
  | { t: 'ref'; i: number }
  | { t: 'neg'; a: Node }
  | { t: 'pct'; a: Node }
  | { t: 'bin'; op: string; a: Node; b: Node }
  | { t: 'call'; name: string; args: Node[] };

type ElemFn = (...v: Val[]) => Val;
const elementwise: Record<string, { min: number; max: number; f: ElemFn }> = {
  LEFT: { min: 1, max: 2, f: (s, n = 1) => {
    const str = toStr(s); const k = toNum(n);
    if (str instanceof Err) return str; if (k instanceof Err) return k;
    return k < 0 ? E_VALUE() : str.slice(0, Math.floor(k));
  } },
  RIGHT: { min: 1, max: 2, f: (s, n = 1) => {
    const str = toStr(s); const k = toNum(n);
    if (str instanceof Err) return str; if (k instanceof Err) return k;
    if (k < 0) return E_VALUE();
    return Math.floor(k) === 0 ? '' : str.slice(-Math.floor(k));
  } },
  MID: { min: 3, max: 3, f: (s, p, n) => {
    const str = toStr(s); const a = toNum(p); const k = toNum(n);
    if (str instanceof Err) return str; if (a instanceof Err) return a; if (k instanceof Err) return k;
    if (a < 1 || k < 0) return E_VALUE();
    return str.substr(Math.floor(a) - 1, Math.floor(k));
  } },
  LEN: { min: 1, max: 1, f: (s) => { const str = toStr(s); return str instanceof Err ? str : str.length; } },
  TRIM: { min: 1, max: 1, f: (s) => { const str = toStr(s); return str instanceof Err ? str : str.trim().replace(/ +/g, ' '); } },
  UPPER: { min: 1, max: 1, f: (s) => { const str = toStr(s); return str instanceof Err ? str : str.toUpperCase(); } },
  LOWER: { min: 1, max: 1, f: (s) => { const str = toStr(s); return str instanceof Err ? str : str.toLowerCase(); } },
  VALUE: { min: 1, max: 1, f: (s) => toNum(typeof s === 'boolean' ? String(s) : s) },
  N: { min: 1, max: 1, f: (v) => (v instanceof Err ? v : typeof v === 'number' ? v : typeof v === 'boolean' ? Number(v) : 0) },
  EXACT: { min: 2, max: 2, f: (a, b) => {
    const x = toStr(a), y = toStr(b);
    if (x instanceof Err) return x; if (y instanceof Err) return y; return x === y;
  } },
  FIND: { min: 2, max: 3, f: (needle, hay, start = 1) => {
    const n = toStr(needle), h = toStr(hay), s = toNum(start);
    if (n instanceof Err) return n; if (h instanceof Err) return h; if (s instanceof Err) return s;
    const i = h.indexOf(n, Math.floor(s) - 1); return i < 0 ? E_VALUE() : i + 1;
  } },
  SEARCH: { min: 2, max: 3, f: (needle, hay, start = 1) => {
    const n = toStr(needle), h = toStr(hay), s = toNum(start);
    if (n instanceof Err) return n; if (h instanceof Err) return h; if (s instanceof Err) return s;
    const i = h.toLowerCase().indexOf(n.toLowerCase(), Math.floor(s) - 1); return i < 0 ? E_VALUE() : i + 1;
  } },
  ISNUMBER: { min: 1, max: 1, f: (v) => typeof v === 'number' },
  ISTEXT: { min: 1, max: 1, f: (v) => typeof v === 'string' },
  ISBLANK: { min: 1, max: 1, f: (v) => v === null },
  ISERROR: { min: 1, max: 1, f: (v) => v instanceof Err },
  ISNA: { min: 1, max: 1, f: (v) => v instanceof Err && v.e === '#N/A' },
  NOT: { min: 1, max: 1, f: (v) => { const b = toBool(v); return b instanceof Err ? b : !b; } },
  ABS: { min: 1, max: 1, f: (v) => { const n = toNum(v); return n instanceof Err ? n : Math.abs(n); } },
  INT: { min: 1, max: 1, f: (v) => { const n = toNum(v); return n instanceof Err ? n : Math.floor(n); } },
  ROUND: { min: 2, max: 2, f: (v, d) => {
    const n = toNum(v), k = toNum(d);
    if (n instanceof Err) return n; if (k instanceof Err) return k;
    const m = Math.pow(10, Math.floor(k)); return Math.sign(n) * Math.round(Math.abs(n) * m) / m;
  } },
  YEAR: { min: 1, max: 1, f: (v) => { const n = toNum(v); return n instanceof Err ? n : serialToDate(n).getUTCFullYear(); } },
  MONTH: { min: 1, max: 1, f: (v) => { const n = toNum(v); return n instanceof Err ? n : serialToDate(n).getUTCMonth() + 1; } },
  DAY: { min: 1, max: 1, f: (v) => { const n = toNum(v); return n instanceof Err ? n : serialToDate(n).getUTCDate(); } },
  IF: { min: 2, max: 3, f: (cond, a, b = false) => { const c = toBool(cond); return c instanceof Err ? c : c ? a : b; } },
  IFERROR: { min: 2, max: 2, f: (v, alt) => (v instanceof Err ? alt : v) },
};

// Aggregates collapse their (array) arguments to one value.
const aggregates: Record<string, (vals: Val[]) => Val> = {
  SUM: (vals) => { let s = 0; for (const v of vals) { if (v instanceof Err) return v; if (typeof v === 'number') s += v; } return s; },
  MIN: (vals) => { const n: number[] = []; for (const v of vals) { if (v instanceof Err) return v; if (typeof v === 'number') n.push(v); } return n.length ? Math.min(...n) : 0; },
  MAX: (vals) => { const n: number[] = []; for (const v of vals) { if (v instanceof Err) return v; if (typeof v === 'number') n.push(v); } return n.length ? Math.max(...n) : 0; },
  COUNT: (vals) => vals.filter((v) => typeof v === 'number').length,
  COUNTA: (vals) => vals.filter((v) => v !== null).length,
  AVERAGE: (vals) => {
    let s = 0, k = 0;
    for (const v of vals) { if (v instanceof Err) return v; if (typeof v === 'number') { s += v; k++; } }
    return k ? s / k : E_DIV0();
  },
  AND: (vals) => { for (const v of vals) { const b = toBool(v); if (b instanceof Err) return b; if (!b) return false; } return true; },
  OR: (vals) => { for (const v of vals) { const b = toBool(v); if (b instanceof Err) return b; if (b) return true; } return false; },
};

// ------------------------------------------------------- tokenizer/parser ----
// Optional sheet prefix ('My Sheet'! or Sheet2!) + A1 / A1:B9 / A:A / 1:1.
const SHEET = "(?:'(?:[^']|'')+'!|[A-Za-z_\\u0080-\\uffff][\\w.\\u0080-\\uffff]*!)?";
const CELL = '\\$?[A-Za-z]{1,3}\\$?\\d+';
const REF_RE = new RegExp(
  `^${SHEET}(?:${CELL}(?::${CELL})?|\\$?[A-Za-z]{1,3}:\\$?[A-Za-z]{1,3}|\\$?\\d+:\\$?\\d+)(?![\\w(!])`,
);

interface Compiled { nodes: Node[] } // one node per SUMPRODUCT argument
class CompileError extends Error {}

function compileArgs(text: string, sep: string, refs: string[]): Node[] {
  let pos = 0;
  const peekRe = (re: RegExp) => re.exec(text.slice(pos));
  const ws = () => { while (pos < text.length && /\s/.test(text[pos])) pos++; };
  const eat = (s: string) => { ws(); if (text.startsWith(s, pos)) { pos += s.length; return true; } return false; };

  const primary = (): Node => {
    ws();
    if (pos >= text.length) throw new CompileError('eof');
    const ch = text[pos];
    if (ch === '(') {
      pos++;
      const n = expr();
      if (!eat(')')) throw new CompileError(')');
      return n;
    }
    if (ch === '"') {
      let s = ''; pos++;
      for (;;) {
        if (pos >= text.length) throw new CompileError('str');
        if (text[pos] === '"') { if (text[pos + 1] === '"') { s += '"'; pos += 2; continue; } pos++; break; }
        s += text[pos++];
      }
      return { t: 'str', v: s };
    }
    let m = peekRe(/^(\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/);
    if (m && !/^\d+:/.test(text.slice(pos))) { pos += m[0].length; return { t: 'num', v: Number(m[0]) }; }
    m = peekRe(REF_RE);
    if (m) {
      pos += m[0].length;
      refs.push(m[0]);
      return { t: 'ref', i: refs.length - 1 };
    }
    m = peekRe(/^([A-Za-z][A-Za-z0-9.]*)\s*\(/);
    if (m) {
      const name = m[1].toUpperCase();
      pos += m[0].length;
      const args: Node[] = [];
      ws();
      if (!eat(')')) {
        for (;;) {
          args.push(expr());
          if (eat(')')) break;
          if (!eat(sep)) throw new CompileError('sep');
        }
      }
      const spec = elementwise[name];
      if (spec) {
        if (args.length < spec.min || args.length > spec.max) throw new CompileError('arity ' + name);
      } else if (name === 'ROW' || name === 'COLUMN') {
        if (args.length !== 1 || args[0].t !== 'ref') throw new CompileError(name);
      } else if (!aggregates[name]) {
        throw new CompileError('unsupported ' + name);
      }
      return { t: 'call', name, args };
    }
    m = peekRe(/^(TRUE|FALSE)(?![\w(])/i);
    if (m) { pos += m[0].length; return { t: 'bool', v: m[0].toUpperCase() === 'TRUE' }; }
    throw new CompileError('unexpected ' + text.slice(pos, pos + 10));
  };
  const postfix = (): Node => { let n = primary(); while (eat('%')) n = { t: 'pct', a: n }; return n; };
  const unary = (): Node => {
    if (eat('-')) return { t: 'neg', a: unary() };
    if (eat('+')) return unary();
    return postfix();
  };
  const pow = (): Node => { let n = unary(); while (eat('^')) n = { t: 'bin', op: '^', a: n, b: unary() }; return n; };
  const mul = (): Node => {
    let n = pow();
    for (;;) {
      if (eat('*')) n = { t: 'bin', op: '*', a: n, b: pow() };
      else if (eat('/')) n = { t: 'bin', op: '/', a: n, b: pow() };
      else return n;
    }
  };
  const add = (): Node => {
    let n = mul();
    for (;;) {
      if (eat('+')) n = { t: 'bin', op: '+', a: n, b: mul() };
      else if (eat('-')) n = { t: 'bin', op: '-', a: n, b: mul() };
      else return n;
    }
  };
  const concat = (): Node => { let n = add(); while (eat('&')) n = { t: 'bin', op: '&', a: n, b: add() }; return n; };
  const expr = (): Node => {
    let n = concat();
    for (;;) {
      const op = ['<>', '<=', '>=', '=', '<', '>'].find((o) => eat(o));
      if (!op) return n;
      n = { t: 'bin', op, a: n, b: concat() };
    }
  };

  const nodes: Node[] = [];
  for (;;) {
    nodes.push(expr());
    ws();
    if (pos >= text.length) break;
    if (!eat(sep)) throw new CompileError('trailing ' + text.slice(pos));
  }
  return nodes;
}

// ------------------------------------------------------------ evaluation ----
interface RefVal { arr: Arr; row0: number; col0: number }

function evalNode(n: Node, refs: RefVal[]): Arr {
  switch (n.t) {
    case 'num': return scalar(n.v);
    case 'str': return scalar(n.v);
    case 'bool': return scalar(n.v);
    case 'ref': return refs[n.i].arr;
    case 'neg': return broadcast([evalNode(n.a, refs)], (v) => { const x = toNum(v); return x instanceof Err ? x : -x; });
    case 'pct': return broadcast([evalNode(n.a, refs)], (v) => { const x = toNum(v); return x instanceof Err ? x : x / 100; });
    case 'bin': {
      const a = evalNode(n.a, refs), b = evalNode(n.b, refs);
      if (n.op === '&') {
        return broadcast([a, b], (x, y) => { const s = toStr(x), t = toStr(y); return s instanceof Err ? s : t instanceof Err ? t : s + t; });
      }
      if (['=', '<>', '<', '>', '<=', '>='].includes(n.op)) {
        return broadcast([a, b], (x, y) => {
          const c = compare(x, y);
          if (c instanceof Err) return c;
          switch (n.op) {
            case '=': return c === 0; case '<>': return c !== 0;
            case '<': return c < 0; case '>': return c > 0;
            case '<=': return c <= 0; default: return c >= 0;
          }
        });
      }
      return broadcast([a, b], (x, y) => {
        const p = toNum(x), q = toNum(y);
        if (p instanceof Err) return p; if (q instanceof Err) return q;
        switch (n.op) {
          case '+': return p + q; case '-': return p - q; case '*': return p * q;
          case '/': return q === 0 ? E_DIV0() : p / q;
          default: return Math.pow(p, q);
        }
      });
    }
    case 'call': {
      if (n.name === 'ROW' || n.name === 'COLUMN') {
        const ref = refs[(n.args[0] as { t: 'ref'; i: number }).i];
        if (n.name === 'ROW') {
          return { r: ref.arr.r, c: 1, v: Array.from({ length: ref.arr.r }, (_, i) => ref.row0 + i) };
        }
        return { r: 1, c: ref.arr.c, v: Array.from({ length: ref.arr.c }, (_, j) => ref.col0 + j) };
      }
      const args = n.args.map((a) => evalNode(a, refs));
      const agg = aggregates[n.name];
      if (agg) return scalar(agg(args.flatMap((a) => a.v)));
      return broadcast(args, elementwise[n.name].f);
    }
  }
}

function sumproduct(arrs: Arr[]): Val {
  const { r, c } = arrs[0];
  if (arrs.some((a) => a.r !== r || a.c !== c)) return E_VALUE();
  let sum = 0;
  for (let k = 0; k < r * c; k++) {
    let prod = 1;
    for (const a of arrs) {
      const v = a.v[k];
      if (v instanceof Err) return v;
      prod *= typeof v === 'number' ? v : 0;
    }
    sum += prod;
  }
  return sum;
}

// -------------------------------------------------- engine integration ----
// Minimal view of Syncfusion's Calculate instance (internal API).
interface CalcLike {
  getParseArgumentSeparator(): string;
  getCellCollection(range: string): string[];
  getValueFromArg(arg: string): string;
  getErrorStrings(): string[];
  isCellReference(arg: string): boolean;
  colIndex(ref: string): number;
  rowIndex(ref: string): number;
  getLibraryFormulas(): Map<string, unknown>;
  defineFunction(name: string, handler: (...args: string[]) => unknown, description?: string): void;
}

const templates: Compiled[] = [];
const templateIds = new Map<string, number>();

function toVal(calc: CalcLike, raw: unknown): Val {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number' || typeof raw === 'boolean') return raw;
  const s = String(raw);
  if (s === '') return null;
  if (calc.getErrorStrings().includes(s)) return new Err(s);
  // Only canonical numbers become numbers, so text codes like "00123" stay text.
  if (s.trim() !== '' && String(Number(s)) === s) return Number(s);
  return s;
}

function stripSheet(ref: string): string {
  const i = ref.lastIndexOf('!');
  return i >= 0 ? ref.slice(i + 1) : ref;
}

function makeHandler(calc: CalcLike) {
  return (...args: unknown[]): number | string => {
    try {
      const tpl = templates[Number(args[0])];
      if (!tpl) return '#NAME?';
      const refs: RefVal[] = args.slice(1).map((raw) => {
        const s = typeof raw === 'string' ? raw : '';
        if (s.includes(':') && calc.isCellReference(s)) {
          const cells = calc.getCellCollection(s);
          const [a, b] = stripSheet(s).split(':');
          const c1 = calc.colIndex(a), c2 = calc.colIndex(b);
          const r1 = calc.rowIndex(a), r2 = calc.rowIndex(b);
          const cols = Math.abs(c2 - c1) + 1;
          return {
            arr: { r: Math.max(1, Math.round(cells.length / cols)), c: cols, v: cells.map((ref) => toVal(calc, calc.getValueFromArg(ref))) },
            row0: Math.min(r1, r2),
            col0: Math.min(c1, c2),
          };
        }
        return { arr: scalar(toVal(calc, raw)), row0: 0, col0: 0 };
      });
      const result = sumproduct(tpl.nodes.map((n) => evalNode(n, refs)));
      return result instanceof Err ? result.e : (result as number);
    } catch {
      return '#VALUE!';
    }
  };
}

// Index of the ')' matching the '(' at `open`, skipping string literals.
function matchParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') { i++; while (i < s.length && s[i] !== '"') i++; continue; }
    if (ch === "'") { i++; while (i < s.length && s[i] !== "'") i++; continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

function rewrite(formula: string, calc: CalcLike): string {
  if (!/SUMPRODUCT\s*\(/i.test(formula)) return formula;
  const sep = calc.getParseArgumentSeparator();
  let out = '';
  let i = 0;
  const re = /(^|[^\w.])SUMPRODUCT\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(formula))) {
    const start = m.index + m[1].length;
    const open = m.index + m[0].length - 1;
    // Skip matches inside string literals.
    const before = formula.slice(0, start);
    if ((before.match(/"/g) || []).length % 2 === 1) continue;
    const close = matchParen(formula, open);
    if (close < 0) break;
    const inner = formula.slice(open + 1, close);
    const refs: string[] = [];
    let nodes: Node[];
    try {
      nodes = compileArgs(inner, sep, refs);
    } catch {
      re.lastIndex = open + 1; // leave this call to Syncfusion
      continue;
    }
    // Plain-range-only SUMPRODUCT works natively; leave it alone.
    if (nodes.every((n) => n.t === 'ref' && refs[n.i].includes(':'))) {
      re.lastIndex = close + 1;
      continue;
    }
    const key = sep + inner;
    let id = templateIds.get(key);
    if (id === undefined) {
      id = templates.length;
      templates.push({ nodes });
      templateIds.set(key, id);
    }
    out += formula.slice(i, start) + `${FN_NAME}(${[String(id), ...refs].join(sep)})`;
    i = close + 1;
    re.lastIndex = close + 1;
  }
  return out + formula.slice(i);
}

let installed = false;

export function installSumproductArraySupport(): void {
  if (installed) return;
  installed = true;
  const proto = Parser.prototype as unknown as {
    parseFormula: (this: { parent: CalcLike }, formula: string, fKey?: string) => string;
  };
  const original = proto.parseFormula;
  proto.parseFormula = function (formula: string, fKey?: string) {
    const calc = this.parent;
    if (typeof formula === 'string' && calc && /SUMPRODUCT/i.test(formula)) {
      try {
        if (!calc.getLibraryFormulas().has(FN_NAME)) {
          calc.defineFunction(FN_NAME, makeHandler(calc), 'Internal: array-aware SUMPRODUCT');
        }
        formula = rewrite(formula, calc);
      } catch {
        // fall through to Syncfusion's own handling
      }
    }
    return original.call(this, formula, fKey);
  };
}

installSumproductArraySupport();
