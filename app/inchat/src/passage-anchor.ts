// Passage coordinates and word credit, ported from design/app/passages.py.
// Spans are UTF-16 offsets throughout. Context lengths and credit runs count Unicode code points.
export interface Anchor { quote: string; prefix: string; suffix: string }
export interface Span { start: number; end: number }
export const anchorKeys = ["quote", "prefix", "suffix"] as const;
export const context = 64;
const word = /^[\p{L}\p{N}_]/u;
const space = /[\p{White_Space}\x1c-\x1f]/u;

export function offset(source: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > source.length) {
    throw new Error("Choose a position or passage in the article first.");
  }
  if (value > 0 && /[\uDC00-\uDFFF]/.test(source.charAt(value)) && /[\uD800-\uDBFF]/.test(source.charAt(value - 1))) {
    throw new Error("The selected position splits a character. Choose it again.");
  }
  return value;
}

function preceding(source: string, at: number, count: number): string[] {
  return count ? [...source.slice(Math.max(0, at - 2 * count), at)].slice(-count) : [];
}

function following(source: string, at: number, count: number): string[] {
  return [...source.slice(at, at + 2 * count)].slice(0, count);
}

export function makeAnchor(source: string, { start, end }: Span): Anchor {
  return {
    quote: source.slice(start, end),
    prefix: preceding(source, start, context).join(""),
    suffix: following(source, end, context).join(""),
  };
}

function* occurrences(source: string, text: string): Iterable<number> {
  if (!text) return;
  for (let at = source.indexOf(text); at >= 0; at = source.indexOf(text, at + 1)) yield at;
}

function lowerBound(sorted: number[], value: number): number {
  let left = 0, right = sorted.length;
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    if (sorted[mid]! < value) left = mid + 1;
    else right = mid;
  }
  return left;
}

export function resolveAnchor(source: string, { quote, prefix, suffix }: Anchor): Span | null {
  const before = [...prefix], after = [...suffix];
  const matching = (actual: string[], expected: string[]) => {
    let count = 0;
    while (count < actual.length && actual[count] === expected[count]) count++;
    return count;
  };
  const reverse = before.slice().reverse();
  const leftScore = (at: number) => matching(preceding(source, at, before.length).reverse(), reverse);
  const rightScore = (at: number) => matching(following(source, at, after.length), after);
  let best: Span | null = null, score = -1;
  const consider = (start: number, end: number, value: number) => {
    if (value > score) { best = { start, end }; score = value; }
    else if (value === score) best = null;
  };

  if (!quote) {
    if (!prefix && !suffix) return source ? null : { start: 0, end: 0 };
    const starts = prefix ? occurrences(source, prefix) : [0];
    for (const at of starts) {
      const start = at + prefix.length;
      let end = start;
      for (let width = 0; width < 3; width++) {
        if (suffix ? source.startsWith(suffix, end) : end === source.length) consider(start, start, 2 - width);
        const point = source.codePointAt(end);
        if (point === undefined || !space.test(String.fromCodePoint(point))) break;
        end += point > 0xffff ? 2 : 1;
      }
    }
    return best;
  }

  for (const at of occurrences(source, quote)) consider(at, at + quote.length, leftScore(at) + rightScore(at + quote.length));
  if (score !== -1) return best;
  if (before.length < 24 && !source.startsWith(prefix)) return null;
  if (after.length < 24 && !source.endsWith(suffix)) return null;

  const left = before.slice(-24).join(""), right = after.slice(0, 24).join("");
  const starts = before.length < 24 ? [0] : occurrences(source, left);
  const ends = after.length < 24 ? [source.length - suffix.length] : occurrences(source, right);
  const byScore = new Map<number, number[]>();
  for (const end of ends) {
    const score = rightScore(end);
    if (!byScore.has(score)) byScore.set(score, []);
    byScore.get(score)!.push(end);
  }
  const length = [...quote].length;
  const bound = Math.max(4 * length, length + 400);
  for (const at of starts) {
    const start = at + left.length;
    const score = leftScore(start);
    for (const [right, positions] of byScore) {
      const i = lowerBound(positions, start);
      for (const end of positions.slice(i, i + 2)) {
        if (end - start <= 2 * bound && [...source.slice(start, end)].length <= bound) consider(start, end, score + right);
      }
    }
  }
  return best;
}

type Match = [startBefore: number, startAfter: number, count: number];

/** difflib.SequenceMatcher's ordered blocks, including its frequent-token rule and tie breaking. */
function matchingBlocks(before: string[], after: string[]): Match[] {
  const positions = new Map<string, number[]>();
  after.forEach((value, i) => {
    if (!positions.has(value)) positions.set(value, []);
    positions.get(value)!.push(i);
  });
  if (after.length >= 200) {
    for (const [value, indices] of positions) if (indices.length > Math.floor(after.length / 100) + 1) positions.delete(value);
  }
  const blocks: Match[] = [];
  const ranges: [number, number, number, number][] = [[0, before.length, 0, after.length]];
  while (ranges.length) {
    const [alo, ahi, blo, bhi] = ranges.pop()!;
    let i = alo, j = blo, size = 0;
    let previous = new Map<number, number>();
    for (let a = alo; a < ahi; a++) {
      const next = new Map<number, number>();
      const indices = positions.get(before[a]!);
      if (indices) {
        for (let p = lowerBound(indices, blo); p < indices.length && indices[p]! < bhi; p++) {
          const b = indices[p]!;
          const count = (previous.get(b - 1) ?? 0) + 1;
          next.set(b, count);
          if (count > size) { i = a - count + 1; j = b - count + 1; size = count; }
        }
      }
      previous = next;
    }
    while (i > alo && j > blo && before[i - 1] === after[j - 1]) { i--; j--; size++; }
    while (i + size < ahi && j + size < bhi && before[i + size] === after[j + size]) size++;
    if (!size) continue;
    blocks.push([i, j, size]);
    if (alo < i && blo < j) ranges.push([alo, i, blo, j]);
    if (i + size < ahi && j + size < bhi) ranges.push([i + size, ahi, j + size, bhi]);
  }
  return blocks;
}

function tokens(text: string) {
  let start = 0;
  return (text.match(/[\p{L}\p{N}_]+|[\p{White_Space}\x1c-\x1f]+|[^\p{L}\p{N}_\p{White_Space}\x1c-\x1f]/gu) ?? []).map((value) => {
    const token = { value, start, end: start + [...value].length };
    start = token.end;
    return token;
  });
}

export type Credit = "h" | "g";
export const kind = (by: string) => by.includes(", for ") ? "agent" : "human";
export const creditClass = (by: string): Credit => kind(by) === "agent" ? "g" : "h";

export function recredit(old: string, credit: string, original: Credit, text: string, writer: Credit): string {
  const length = [...old].length;
  const runs = credit.trim().split(/\s+/);
  const valid = runs.every((value) => /^[hg][1-9][0-9]{0,8}$/.test(value)) &&
    runs.reduce((n, value) => n + Number(value.slice(1)), 0) === length;
  const previous = valid ? runs.map((value) => value[0]!.repeat(Number(value.slice(1)))).join("") : original.repeat(length);
  if (old === text) return encoded(previous);
  const before = tokens(old), after = tokens(text);
  const a = before.map((token) => token.value), b = after.map((token) => token.value);
  const limit = Math.min(a.length, b.length);
  let begin = 0, end = 0;
  while (begin < limit && a[begin] === b[begin]) begin++;
  while (end < limit - begin && a.at(-1 - end) === b.at(-1 - end)) end++;
  const blocks = matchingBlocks(a.slice(begin, a.length - end), b.slice(begin, b.length - end))
    .map(([i, j, count]): Match => [i + begin, j + begin, count]);
  blocks.push([0, 0, begin], [a.length - end, b.length - end, end]);
  const chars: string[] = Array.from(text, () => writer);
  const usedA = new Set<number>(), usedB = new Set<number>();
  const copy = (i: number, j: number) => {
    const src = before[i]!, dest = after[j]!;
    for (let k = 0; k < dest.end - dest.start; k++) chars[dest.start + k] = previous[src.start + k]!;
    usedA.add(i);
    usedB.add(j);
  };
  for (const [i, j, count] of blocks) for (let k = 0; k < count; k++) copy(i + k, j + k);
  const moved = new Map<string, { indices: number[]; next: number }>();
  a.forEach((value, i) => {
    if (!usedA.has(i) && word.test(value)) {
      if (!moved.has(value)) moved.set(value, { indices: [], next: 0 });
      moved.get(value)!.indices.push(i);
    }
  });
  b.forEach((value, j) => {
    const remaining = moved.get(value);
    if (!usedB.has(j) && remaining && remaining.next < remaining.indices.length) copy(remaining.indices[remaining.next++]!, j);
  });
  return encoded(chars.join(""));
}

function encoded(credit: string): string {
  return (credit.match(/h+|g+/g) ?? []).map((run) => run[0]! + run.length).join(" ");
}
