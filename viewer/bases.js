// Read-only renderer for Obsidian "Bases" (*.base files): evaluates filters/formulas over the vault's notes and shows
// the views as a Kanban board (view type "kanban", from the community Bases-Kanban plugin) or a table/list/cards fallback.
//
// Works in the browser (window.Bases) and in Node (module.exports) so the engine can be unit-tested.
//  * Only the front matter of each note is read (first KB via a Range request), and only for notes that survive the
//    file-level filters.
//  * Everything is rendered with textContent; no HTML from notes is ever interpreted.
(function (root) {
  'use strict';
  const yaml = root.jsyaml || (typeof require === 'function' ? require('./vendor/js-yaml.min.js') : null);

  // ------------------------------------------------------------------ expression language
  // Subset of the Bases expression syntax: literals, property access (file.x, note.x, formula.x, bare x), ==, !=, <, >,
  // <=, >=, &&, ||, !, + - * / %, calls and methods (contains, startsWith, isEmpty, lower, ...), date arithmetic with "7d".
  const NEED_PROPS = Symbol('need-props');

  function tokenize(src) {
    const out = []; let i = 0;
    const ops = ['==', '!=', '>=', '<=', '&&', '||', '>', '<', '!', '+', '-', '*', '/', '%', '(', ')', '[', ']', ',', '.'];
    while (i < src.length) {
      const c = src[i];
      if (/\s/.test(c)) { i++; continue; }
      if (c === '"' || c === "'") {
        let j = i + 1, s = '';
        while (j < src.length && src[j] !== c) { if (src[j] === '\\' && j + 1 < src.length) { j++; s += ({ n: '\n', t: '\t' })[src[j]] || src[j]; } else s += src[j]; j++; }
        if (j >= src.length) throw new Error('unterminated string');
        out.push({ t: 'str', v: s }); i = j + 1; continue;
      }
      if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || '') && !out.length)) {
        const m = /^[0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?/.exec(src.slice(i)); out.push({ t: 'num', v: parseFloat(m[0]) }); i += m[0].length; continue;
      }
      if (/[A-Za-z_\u0400-\u04FF]/.test(c)) {
        const m = /^[A-Za-z_\u0400-\u04FF][A-Za-z0-9_\u0400-\u04FF-]*/.exec(src.slice(i));
        // a hyphen inside an identifier is only allowed when not followed by space/digit math, keep simple: trim trailing '-'
        let id = m[0]; while (id.endsWith('-')) id = id.slice(0, -1);
        out.push({ t: 'id', v: id }); i += id.length; continue;
      }
      const op = ops.find((o) => src.startsWith(o, i));
      if (!op) throw new Error('unexpected character "' + c + '"');
      out.push({ t: 'op', v: op }); i += op.length;
    }
    return out;
  }

  function parseExpr(src) {
    const toks = tokenize(src); let p = 0;
    const peek = () => toks[p], isOp = (v) => toks[p] && toks[p].t === 'op' && toks[p].v === v;
    const eat = (v) => { if (!isOp(v)) throw new Error('expected "' + v + '"'); p++; };
    function or() { let l = and(); while (isOp('||')) { p++; l = { k: 'or', l, r: and() }; } return l; }
    function and() { let l = cmp(); while (isOp('&&')) { p++; l = { k: 'and', l, r: cmp() }; } return l; }
    function cmp() {
      const l = add();
      for (const o of ['==', '!=', '>=', '<=', '>', '<']) if (isOp(o)) { p++; return { k: 'cmp', o, l, r: add() }; }
      return l;
    }
    function add() { let l = mul(); while (isOp('+') || isOp('-')) { const o = toks[p++].v; l = { k: 'bin', o, l, r: mul() }; } return l; }
    function mul() { let l = unary(); while (isOp('*') || isOp('/') || isOp('%')) { const o = toks[p++].v; l = { k: 'bin', o, l, r: unary() }; } return l; }
    function unary() {
      if (isOp('!')) { p++; return { k: 'not', e: unary() }; }
      if (isOp('-')) { p++; return { k: 'neg', e: unary() }; }
      return postfix();
    }
    function args() { const a = []; if (!isOp(')')) { do { a.push(or()); if (isOp(',')) p++; else break; } while (true); } eat(')'); return a; }
    function postfix() {
      let e = primary();
      for (;;) {
        if (isOp('.')) { p++; const t = toks[p++]; if (!t || t.t !== 'id') throw new Error('expected a name after "."'); e = { k: 'member', o: e, n: t.v }; }
        else if (isOp('[')) { p++; const i = or(); eat(']'); e = { k: 'index', o: e, i }; }
        else if (isOp('(')) { p++; e = { k: 'call', f: e, a: args() }; }
        else return e;
      }
    }
    function primary() {
      const t = toks[p++];
      if (!t) throw new Error('unexpected end');
      if (t.t === 'num' || t.t === 'str') return { k: 'lit', v: t.v };
      if (t.t === 'id') return t.v === 'true' ? { k: 'lit', v: true } : t.v === 'false' ? { k: 'lit', v: false } : t.v === 'null' ? { k: 'lit', v: null } : { k: 'id', n: t.v };
      if (t.t === 'op' && t.v === '(') { const e = or(); eat(')'); return e; }
      if (t.t === 'op' && t.v === '[') { const items = []; if (!isOp(']')) { do { items.push(or()); if (isOp(',')) p++; else break; } while (true); } eat(']'); return { k: 'list', items }; }
      throw new Error('unexpected "' + (t.v) + '"');
    }
    const e = or();
    if (p < toks.length) throw new Error('unexpected "' + toks[p].v + '"');
    return e;
  }

  const exprCache = new Map();
  const compile = (src) => { if (!exprCache.has(src)) exprCache.set(src, parseExpr(src)); return exprCache.get(src); };

  const isDate = (v) => v instanceof Date;
  const isEmptyVal = (v) => v == null || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !isDate(v) && !v.__file && !Object.keys(v).length);
  const truthy = (v) => !(v == null || v === false || v === 0 || v === '' || (Array.isArray(v) && !v.length));
  const num = (v) => (isDate(v) ? v.getTime() : typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && !isNaN(+v) ? +v : NaN);
  const DUR = { y: 365 * 864e5, M: 30 * 864e5, w: 7 * 864e5, d: 864e5, h: 36e5, m: 6e4, s: 1e3 };
  const duration = (s) => { if (typeof s !== 'string') return null; const re = /(\d+(?:\.\d+)?)\s*(years?|y|months?|M|weeks?|w|days?|d|hours?|h|minutes?|m|seconds?|s)\b/g; let ms = 0, any = false, m;
    while ((m = re.exec(s))) { any = true; ms += parseFloat(m[1]) * DUR[m[2][0] === 'M' || m[2].startsWith('mo') ? 'M' : m[2][0] === 'm' ? 'm' : m[2][0]]; } return any ? ms : null; };
  const toDate = (v) => (isDate(v) ? v : typeof v === 'string' || typeof v === 'number' ? (isNaN(new Date(v)) ? null : new Date(v)) : null);

  function looseEq(a, b) {
    if (isDate(a) || isDate(b)) { const x = toDate(a), y = toDate(b); return !!(x && y && x.getTime() === y.getTime()); }
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => looseEq(v, b[i]));
    if (a == null || b == null) return a == b;
    return a === b || (typeof a !== typeof b && String(a) === String(b));
  }
  function compare(o, a, b) {
    if (o === '==') return looseEq(a, b);
    if (o === '!=') return !looseEq(a, b);
    let x, y;
    if (isDate(a) || isDate(b)) { x = (toDate(a) || { getTime: () => NaN }).getTime(); y = (toDate(b) || { getTime: () => NaN }).getTime(); }
    else if (typeof a === 'string' && typeof b === 'string') { x = a; y = b; }
    else { x = num(a); y = num(b); }
    if (typeof x === 'number' && isNaN(x)) return false;
    if (typeof y === 'number' && isNaN(y)) return false;
    return o === '<' ? x < y : o === '>' ? x > y : o === '<=' ? x <= y : x >= y;
  }

  const normFolder = (f) => String(f).replace(/^\/+|\/+$/g, '');
  const tagsOf = (props) => {
    const t = props && (props.tags ?? props.tag); const out = [];
    for (const x of (Array.isArray(t) ? t : typeof t === 'string' ? t.split(/[\s,]+/) : [])) if (x) out.push(String(x).replace(/^#/, ''));
    return out;
  };
  const link = (path, label) => ({ __link: true, path, label });

  function fileProp(rec, name, ctx) {
    switch (name) {
      case 'name': return rec.name + (rec.ext && rec.ext !== 'md' ? '.' + rec.ext : '');
      case 'basename': return rec.name;
      case 'ext': return rec.ext;
      case 'path': return rec.path;
      case 'folder': return rec.folder;
      case 'size': return rec.size;
      case 'mtime': return rec.mtime;
      case 'ctime': return rec.ctime || rec.mtime;
      case 'tags': if (!rec.props) throw NEED_PROPS; return tagsOf(rec.props);
      case 'properties': if (!rec.props) throw NEED_PROPS; return rec.props;
      case 'links': case 'embeds': case 'backlinks': return [];
      default: return undefined;
    }
  }

  // ctx: { file: rec, formulas: {name: exprString}, now: Date, warn(msg) }
  function evaluate(node, ctx) {
    const ev = (n) => evaluate(n, ctx);
    switch (node.k) {
      case 'lit': return node.v;
      case 'list': return node.items.map(ev);
      case 'or': { const l = ev(node.l); return truthy(l) ? l : ev(node.r); }       // short-circuit: cheap file.* checks first
      case 'and': { const l = ev(node.l); return truthy(l) ? ev(node.r) : l; }
      case 'not': return !truthy(ev(node.e));
      case 'neg': return -num(ev(node.e));
      case 'cmp': return compare(node.o, ev(node.l), ev(node.r));
      case 'bin': {
        const a = ev(node.l), b = ev(node.r);
        if (node.o === '+' && (typeof a === 'string' || typeof b === 'string') && !duration(b)) return String(a ?? '') + String(b ?? '');
        if (isDate(a) && (node.o === '+' || node.o === '-') && typeof b === 'string') { const d = duration(b); if (d == null) return null; return new Date(a.getTime() + (node.o === '+' ? d : -d)); }
        if (isDate(a) && isDate(b) && node.o === '-') return a.getTime() - b.getTime();
        const x = num(a), y = num(b);
        return node.o === '+' ? x + y : node.o === '-' ? x - y : node.o === '*' ? x * y : node.o === '/' ? x / y : x % y;
      }
      case 'id': return resolveId(node.n, ctx);
      case 'index': { const o = ev(node.o), i = ev(node.i); return member(o, i, ctx); }
      case 'member': return member(ev(node.o), node.n, ctx);
      case 'call': return call(node, ctx);
      default: throw new Error('unsupported expression');
    }
  }

  const ROOTS = { file: { __root: 'file' }, note: { __root: 'note' }, formula: { __root: 'formula' } };
  function resolveId(name, ctx) {
    if (ROOTS[name]) return ROOTS[name];
    if (name === 'this') return { __root: 'this' };
    return noteProp(ctx.file, name);
  }
  function noteProp(rec, name) {
    if (!rec.props) throw NEED_PROPS;
    const v = rec.props[name];
    return v === undefined ? null : v;
  }
  function member(o, name, ctx) {
    if (o && o.__root === 'file') { const v = fileProp(ctx.file, name, ctx); return v === undefined ? { __method: name, __self: o } : v; }
    if (o && o.__root === 'note') return noteProp(ctx.file, String(name));
    if (o && o.__root === 'formula') return formula(String(name), ctx);
    if (o && o.__method) return null;
    if (o == null) return null;
    if (name === 'length' && (typeof o === 'string' || Array.isArray(o))) return o.length;
    if (Array.isArray(o) && typeof name === 'number') return o[name] ?? null;
    if (isDate(o)) return ({ year: o.getFullYear(), month: o.getMonth() + 1, day: o.getDate(), hour: o.getHours(), minute: o.getMinutes() })[name] ?? { __method: name, __self: o };
    if (typeof o === 'object' && !o.__link && Object.prototype.hasOwnProperty.call(o, name)) return o[name];
    return { __method: name, __self: o };                                  // resolved when called, e.g. text.contains("x")
  }
  function formula(name, ctx) {
    const src = ctx.formulas && ctx.formulas[name];
    if (src == null) { ctx.warn && ctx.warn('unknown formula "' + name + '"'); return null; }
    if ((ctx.stack = ctx.stack || []).includes(name)) { ctx.warn && ctx.warn('formula "' + name + '" refers to itself'); return null; }
    ctx.stack.push(name);
    try { return evaluate(compile(String(src)), ctx); } finally { ctx.stack.pop(); }
  }

  function call(node, ctx) {
    const args = node.a.map((x) => evaluate(x, ctx));
    // global functions: now(), today(), date(x), if(c, a, b), number(x), min/max, list(x), link(path, label)
    if (node.f.k === 'id') {
      const fn = node.f.n;
      switch (fn) {
        case 'now': return ctx.now;
        case 'today': { const d = new Date(ctx.now); d.setHours(0, 0, 0, 0); return d; }
        case 'date': return toDate(args[0]);
        case 'if': return truthy(args[0]) ? args[1] : (args.length > 2 ? args[2] : null);
        case 'number': { const n = num(args[0]); return isNaN(n) ? null : n; }
        case 'min': return Math.min(...args.map(num));
        case 'max': return Math.max(...args.map(num));
        case 'list': return Array.isArray(args[0]) ? args[0] : [args[0]];
        case 'link': return link(String(args[0]), args[1] != null ? String(args[1]) : String(args[0]));
        default: throw new Error('unknown function ' + fn + '()');
      }
    }
    // methods: obj.method(args)
    const target = node.f.k === 'member' ? evaluate(node.f.o, ctx) : null;
    const name = node.f.k === 'member' ? node.f.n : null;
    if (!name) throw new Error('not callable');
    if (target && target.__root === 'file') return fileMethod(ctx.file, name, args);
    return method(target, name, args);
  }

  function fileMethod(rec, name, args) {
    switch (name) {
      case 'inFolder': { const f = normFolder(args[0]); return rec.folder === f || rec.folder.startsWith(f + '/') || f === ''; }
      case 'hasTag': { if (!rec.props) throw NEED_PROPS; const tags = tagsOf(rec.props); return args.some((a) => { const t = String(a).replace(/^#/, ''); return tags.some((x) => x === t || x.startsWith(t + '/')); }); }
      case 'hasProperty': { if (!rec.props) throw NEED_PROPS; return Object.prototype.hasOwnProperty.call(rec.props, String(args[0])); }
      case 'hasLink': return false;
      case 'asLink': return link(rec.path, args[0] != null ? String(args[0]) : rec.name);
      default: throw new Error('unknown method file.' + name + '()');
    }
  }
  function method(v, name, args) {
    const s = () => (v == null ? '' : String(v));
    switch (name) {
      case 'isEmpty': return isEmptyVal(v);
      case 'isTruthy': return truthy(v);
      case 'toString': return s();
      case 'contains':
        if (Array.isArray(v)) return v.some((x) => looseEq(x, args[0]));
        return v != null && s().includes(String(args[0]));
      case 'containsAny': return Array.isArray(v) ? v.some((x) => args.flat().some((a) => looseEq(x, a))) : args.flat().some((a) => s().includes(String(a)));
      case 'containsAll': return Array.isArray(v) ? args.flat().every((a) => v.some((x) => looseEq(x, a))) : args.flat().every((a) => s().includes(String(a)));
      case 'startsWith': return s().startsWith(String(args[0]));
      case 'endsWith': return s().endsWith(String(args[0]));
      case 'lower': return s().toLowerCase();
      case 'upper': return s().toUpperCase();
      case 'trim': return s().trim();
      case 'replace': return s().split(String(args[0])).join(String(args[1]));
      case 'split': return s().split(String(args[0]));
      case 'slice': return Array.isArray(v) ? v.slice(args[0], args[1]) : s().slice(args[0], args[1]);
      case 'join': return Array.isArray(v) ? v.join(args[0] != null ? String(args[0]) : ',') : s();
      case 'round': return Math.round(num(v) * Math.pow(10, args[0] || 0)) / Math.pow(10, args[0] || 0);
      case 'floor': return Math.floor(num(v)); case 'ceil': return Math.ceil(num(v)); case 'abs': return Math.abs(num(v));
      case 'date': return isDate(v) ? new Date(v.getFullYear(), v.getMonth(), v.getDate()) : toDate(v);
      case 'format': return isDate(v) ? fmtDate(v, String(args[0] || 'YYYY-MM-DD')) : s();
      case 'toFixed': return num(v).toFixed(args[0] || 0);
      default: throw new Error('unknown method .' + name + '()');
    }
  }
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  function fmtDate(d, f) {
    return f.replace(/YYYY|MM|DD|HH|mm|ss/g, (t) => ({ YYYY: d.getFullYear(), MM: pad(d.getMonth() + 1), DD: pad(d.getDate()), HH: pad(d.getHours()), mm: pad(d.getMinutes()), ss: pad(d.getSeconds()) })[t]);
  }

  // ------------------------------------------------------------------ filters, files, views
  // A filter is a string expression, or { and|or|not: [filters] }.
  function evalFilter(f, ctx) {
    if (f == null) return true;
    if (typeof f === 'string') return truthy(evaluate(compile(f), ctx));
    if (Array.isArray(f)) return f.every((x) => evalFilter(x, ctx));
    if (f.and) return f.and.every((x) => evalFilter(x, ctx));            // every/some short-circuit => cheap checks first
    if (f.or) return f.or.some((x) => evalFilter(x, ctx));
    if (f.not) return !f.not.some((x) => evalFilter(x, ctx));
    throw new Error('unsupported filter');
  }

  // Run fn(ctx); whenever it needs the note's properties, load them (async) and retry.
  async function withProps(rec, loadProps, fn) {
    for (let i = 0; i < 3; i++) {
      try { return fn(); } catch (e) { if (e === NEED_PROPS) { await loadProps(rec); continue; } throw e; }
    }
    return fn();
  }

  async function pool(items, n, worker) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const it = items[i++]; await worker(it); } }));
  }

  function parseBase(text) {
    const doc = yaml.load(text) || {};
    if (typeof doc !== 'object') throw new Error('not a base file');
    return { filters: doc.filters, formulas: doc.formulas || {}, properties: doc.properties || {}, views: Array.isArray(doc.views) ? doc.views : [] };
  }

  // Which note rows does this view show? files: [{path,name,ext,folder,size,mtime,props|null}]
  async function selectRows(base, view, files, opts) {
    const warnings = new Set();
    const warn = (m) => warnings.add(m);
    const now = opts.now || new Date();
    const rows = [];
    await pool(files, 12, async (rec) => {
      const ctx = { file: rec, formulas: base.formulas, now, warn };
      let ok = false;
      try {
        ok = await withProps(rec, opts.loadProps, () => evalFilter(base.filters, ctx) && evalFilter(view.filters, ctx));
      } catch (e) { if (e && e.message) warn('filter: ' + e.message); }
      if (ok) rows.push(rec);
    });
    // everything shown needs properties
    await pool(rows, 12, async (rec) => { if (!rec.props) await opts.loadProps(rec); });
    return { rows, warnings: [...warnings], now };
  }

  const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  // Property ids: "file.folder", "note.status", "status", "formula.x"
  function getProp(base, rec, prop, now, warn) {
    const p = String(prop);
    const ctx = { file: rec, formulas: base.formulas, now, warn };
    try {
      if (p.startsWith('file.')) return fileProp(rec, p.slice(5), ctx) ?? null;
      if (p.startsWith('note.')) return noteProp(rec, p.slice(5));
      if (p.startsWith('formula.')) return formula(p.slice(8), ctx);
      return noteProp(rec, p);
    } catch (e) { if (e === NEED_PROPS) return null; warn && warn('"' + prop + '": ' + e.message); return null; }
  }

  function display(v) {
    if (v == null) return '';
    if (isDate(v)) return v.getHours() || v.getMinutes() ? fmtDate(v, 'YYYY-MM-DD HH:mm') : fmtDate(v, 'YYYY-MM-DD');
    if (Array.isArray(v)) return v.map(display).filter(Boolean).join(', ');
    if (v && v.__link) return v.label;
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v).replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a, b) => b || a);
  }

  function labelOf(base, prop) {
    const cfg = base.properties && base.properties[prop];
    if (cfg && cfg.displayName) return cfg.displayName;
    return String(prop).replace(/^(note|file|formula)\./, '');
  }

  function parseJsonMap(s) { if (s && typeof s === 'object') return s; try { return JSON.parse(s); } catch { return {}; } }

  function sortRows(rows, view, base, now, warn) {
    const keys = (view.sort || []).map((s) => ({ prop: s.property, dir: String(s.direction || 'ASC').toUpperCase() === 'DESC' ? -1 : 1 }));
    if (!keys.length) keys.push({ prop: 'file.name', dir: 1 });
    return rows.slice().sort((a, b) => {
      for (const k of keys) {
        const x = getProp(base, a, k.prop, now, warn), y = getProp(base, b, k.prop, now, warn);
        if (x == null && y == null) continue; if (x == null) return 1; if (y == null) return -1;          // empty values last
        const c = isDate(x) && isDate(y) ? x - y : typeof x === 'number' && typeof y === 'number' ? x - y : natural.compare(display(x), display(y));
        if (c) return c * k.dir;
      }
      return 0;
    });
  }

  // -> { columns: [{ key, label, rows }], warnings }
  function groupKanban(base, view, rows, now, warn) {
    const gb = view.groupBy || { property: 'file.folder' };
    const prop = typeof gb === 'string' ? gb : gb.property;
    const dir = String(gb.direction || 'ASC').toUpperCase() === 'DESC' ? -1 : 1;
    const NONE = '\u0000none';
    const sorted = sortRows(rows, view, base, now, warn);
    const buckets = new Map();
    for (const r of sorted) {
      let v = getProp(base, r, prop, now, warn);
      const vals = Array.isArray(v) ? (v.length ? v : [null]) : [v];
      for (const x of vals) { const k = isEmptyVal(x) ? NONE : display(x); if (!buckets.has(k)) buckets.set(k, []); buckets.get(k).push(r); }
    }
    let order = Array.isArray(view.groupOrder) ? view.groupOrder.map(String) : null;
    const colOrder = parseJsonMap(view.columnOrder);
    const forProp = (m) => m[prop] || m['note.' + String(prop).replace(/^note\./, '')] || m[String(prop).replace(/^note\./, '')];
    if (!order && forProp(colOrder)) order = forProp(colOrder).map(String);
    const keys = [...buckets.keys()];
    const known = order ? order.filter((k) => view.hideEmptyColumns ? buckets.has(k) : true) : [];
    const rest = keys.filter((k) => !(order || []).includes(k)).sort((a, b) => (a === NONE ? 1 : b === NONE ? -1 : natural.compare(a, b) * dir));
    const collapsed = new Set((forProp(parseJsonMap(view.collapsedColumns)) || []).map(String));
    const all = [...known, ...rest].filter((k) => !(view.hideEmptyColumns && !(buckets.get(k) || []).length));
    return {
      prop, collapsedSeed: collapsed,
      columns: all.map((k) => ({ key: k === NONE ? '' : k, none: k === NONE, rows: buckets.get(k) || [] })),
    };
  }

  // ------------------------------------------------------------------ front matter
  function parseFrontMatter(text) {
    if (!/^---\r?\n/.test(text)) return { props: {}, complete: true };
    const m = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(text.slice(3));
    if (!m) return { props: null, complete: false };                           // closing --- not seen yet
    const body = text.slice(text.indexOf('\n') + 1, 3 + m.index);
    try { const v = yaml.load(body); return { props: v && typeof v === 'object' && !Array.isArray(v) ? v : {}, complete: true }; }
    catch { return { props: {}, complete: true, error: true }; }
  }

  // ------------------------------------------------------------------ moving cards
  // Which grouping can be changed by dragging a card?  file.folder -> move the file; a plain note property -> edit its value.
  function movableProp(prop) {
    const p = String(prop || '');
    if (p === 'file.folder') return { kind: 'folder' };
    const key = p.replace(/^note\./, '');
    if (/^(file|formula)\./.test(p) || !/^[A-Za-z_][\w-]*$/.test(key)) return null;
    return { kind: 'prop', key };
  }

  const YAML_WORDS = new Set(['true', 'false', 'yes', 'no', 'on', 'off', 'null', '~', 'y', 'n']);
  function yamlScalar(v) {                                   // a string value, quoted only when plain YAML would change its meaning
    const t = String(v);
    if (/^[A-Za-z_\u0400-\u04FF][\w\u0400-\u04FF .\/-]*$/.test(t) && !/\s$/.test(t) && !YAML_WORDS.has(t.toLowerCase())) return t;
    return JSON.stringify(t);
  }

  // Set (or, with value === null, empty) one top-level scalar property in a note's front matter, touching nothing else.
  // Throws when the property holds a list/map/multi-line value (we will not guess how to rewrite those).
  function setFrontMatterValue(text, key, value) {
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    const line = value == null ? key + ':' : key + ': ' + yamlScalar(value);
    const open = /^---[ \t]*\r?\n/.exec(text);
    if (!open) return '---' + nl + line + nl + '---' + nl + nl + text;
    const rest = text.slice(open[0].length);
    const close = /(^|\r?\n)---[ \t]*(\r?\n|$)/.exec(rest);
    if (!close) throw new Error('front matter is not closed');
    const fmEnd = close.index + (close[1] ? close[1].length : 0);          // offset of the closing --- line
    const fm = rest.slice(0, close.index);                                  // front matter body without its last newline
    const lines = fm === '' ? [] : fm.split(/\r?\n/);
    const re = new RegExp('^' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':(.*)$');
    const i = lines.findIndex((l) => re.test(l));
    if (i >= 0) {
      const cur = re.exec(lines[i])[1].trim();
      const next = lines[i + 1];
      if (/^[|>\[{&*!]/.test(cur) || (next !== undefined && /^[ \t]+\S|^- /.test(next)) || (cur === '' && next !== undefined && /^[ \t]*- /.test(next))) {
        throw new Error('"' + key + '" is a list or multi-line value; edit it in the note');
      }
      lines[i] = line;
    } else lines.push(line);
    return open[0] + lines.join(nl) + (fm === '' && !lines.length ? '' : nl) + rest.slice(fmEnd);
  }

  // ------------------------------------------------------------------ rendering (browser only)
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  function cardFields(base, view) {
    const order = (view.order && view.order.length ? view.order : ['file.name']).map(String);
    const title = order.find((p) => p === 'file.name') || 'file.name';
    return { title, fields: order.filter((p) => p !== title) };
  }

  function renderCard(base, view, rec, hooks, now, warn) {
    const { fields } = cardFields(base, view);
    const card = el('div', 'bk-card');
    const a = el('a', 'bk-title', rec.name); a.href = hooks.href(rec.path); a.title = rec.path; card.append(a);
    for (const f of fields) {
      const text = display(getProp(base, rec, f, now, warn));
      if (!text) continue;
      const row = el('div', 'bk-field'); row.append(el('span', 'bk-label', labelOf(base, f)), el('span', 'bk-value', text)); card.append(row);
    }
    return card;
  }

  function renderKanban(host, base, view, sel, hooks) {
    const warnings = new Set(sel.warnings); const warn = (m) => warnings.add(m);
    const g = groupKanban(base, view, sel.rows, sel.now, warn);
    const mover = hooks.moveCard ? movableProp(g.prop) : null;
    const board = el('div', 'bk-board');
    const width = Number(view.columnWidth) || 280;
    const BATCH = 150;                                       // big columns render in batches to keep the page responsive
    const ctrls = [];
    let drag = null;                                         // { rec, from, card }

    const refreshCol = (c) => {
      c.count.textContent = String(c.rows.length);
      c.more.textContent = 'Show more (' + (c.rows.length - c.shown) + ' left)'; c.more.hidden = c.shown >= c.rows.length;
      c.empty.hidden = c.rows.length > 0;
    };

    function makeCard(rec, c) {
      const card = renderCard(base, view, rec, hooks, sel.now, warn);
      if (mover) {
        card.draggable = true;
        card.addEventListener('dragstart', (e) => {
          drag = { rec, from: c.ref.cur(rec), card };
          card.classList.add('dragging'); board.classList.add('dragging-any');
          e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', rec.path);
        });
        card.addEventListener('dragend', () => { card.classList.remove('dragging'); board.classList.remove('dragging-any'); ctrls.forEach((x) => x.el.classList.remove('bk-drop')); drag = null; });
      }
      return card;
    }

    for (const col of g.columns) {
      const c = { key: col.key, none: col.none, rows: col.rows.slice(), shown: 0, cards: new Map() };
      c.ref = { cur: (rec) => ctrls.find((x) => x.rows.includes(rec)) };
      c.el = el('section', 'bk-col'); c.el.style.width = width + 'px'; c.el.style.minWidth = width + 'px';
      const head = el('header', 'bk-head');
      const label = col.none ? 'No value' : (g.prop === 'file.folder' ? col.key.split('/').pop() : col.key);
      const title = el('span', 'bk-col-title', label); title.title = col.none ? '' : col.key;
      c.count = el('span', 'bk-count', '0');
      head.append(title, c.count);
      c.body = el('div', 'bk-cards');
      c.empty = el('div', 'bk-empty', mover ? 'Drop cards here' : 'Empty');
      c.more = el('button', 'bk-more'); c.more.type = 'button';
      c.showMore = () => {
        for (const r of c.rows.slice(c.shown, c.shown + BATCH)) { const card = makeCard(r, c); c.cards.set(r, card); c.body.insertBefore(card, c.more); }
        c.shown = Math.min(c.rows.length, c.shown + BATCH); refreshCol(c);
      };
      c.more.addEventListener('click', c.showMore);
      c.body.append(c.empty, c.more); c.showMore();
      head.addEventListener('click', () => c.el.classList.toggle('collapsed'));
      if (g.collapsedSeed.has(col.key)) c.el.classList.add('collapsed');
      c.el.append(head, c.body); board.append(c.el); ctrls.push(c);

      if (mover) {
        const droppable = () => drag && drag.from !== c && !(mover.kind === 'folder' && c.none);
        c.el.addEventListener('dragover', (e) => { if (droppable()) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; c.el.classList.add('bk-drop'); } });
        c.el.addEventListener('dragleave', (e) => { if (!c.el.contains(e.relatedTarget)) c.el.classList.remove('bk-drop'); });
        c.el.addEventListener('drop', async (e) => {
          c.el.classList.remove('bk-drop');
          if (!droppable()) return;
          e.preventDefault();
          const { rec, from, card } = drag;
          card.classList.add('pending');
          try {
            const res = await hooks.moveCard({ rec, prop: g.prop, kind: mover.kind, key: mover.key, toKey: c.key, none: c.none, fromKey: from.key });
            // success: update the record and move the card between the columns
            from.rows.splice(from.rows.indexOf(rec), 1); from.cards.delete(rec);
            if (res && res.path) { rec.path = res.path; rec.folder = res.path.includes('/') ? res.path.slice(0, res.path.lastIndexOf('/')) : ''; }
            if (res && res.props) rec.props = res.props;
            const a = card.querySelector('a.bk-title'); a.href = hooks.href(rec.path); a.title = rec.path;
            from.shown = Math.max(0, from.shown - 1);
            c.rows.unshift(rec); c.cards.set(rec, card); c.shown += 1;
            c.body.insertBefore(card, c.body.children[1]);                      // right after the placeholder, i.e. at the top
            refreshCol(from); refreshCol(c);
            hooks.notify && hooks.notify('Moved "' + rec.name + '" to ' + (c.none ? 'No value' : label), '');
          } catch (err) {
            hooks.notify && hooks.notify('Could not move "' + rec.name + '": ' + (err && err.message || err), 'error');
          } finally { card.classList.remove('pending'); }
        });
      }
    }
    host.append(board);
    return [...warnings].concat(mover ? [] : []);
  }

  function renderTable(host, base, view, sel, hooks) {
    const warnings = new Set(sel.warnings); const warn = (m) => warnings.add(m);
    const cols = (view.order && view.order.length ? view.order : ['file.name']).map(String);
    const rows = sortRows(sel.rows, view, base, sel.now, warn).slice(0, view.limit || undefined);
    const t = el('table', 'bk-table'), thead = el('thead'), hr = el('tr');
    for (const c of cols) hr.append(el('th', null, labelOf(base, c)));
    thead.append(hr); t.append(thead);
    const tb = el('tbody');
    for (const r of rows) {
      const tr = el('tr');
      for (const c of cols) {
        const td = el('td');
        const text = display(getProp(base, r, c, sel.now, warn));
        if (c === 'file.name') { const a = el('a', null, r.name); a.href = hooks.href(r.path); td.append(a); } else td.textContent = text;
        tr.append(td);
      }
      tb.append(tr);
    }
    t.append(tb); host.append(el('div', 'bk-tablewrap')); host.lastChild.append(t);
    return [...warnings];
  }

  // hooks: { listFiles(): Promise<rec[]>, loadProps(rec): Promise, href(path): string, refresh(): void }
  async function render(container, text, hooks) {
    container.replaceChildren();
    let base;
    try { base = parseBase(text); } catch (e) { container.append(el('p', 'muted', 'Could not read this base: ' + e.message)); return; }
    if (!base.views.length) { container.append(el('p', 'muted', 'This base has no views.')); return; }
    const head = el('div', 'bk-views'); const body = el('div', 'bk-body'); container.append(head, body);
    const files = await hooks.listFiles();
    let active = 0;
    const refresh = el('button', 'bk-refresh', '↻ Refresh'); refresh.type = 'button'; refresh.title = 'Re-read the notes'; refresh.addEventListener('click', () => hooks.refresh());

    async function show(i) {
      active = i; body.replaceChildren(el('p', 'muted', 'Loading ' + files.length + ' files…'));
      [...head.querySelectorAll('button.bk-tab')].forEach((b, j) => b.classList.toggle('active', j === i));
      const view = base.views[i];
      const sel = await selectRows(base, view, files, { loadProps: hooks.loadProps });
      if (active !== i) return;                                                  // user switched view meanwhile
      body.replaceChildren();
      const type = String(view.type || 'table');
      const info = el('div', 'bk-info muted', sel.rows.length + ' note' + (sel.rows.length === 1 ? '' : 's') + (hooks.moveCard && type === 'kanban' && movableProp(((view.groupBy || {}).property) || 'file.folder') ? ' · drag cards between columns to move them' : ' · read-only'));
      const wrap = el('div', 'bk-wrap');
      let warns = [];
      if (type === 'kanban') warns = renderKanban(wrap, base, view, sel, hooks);
      else { if (!['table', 'list', 'cards'].includes(type)) warns.push('view type "' + type + '" is not supported here; showing a table'); warns = warns.concat(renderTable(wrap, base, view, sel, hooks)); }
      body.append(info, wrap);
      if (warns.length) { const w = el('div', 'bk-warn'); w.textContent = 'Some expressions could not be evaluated: ' + [...new Set(warns)].slice(0, 4).join('; '); body.insertBefore(w, info); }
    }
    base.views.forEach((v, i) => { const b = el('button', 'bk-tab', v.name || ('View ' + (i + 1))); b.type = 'button'; b.addEventListener('click', () => show(i)); head.append(b); });
    head.append(el('span', 'spacer'), refresh);
    await show(0);
  }

  const api = { movableProp, setFrontMatterValue, parseBase, parseFrontMatter, compile, evaluate, evalFilter, selectRows, groupKanban, sortRows, display, getProp, render, withProps, NEED_PROPS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Bases = api;
})(typeof window !== 'undefined' ? window : globalThis);
