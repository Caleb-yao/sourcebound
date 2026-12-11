/**
 * Text helpers: the canonical form used to compare quotes with sources,
 * word counting, search tokens, passages, and code point offsets.
 *
 * Offsets in the public API count Unicode code points, so any language can
 * slice a source the same way. JavaScript strings index UTF-16 code units,
 * hence the converters at the bottom.
 */

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const words = new Intl.Segmenter(undefined, { granularity: 'word' });
const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });

/** Han, Hiragana and Katakana: scripts written without spaces between words. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const CJK_GLOBAL = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;
const INVISIBLE = /[​-‍⁠﻿­]/g;
const WHITESPACE_ONLY = /^\s+$/u;
const WHITESPACE_RUN = /\s+/gu;

/** Typographic variants that a model copying a quote may swap for one another. */
const PUNCTUATION = new Map<string, string>([
  ['‘', "'"], ['’', "'"], ['‚', "'"], ['‛', "'"], ['′', "'"], ['ʼ', "'"],
  ['“', '"'], ['”', '"'], ['„', '"'], ['‟', '"'], ['″', '"'],
  ['«', '"'], ['»', '"'], ['「', '"'], ['」', '"'], ['『', '"'], ['』', '"'],
  ['‐', '-'], ['‑', '-'], ['‒', '-'], ['–', '-'], ['—', '-'], ['―', '-'], ['−', '-'],
]);

/** Characters dropped from the edges of a quote before matching (after canonicalization). */
const LEADING_TRIM = new Set([' ', "'", '"', ',', ';', ':', '、']);
const TRAILING_TRIM = new Set([' ', "'", '"', '.', ',', ';', ':', '!', '?', '。', '、']);

export interface Canonical {
  /** The canonical text. */
  text: string;
  /** For each UTF-16 index of `text`: where the grapheme that produced it starts in the original. */
  starts: number[];
  /** For each UTF-16 index of `text`: where that grapheme ends in the original. */
  ends: number[];
}

function canonicalPiece(grapheme: string): string {
  let piece = grapheme.normalize('NFKC').replace(INVISIBLE, '');
  if (piece === '') return piece;
  let mapped = '';
  for (const ch of piece) mapped += PUNCTUATION.get(ch) ?? ch;
  piece = mapped.toLowerCase();
  return piece;
}

/**
 * The form in which quotes and sources are compared. Differences it removes:
 * Unicode compatibility forms (full-width and half-width, ligatures),
 * letter case, curly versus straight quotes, dash variants, invisible
 * characters, and runs of whitespace (including line breaks). Nothing else.
 * Leading and trailing whitespace are dropped.
 */
export function canonicalize(text: string): Canonical {
  let out = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let spaceStart = -1;
  let spaceEnd = -1;

  for (const { segment, index } of graphemes.segment(text)) {
    const end = index + segment.length;
    let piece = canonicalPiece(segment);
    if (piece === '') continue;
    if (WHITESPACE_ONLY.test(piece)) {
      if (spaceStart < 0) spaceStart = index;
      spaceEnd = end;
      continue;
    }
    if (spaceStart >= 0) {
      if (out.length > 0) {
        out += ' ';
        starts.push(spaceStart);
        ends.push(spaceEnd);
      }
      spaceStart = -1;
    }
    piece = piece.replace(WHITESPACE_RUN, ' ');
    for (let k = 0; k < piece.length; k++) {
      out += piece[k];
      starts.push(index);
      ends.push(end);
    }
  }
  return { text: out, starts, ends };
}

/** The canonical form of a quote, with edge punctuation and quote marks removed. */
export function canonicalQuote(quote: string): string {
  const chars = Array.from(canonicalize(quote).text);
  let a = 0;
  let b = chars.length;
  while (a < b && LEADING_TRIM.has(chars[a]!)) a++;
  while (b > a && TRAILING_TRIM.has(chars[b - 1]!)) b--;
  return chars.slice(a, b).join('');
}

export function isCjk(text: string): boolean {
  return CJK.test(text);
}

/**
 * How many words a text has, for the minimum quote length. A word in a
 * spaced script counts 1; each Han or kana character counts 1, because one
 * such character carries about as much meaning as a short word.
 */
export function wordWeight(text: string): number {
  let weight = 0;
  for (const { segment, isWordLike } of words.segment(text)) {
    if (!isWordLike) continue;
    const cjk = segment.match(CJK_GLOBAL);
    weight += cjk ? cjk.length : 1;
  }
  return weight;
}

/**
 * Search tokens: canonical words, plus character pairs inside Han or kana
 * words so that a query still matches when the segmenter splits a phrase
 * differently in the query and in the document.
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const word of wordTokens(text)) {
    out.push(word);
    out.push(...characterPairs(word));
  }
  return out;
}

/** The canonical words of a text, without character pairs. */
export function wordTokens(text: string): string[] {
  const out: string[] = [];
  for (const { segment, isWordLike } of words.segment(canonicalize(text).text)) {
    if (isWordLike) out.push(segment);
  }
  return out;
}

/** Adjacent character pairs of a Han or kana word of three or more characters (none otherwise). */
export function characterPairs(word: string): string[] {
  if (!isCjk(word)) return [];
  const chars = Array.from(word);
  if (chars.length < 3) return [];
  const pairs: string[] = [];
  for (let i = 0; i + 1 < chars.length; i++) pairs.push(chars[i]! + chars[i + 1]!);
  return pairs;
}

function charAt(text: string, i: number): string | undefined {
  const cp = text.codePointAt(i);
  return cp === undefined ? undefined : String.fromCodePoint(cp);
}

function charBefore(text: string, i: number): string | undefined {
  if (i <= 0) return undefined;
  const low = text.charCodeAt(i - 1);
  if (low >= 0xdc00 && low <= 0xdfff && i >= 2) {
    const high = text.charCodeAt(i - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(i - 2, i);
  }
  return text[i - 1];
}

function isSpacedWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR.test(ch) && !CJK.test(ch);
}

/** True when a match does not start or end inside a word of a spaced script ("week" in "weekly"). */
function onWordBoundaries(text: string, start: number, end: number): boolean {
  if (isSpacedWordChar(charAt(text, start)) && isSpacedWordChar(charBefore(text, start))) return false;
  if (isSpacedWordChar(charBefore(text, end)) && isSpacedWordChar(charAt(text, end))) return false;
  return true;
}

export interface QuoteMatch {
  /** Code point offset where the passage starts in the source. */
  start: number;
  /** Code point offset just past the passage. */
  end: number;
  /** The passage exactly as it is written in the source. */
  text: string;
  /** How many times the quote occurs in the source; the first occurrence is returned. */
  occurrences: number;
}

/**
 * Finds a canonical quote in a source. Returns the first occurrence that
 * starts and ends on word boundaries, mapped back to the original text.
 */
export function findQuote(source: string, canonSource: Canonical, quote: string): QuoteMatch | undefined {
  if (quote.length === 0) return undefined;
  let first = -1;
  let occurrences = 0;
  let from = 0;
  for (;;) {
    const pos = canonSource.text.indexOf(quote, from);
    if (pos < 0) break;
    if (onWordBoundaries(canonSource.text, pos, pos + quote.length)) {
      if (first < 0) first = pos;
      occurrences++;
    }
    from = pos + 1;
  }
  if (first < 0) return undefined;
  const start16 = canonSource.starts[first]!;
  const end16 = canonSource.ends[first + quote.length - 1]!;
  const start = codePointIndex(source, start16);
  const text = source.slice(start16, end16);
  return { start, end: start + codePointLength(text), text, occurrences };
}

/**
 * The sentence of a source that shares the most words with a quote, when it
 * shares at least half of them. Offered to the caller after a failed match so
 * it can copy the real words.
 */
export function closestSentence(source: string, quote: string, maxLength = 300): string | undefined {
  const wanted = new Set(tokenize(quote));
  if (wanted.size === 0) return undefined;
  let best: string | undefined;
  let bestScore = 0;
  for (const { segment } of sentences.segment(source)) {
    const have = new Set(tokenize(segment));
    let hits = 0;
    for (const token of wanted) if (have.has(token)) hits++;
    const score = hits / wanted.size;
    if (score > bestScore) {
      bestScore = score;
      best = segment;
    }
  }
  if (best === undefined || bestScore < 0.5) return undefined;
  const trimmed = best.trim();
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}…` : trimmed;
}

export interface Passage {
  start: number;
  end: number;
  text: string;
}

/**
 * Splits a source into passages for search: paragraphs, cut into runs of
 * whole sentences of about `target` UTF-16 units.
 */
export function splitPassages(text: string, target = 400): Passage[] {
  const passages: Passage[] = [];
  let lastIndex16 = 0;
  let lastCp = 0;
  const toCp = (index16: number): number => {
    lastCp += codePointLength(text.slice(lastIndex16, index16));
    lastIndex16 = index16;
    return lastCp;
  };
  const push = (s16: number, e16: number): void => {
    let s = s16;
    let e = e16;
    while (s < e && /\s/u.test(text[s]!)) s++;
    while (e > s && /\s/u.test(text[e - 1]!)) e--;
    if (s >= e) return;
    const start = toCp(s);
    const passageText = text.slice(s, e);
    passages.push({ start, end: start + codePointLength(passageText), text: passageText });
  };

  const paragraphs: Array<[number, number]> = [];
  let paragraphStart = 0;
  for (const m of text.matchAll(/\r?\n[ \t]*\r?\n/g)) {
    paragraphs.push([paragraphStart, m.index]);
    paragraphStart = m.index + m[0].length;
  }
  paragraphs.push([paragraphStart, text.length]);

  for (const [ps, pe] of paragraphs) {
    let chunkStart = -1;
    let chunkEnd = -1;
    for (const { segment, index } of sentences.segment(text.slice(ps, pe))) {
      if (segment.trim() === '') continue;
      const s = ps + index;
      const e = s + segment.length;
      if (chunkStart < 0) {
        chunkStart = s;
        chunkEnd = e;
      } else if (e - chunkStart > target) {
        push(chunkStart, chunkEnd);
        chunkStart = s;
        chunkEnd = e;
      } else {
        chunkEnd = e;
      }
    }
    if (chunkStart >= 0) push(chunkStart, chunkEnd);
  }
  return passages;
}

export function codePointLength(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

/** Code point offset of a UTF-16 index. */
export function codePointIndex(text: string, index16: number): number {
  return codePointLength(text.slice(0, index16));
}

/** UTF-16 index of a code point offset (clamped to the text). */
export function utf16Index(text: string, codePoint: number): number {
  let i16 = 0;
  let n = 0;
  while (i16 < text.length && n < codePoint) {
    const c = text.charCodeAt(i16);
    i16 += c >= 0xd800 && c <= 0xdbff && i16 + 1 < text.length ? 2 : 1;
    n++;
  }
  return i16;
}

/** Slice by code point offsets. */
export function sliceCodePoints(text: string, start: number, end?: number): string {
  const a = utf16Index(text, start);
  const b = end === undefined ? text.length : utf16Index(text, end);
  return text.slice(a, b);
}
