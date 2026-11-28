// solve.js — a pure-JS, zero-dependency drop-in for makefun-diff 1.0.0.
//
// What it does, in the rule's own order:
//   1. Cut each text into lines on '\n' only ('\r' stays part of its line; a last
//      line with no '\n' is a line too), and intern every distinct line to a
//      small integer id, so the hot loops compare ints instead of strings.
//   2. Keep the longest common prefix of lines, then the longest common suffix
//      of what is left; only the middle goes through the search.
//   3. Myers's greedy search on the middle: for d = 0, 1, 2, ... edits and each
//      diagonal k = x - y from -d to d in steps of 2, the furthest point a path
//      of d edits reaches on k is one old line past the (d-1)-point on k - 1 (a
//      deletion) or one new line past the (d-1)-point on k + 1 (an insertion),
//      whichever lies further into the old text, and the deletion when both
//      reach the same point; a move past the end of either text is no
//      candidate; every run of equal lines is followed as far as it goes; the
//      first path to reach both ends is the script.
//   4. Emit the patch: header `makefun-diff/1 old=N new=M hunks=H deleted=D
//      inserted=I`, then per hunk `@ os ol ns nl` and one line per line it
//      covers (`=` kept, `-` deleted, `+` inserted); each run of changes lists
//      its deletions before its insertions, shows up to 3 kept lines before
//      and after it, and two runs at most 6 kept lines apart share a hunk.
//      A line that ends its text with no newline is written with one and
//      followed by a line `%`. Identical texts are the header alone.
//
// How the search is stored: instead of one heap object per (d, k) cell, the
// furthest old-lines-consumed count per diagonal is kept in one flat
// Int32Array, level d occupying slots [d*d, d*d + 2d] (diagonal k at slot
// d*d + k + d), -1 for unreachable. The script is then rebuilt by walking
// back from (N, M), re-applying the same deletion-on-tie choice at every
// level. Same choices, same script — just no per-cell allocation.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

// Not reached on any diagonal: no count of consumed lines is ever -1.
const UNREACHED = -1;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = new Array(parts.length);
  let count = 0;
  for (let i = 0; i < last; i++) lines[count++] = parts[i] + '\n';
  if (parts[last] !== '') lines[count++] = parts[last];
  lines.length = count;
  return lines;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/**
 * The edit runs of the middle slice A[a0 .. a0+N) into B[b0 .. b0+M), as two
 * parallel arrays (kinds, counts) in order. The search proper: a forward pass
 * that keeps every diagonal's furthest point, then a walk back that replays
 * the same choices.
 */
function editRuns(A, B, a0, b0, N, M) {
  // The V table: level d starts at slot d*d. It grows by doubling while the
  // search runs; the layout is absolute, so a grown table keeps every slot.
  // The first table already holds the search's usual size, so a drawn case
  // never grows it.
  let cap = 4096;
  let V = new Int32Array((cap + 1) * (cap + 1));

  // d = 0: the opening run of equal lines, from (0, 0).
  let x = 0;
  let y = 0;
  while (x < N && y < M && A[a0 + x] === B[b0 + y]) {
    x++;
    y++;
  }
  V[0] = x;
  let D = 0;
  if (x < N || y < M) {
    outer: for (let d = 1; ; d++) {
      if (d > cap) {
        const next = new Int32Array((d * 2 + 1) * (d * 2 + 1));
        next.set(V);
        V = next;
        cap = d * 2;
      }
      const base = d * d;
      const prev = (d - 1) * (d - 1);
      // Running slots: diagonal k at level d sits at base + k + d, its two
      // candidates one level down at prev + k + d - 2 (deletion, diagonal
      // k - 1) and prev + k + d (insertion, diagonal k + 1); all three move
      // by 2 as k steps by 2. The edge diagonals have one candidate only:
      // k = -d has no deletion, k = d has no insertion.
      let slot = base;
      let pDel = prev - 2;
      let pIns = prev;
      for (let k = -d; k <= d; k += 2, slot += 2, pDel += 2, pIns += 2) {
        // The two candidates out of level d - 1, each -1 when its diagonal
        // was never reached. byDel / byIns are the old-lines-consumed count
        // just after the move (or -1 when the move is no candidate): a
        // deletion one past the k - 1 point, an insertion level with the
        // k + 1 point; the deletion wins ties, as the rule states.
        const delPrev = k > -d ? V[pDel] : UNREACHED;
        const insPrev = k < d ? V[pIns] : UNREACHED;
        const byDel = delPrev >= 0 && delPrev < N ? delPrev + 1 : UNREACHED;
        const byIns = insPrev >= 0 && insPrev - k <= M ? insPrev : UNREACHED;
        if (byDel < 0 && byIns < 0) {
          V[slot] = UNREACHED;
          continue;
        }
        let xx = byDel >= byIns ? byDel : byIns;
        let yy = xx - k;
        // The snake from (xx, yy): it can run at most to the end of the old
        // text or to the end of the new one, whichever comes first on this
        // diagonal (xx < N and yy < M is xx < min(N, M + k)).
        const lim = N < M + k ? N : M + k;
        let ai = a0 + xx;
        let bi = b0 + yy;
        while (xx < lim && A[ai] === B[bi]) {
          xx++;
          yy++;
          ai++;
          bi++;
        }
        V[slot] = xx;
        if (xx === N && yy === M) {
          D = d;
          break outer;
        }
      }
    }
  }

  // Walk back from (N, M), collecting the runs in reverse and merging
  // neighbours of one kind (a zero-length snake between two edits of one
  // kind is one run, as the forward pass builds it).
  const revKind = [];
  const revCount = [];
  const push = (kind, count) => {
    if (count <= 0) return;
    const t = revKind.length - 1;
    if (t >= 0 && revKind[t] === kind) {
      revCount[t] += count;
      return;
    }
    revKind.push(kind);
    revCount.push(count);
  };
  let xx = N;
  let yy = M;
  let kk = N - M;
  for (let d = D; d >= 1; d--) {
    const prev = (d - 1) * (d - 1);
    const lo = -(d - 1);
    const hi = d - 1;
    const kd = kk - 1;
    const ki = kk + 1;
    const delPrev = kd >= lo && kd <= hi ? V[prev + kd + d - 1] : UNREACHED;
    const insPrev = ki >= lo && ki <= hi ? V[prev + ki + d - 1] : UNREACHED;
    const byDel = delPrev >= 0 && delPrev < N ? delPrev + 1 : UNREACHED;
    const byIns = insPrev >= 0 && insPrev - kk <= M ? insPrev : UNREACHED;
    if (byDel < 0 && byIns < 0) throw new Error('makefun-diff: the walk back found no move');
    if (byDel >= byIns) {
      // Deletion: the d-th move consumed old line x0 - 1, after the snake
      // from (x0, y0) to (xx, yy).
      const x0 = byDel;
      const y0 = x0 - kk;
      push(KEEP, xx - x0);
      push(DELETE, 1);
      xx = x0 - 1;
      yy = y0;
      kk = kk - 1;
    } else {
      // Insertion: the d-th move consumed new line y0 - 1, after the snake
      // from (x0, y0) to (xx, yy).
      const x0 = byIns;
      const y0 = x0 - kk;
      push(KEEP, xx - x0);
      push(INSERT, 1);
      xx = x0;
      yy = y0 - 1;
      kk = kk + 1;
    }
  }
  push(KEEP, xx);

  const kinds = new Array(revKind.length);
  const counts = new Array(revKind.length);
  for (let i = 0, j = revKind.length - 1; j >= 0; i++, j--) {
    kinds[i] = revKind[j];
    counts[i] = revCount[j];
  }
  return [kinds, counts];
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const n = aLines.length;
  const m = bLines.length;

  // Intern every distinct line once, so equality in the loops below is an
  // integer compare. The map keys are the exact line strings (newline or its
  // absence included), so two lines share an id exactly when they are equal.
  const table = new Map();
  let nextId = 0;
  const A = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const s = aLines[i];
    let id = table.get(s);
    if (id === undefined) {
      id = nextId++;
      table.set(s, id);
    }
    A[i] = id;
  }
  const B = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const s = bLines[i];
    let id = table.get(s);
    if (id === undefined) {
      id = nextId++;
      table.set(s, id);
    }
    B[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  const [midKinds, midCounts] = editRuns(A, B, prefix, prefix, n - prefix - suffix, m - prefix - suffix);

  // The full run list, merging neighbours of one kind.
  const kinds = [];
  const counts = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const t = kinds.length - 1;
    if (t >= 0 && kinds[t] === kind) {
      counts[t] += count;
      return;
    }
    kinds.push(kind);
    counts.push(count);
  };
  pushRun(KEEP, prefix);
  for (let i = 0; i < midKinds.length; i++) pushRun(midKinds[i], midCounts[i]);
  pushRun(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < kinds.length; i++) {
    const kind = kinds[i];
    const count = counts[i];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
