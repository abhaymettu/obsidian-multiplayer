// AINV-07 `search_grep`: a Thompson-NFA matcher (state-set simulation, no backtracking), so time is linear in
// line length times pattern size, with a 250 ms wall budget on top. Backreferences and lookaround are refused.
import { err } from "./errors.js";

type Test = (cp: number) => boolean;
type Node =
  | { t: "char"; test: Test } | { t: "cat"; xs: Node[] } | { t: "alt"; xs: Node[] }
  | { t: "rep"; x: Node; min: number; max: number } | { t: "bol" } | { t: "eol" } | { t: "empty" };
type Ins = { op: "char"; test: Test } | { op: "split"; a: number; b: number } | { op: "jmp"; a: number } | { op: "bol" } | { op: "eol" } | { op: "match" };

const MAX_REP = 100, MAX_PROG = 20000;
const isDigit = (c: number) => c >= 48 && c <= 57;
const isWord = (c: number) => isDigit(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isSpace = (c: number) => c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0x2028 || c === 0x2029 || c === 0xfeff;

function parse(src: string, icase: boolean): Node {
  const cps = Array.from(src);
  let i = 0;
  const fold = (c: number) => (icase ? String.fromCodePoint(c).toLowerCase().codePointAt(0)! : c);
  const lit = (c: number): Test => { const f = fold(c); return (x) => fold(x) === f; };
  const esc = (ch: string): Test | number => {
    switch (ch) {
      case "d": return isDigit; case "D": return (c) => !isDigit(c);
      case "w": return isWord; case "W": return (c) => !isWord(c);
      case "s": return isSpace; case "S": return (c) => !isSpace(c);
      case "n": return 10; case "t": return 9; case "r": return 13;
      default:
        if (/[1-9]/.test(ch)) throw err("USAGE", "backreferences are not supported");
        if (/[a-zA-Z]/.test(ch) && !"bB".includes(ch)) throw err("USAGE", `unsupported escape \\${ch}`);
        if (ch === "b" || ch === "B") throw err("USAGE", "word boundaries are not supported");
        return ch.codePointAt(0)!;
    }
  };
  const alt = (): Node => {
    const xs = [cat()];
    while (cps[i] === "|") { i++; xs.push(cat()); }
    return xs.length === 1 ? xs[0] : { t: "alt", xs };
  };
  const cat = (): Node => {
    const xs: Node[] = [];
    while (i < cps.length && cps[i] !== "|" && cps[i] !== ")") xs.push(rep());
    return xs.length === 0 ? { t: "empty" } : xs.length === 1 ? xs[0] : { t: "cat", xs };
  };
  const rep = (): Node => {
    let x = atom();
    for (;;) {
      const c = cps[i];
      let min = -1, max = -1;
      if (c === "*") { min = 0; max = Infinity; i++; }
      else if (c === "+") { min = 1; max = Infinity; i++; }
      else if (c === "?") { min = 0; max = 1; i++; }
      else if (c === "{") {
        const m = /^\{(\d+)(,(\d*))?\}/.exec(cps.slice(i).join(""));
        if (!m) break;
        min = +m[1]; max = m[2] ? (m[3] === "" ? Infinity : +m[3]) : min; i += Array.from(m[0]).length;
        if (min > MAX_REP || (max !== Infinity && max > MAX_REP) || max < min) throw err("USAGE", "repeat count over 100");
      } else break;
      if (cps[i] === "?") i++;    // lazy marker: same language for a boolean line match
      x = { t: "rep", x, min, max };
    }
    return x;
  };
  const atom = (): Node => {
    const c = cps[i++];
    if (c === undefined) throw err("USAGE", "pattern ends early");
    if (c === "(") {
      if (cps[i] === "?") {
        if (cps[i + 1] === ":") i += 2;
        else throw err("USAGE", "lookaround and named groups are not supported");
      }
      const x = alt();
      if (cps[i++] !== ")") throw err("USAGE", "missing )");
      return x;
    }
    if (c === "^") return { t: "bol" };
    if (c === "$") return { t: "eol" };
    if (c === ".") return { t: "char", test: (x) => x !== 10 };
    if (c === "\\") { const e = esc(cps[i++] ?? ""); return { t: "char", test: typeof e === "number" ? lit(e) : e }; }
    if (c === "[") {
      let neg = false; if (cps[i] === "^") { neg = true; i++; }
      const parts: Test[] = [];
      let first = true;
      while (i < cps.length && (cps[i] !== "]" || first)) {
        first = false;
        let a: number | Test;
        if (cps[i] === "\\") { i++; a = esc(cps[i++] ?? ""); } else a = cps[i++].codePointAt(0)!;
        if (typeof a === "number" && cps[i] === "-" && cps[i + 1] !== undefined && cps[i + 1] !== "]") {
          i++;
          let b: number | Test;
          if (cps[i] === "\\") { i++; b = esc(cps[i++] ?? ""); } else b = cps[i++].codePointAt(0)!;
          if (typeof b !== "number") throw err("USAGE", "bad class range");
          const lo = a, hi = b;
          parts.push(icase ? (x) => { const l = fold(x), u = String.fromCodePoint(x).toUpperCase().codePointAt(0)!; return (x >= lo && x <= hi) || (l >= lo && l <= hi) || (u >= lo && u <= hi); } : (x) => x >= lo && x <= hi);
        } else parts.push(typeof a === "number" ? lit(a) : a);
      }
      if (cps[i++] !== "]") throw err("USAGE", "missing ]");
      return { t: "char", test: neg ? (x) => !parts.some((p) => p(x)) : (x) => parts.some((p) => p(x)) };
    }
    if (c === "*" || c === "+" || c === "?" || c === ")") throw err("USAGE", `nothing to repeat at ${c}`);
    return { t: "char", test: lit(c.codePointAt(0)!) };
  };
  const n = alt();
  if (i < cps.length) throw err("USAGE", "unbalanced )");
  return n;
}

function compile(n: Node): Ins[] {
  const p: Ins[] = [];
  const emit = (x: Node) => {
    if (p.length > MAX_PROG) throw err("USAGE", "pattern too large");
    switch (x.t) {
      case "char": p.push({ op: "char", test: x.test }); break;
      case "bol": p.push({ op: "bol" }); break;
      case "eol": p.push({ op: "eol" }); break;
      case "empty": break;
      case "cat": for (const y of x.xs) emit(y); break;
      case "alt": {
        const jumps: number[] = [];
        for (let k = 0; k < x.xs.length; k++) {
          if (k < x.xs.length - 1) {
            const s = p.length; p.push({ op: "split", a: s + 1, b: -1 });
            emit(x.xs[k]); jumps.push(p.length); p.push({ op: "jmp", a: -1 });
            (p[s] as { b: number }).b = p.length;
          } else emit(x.xs[k]);
        }
        for (const j of jumps) (p[j] as { a: number }).a = p.length;
        break;
      }
      case "rep": {
        for (let k = 0; k < x.min; k++) emit(x.x);
        if (x.max === Infinity) {
          const s = p.length; p.push({ op: "split", a: s + 1, b: -1 });
          emit(x.x); p.push({ op: "jmp", a: s });
          (p[s] as { b: number }).b = p.length;
        } else {
          const fix: number[] = [];
          for (let k = x.min; k < x.max; k++) { fix.push(p.length); p.push({ op: "split", a: p.length + 1, b: -1 }); emit(x.x); }
          for (const f of fix) (p[f] as { b: number }).b = p.length;
        }
        break;
      }
    }
  };
  emit(n); p.push({ op: "match" });
  return p;
}

export interface Matcher { test(line: string): boolean }
export function compileMatcher(pattern: string, o: { regex?: boolean; icase?: boolean; v8?: boolean } = {}): Matcher {
  if (o.v8) { const re = new RegExp(o.regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), o.icase ? "iu" : "u"); return { test: (l) => re.test(l) }; }
  if (!o.regex) {
    const needle = o.icase ? pattern.toLowerCase() : pattern;
    return { test: (l) => (o.icase ? l.toLowerCase() : l).includes(needle) };
  }
  const prog = compile(parse(pattern, !!o.icase));
  const n = prog.length;
  return {
    test(line: string): boolean {
      const cps = Array.from(line);
      let cl: number[] = [], nl: number[] = [];
      let gen = 1;
      const mark = new Int32Array(n);
      const add = (list: number[], pc: number, pos: number, stack: number[]): boolean => {
        stack.push(pc);
        while (stack.length) {
          const q = stack.pop()!;
          if (mark[q] === gen) continue;
          mark[q] = gen;
          const ins = prog[q];
          if (ins.op === "match") return true;
          if (ins.op === "jmp") stack.push(ins.a);
          else if (ins.op === "split") { stack.push(ins.b); stack.push(ins.a); }
          else if (ins.op === "bol") { if (pos === 0) stack.push(q + 1); }
          else if (ins.op === "eol") { if (pos === cps.length) stack.push(q + 1); }
          else list.push(q);
        }
        return false;
      };
      const st: number[] = [];
      for (let pos = 0; pos <= cps.length; pos++) {
        if (add(cl, 0, pos, st)) return true;
        if (pos === cps.length) break;
        const c = cps[pos].codePointAt(0)!;
        gen++;
        nl = [];
        for (const q of cl) { const ins = prog[q] as { op: "char"; test: Test }; if (ins.test(c) && add(nl, q + 1, pos + 1, st)) return true; }
        [cl, nl] = [nl, cl];
      }
      return false;
    },
  };
}

export interface GrepHit { path: string; line: number; text: string; context?: { before: string[]; after: string[] } }
export interface GrepResult { matches: GrepHit[]; truncated?: "max" | "budget" }

/** Search text files. Budget 250 ms wall, `max` <= 2000 hits, context <= 10 lines (4.3). */
export function grepFiles(files: Iterable<{ path: string; text: string }>, pattern: string, o: { regex?: boolean; icase?: boolean; context?: number; max?: number; budgetMs?: number; v8?: boolean; now?: () => number } = {}): GrepResult {
  const m = compileMatcher(pattern, o);
  const max = Math.min(o.max ?? 2000, 2000), ctx = Math.min(Math.max(o.context ?? 0, 0), 10);
  const now = o.now ?? (() => performance.now());
  const t0 = now(), budget = o.budgetMs ?? 250;
  const out: GrepHit[] = [];
  for (const f of files) {
    const lines = f.text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if ((i & 63) === 0 && now() - t0 > budget) return { matches: out, truncated: "budget" };
      if (!m.test(lines[i])) continue;
      const hit: GrepHit = { path: f.path, line: i + 1, text: lines[i] };
      if (ctx) hit.context = { before: lines.slice(Math.max(0, i - ctx), i), after: lines.slice(i + 1, i + 1 + ctx) };
      out.push(hit);
      if (out.length >= max) return { matches: out, truncated: "max" };
      if (now() - t0 > budget) return { matches: out, truncated: "budget" };
    }
  }
  return { matches: out };
}
