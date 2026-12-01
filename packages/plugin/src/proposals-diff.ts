// Pure line helpers for proposals (anchor line, inline review diff): no Obsidian or CodeMirror imports, unit-tested in node.

/** first changed line of `next` against `cur` (1-based), for anchoring the marker; 1 without text */
export function firstChangedLine(cur: string, next: string | undefined): number {
  if (next == null) return 1;
  const a = cur.split("\n");
  const b = next.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return Math.min(i + 1, Math.max(1, a.length));
}

type Row = { op: " " | "-" | "+"; text: string };

/** Myers shortest edit script of A to B, or null past `maxD` edits (the work is O((N + M) * D)) */
function myers(A: string[], B: string[], maxD: number): Row[] | null {
  const N = A.length;
  const M = B.length;
  const max = N + M;
  const off = max + 1;
  const V = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= Math.min(max, maxD); d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && V[off + k - 1]! < V[off + k + 1]!) ? V[off + k + 1]! : V[off + k - 1]! + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) {
        x++;
        y++;
      }
      V[off + k] = x;
      if (x >= N && y >= M) {
        // walk back through the saved rounds; trace[e] holds V over k in [-e, e]
        const out: Row[] = [];
        let cx = N;
        let cy = M;
        for (let e = d; e > 0; e--) {
          const prev = trace[e - 1]!;
          const at = (kk: number) => prev[kk + e - 1]!;
          const kk = cx - cy;
          const pk = kk === -e || (kk !== e && at(kk - 1) < at(kk + 1)) ? kk + 1 : kk - 1;
          const px = at(pk);
          const py = px - pk;
          const ins = pk === kk + 1; // the edit went down (insert B[py]) or right (delete A[px])
          const sx = ins ? px : px + 1;
          while (cx > sx) {
            out.push({ op: " ", text: A[cx - 1]! });
            cx--;
            cy--;
          }
          out.push(ins ? { op: "+", text: B[py]! } : { op: "-", text: A[px]! });
          cx = px;
          cy = py;
        }
        while (cx > 0) out.push({ op: " ", text: A[--cx]! });
        return out.reverse();
      }
    }
    trace.push(V.slice(off - d, off + d + 1));
  }
  return null;
}

/**
 * line diff for the inline review (Myers). Lines shared at the start and the end are context rows and stay out of
 * the search, so a small edit in a long note diffs as that edit; the search over what is left is capped so a huge
 * proposal never stalls a frame (L7), and past the cap the changed middle shows as removed then added.
 */
export function lineDiff(cur: string, next: string): Row[] {
  const a = cur.split("\n");
  const b = next.split("\n");
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
  let ea = a.length;
  let eb = b.length;
  while (ea > lo && eb > lo && a[ea - 1] === b[eb - 1]) {
    ea--;
    eb--;
  }
  const A = a.slice(lo, ea);
  const B = b.slice(lo, eb);
  const head = a.slice(0, lo).map((t): Row => ({ op: " ", text: t }));
  const tail = a.slice(ea).map((t): Row => ({ op: " ", text: t }));
  const mid = myers(A, B, Math.min(1_000, Math.floor(2_000_000 / Math.max(1, A.length + B.length)))) ?? [...A.map((t): Row => ({ op: "-", text: t })), ...B.map((t): Row => ({ op: "+", text: t }))];
  return [...head, ...mid, ...tail];
}
