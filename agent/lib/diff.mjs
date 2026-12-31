/** Unified line diff (LCS), zero dependencies. */
const MAX_CELLS = 4_000_000;

export function unifiedDiff(a, b, { from = 'original', to = 'changed', context = 3 } = {}) {
  if (a === b) return '';
  const x = a === '' ? [] : a.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const y = b === '' ? [] : b.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  const mx = x.slice(head, x.length - tail);
  const my = y.slice(head, y.length - tail);
  const ops = x.slice(0, head).map((l) => [' ', l]);
  if (mx.length * my.length > MAX_CELLS) ops.push(...mx.map((l) => ['-', l]), ...my.map((l) => ['+', l]));
  else {
    const dp = Array.from({ length: mx.length + 1 }, () => new Uint32Array(my.length + 1));
    for (let i = mx.length - 1; i >= 0; i--) for (let j = my.length - 1; j >= 0; j--) dp[i][j] = mx[i] === my[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < mx.length || j < my.length) {
      if (i < mx.length && j < my.length && mx[i] === my[j]) { ops.push([' ', mx[i]]); i++; j++; }
      else if (i < mx.length && (j >= my.length || dp[i + 1][j] >= dp[i][j + 1])) ops.push(['-', mx[i++]]);
      else ops.push(['+', my[j++]]);
    }
  }
  ops.push(...x.slice(x.length - tail).map((l) => [' ', l]));
  if (!ops.some((o) => o[0] !== ' ')) return '';                   // only line endings differ

  const out = [`--- ${from}`, `+++ ${to}`];
  let i = 0;
  let ai = 1;
  let bi = 1;
  while (i < ops.length) {
    if (ops[i][0] === ' ') { i++; ai++; bi++; continue; }
    let start = i;
    while (start > 0 && i - start < context && ops[start - 1][0] === ' ') start--;
    let end = i;
    let quiet = 0;
    for (let k = i; k < ops.length && quiet <= context * 2; k++) {
      if (ops[k][0] === ' ') quiet++; else { quiet = 0; end = k; }
    }
    end = Math.min(ops.length, end + context + 1);
    const hunk = ops.slice(start, end);
    const an = hunk.filter((o) => o[0] !== '+').length;
    const bn = hunk.filter((o) => o[0] !== '-').length;
    const as = ai - (i - start);
    const bs = bi - (i - start);
    out.push(`@@ -${an ? as : as - 1},${an} +${bn ? bs : bs - 1},${bn} @@`, ...hunk.map(([s, l]) => s + l));
    for (; i < end; i++) { if (ops[i][0] !== '+') ai++; if (ops[i][0] !== '-') bi++; }
  }
  return `${out.join('\n')}\n`;
}
