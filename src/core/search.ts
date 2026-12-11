import { characterPairs, wordTokens } from './text.js';

/** Words that carry no topic in a question ("did they say anything about..."). Applied to queries only. */
const STOPWORDS = new Set(
  (
    'a an the and or but if of to in on at by for with from as into about over after before is are was were be been ' +
    'being do does did done have has had i you he she it we they me him her us them my your his its our their this ' +
    'that these those what which who whom whose when where why how any anything something everything there here not ' +
    'no yes can could would should will shall may might must just so than then too very also say says said tell told ' +
    'mention mentioned mentions ask asked know remember recall please ever all some more most much many ' +
    '的 了 吗 呢 吧 啊 是 在 和 也 就 都 什么 怎么 有没有 说 过 提到 告诉 记得 一下'
  ).split(' '),
);

export interface QueryTerms {
  /** Words of the query, used for reporting. */
  words: string[];
  /** Words plus Han/kana character pairs, used for matching. */
  all: string[];
}

export function queryTerms(query: string): QueryTerms {
  const tokens = wordTokens(query);
  let words = tokens.filter((token) => !STOPWORDS.has(token));
  if (words.length === 0) words = tokens;
  words = [...new Set(words)];
  const all = new Set(words);
  for (const word of words) for (const pair of characterPairs(word)) all.add(pair);
  return { words, all: [...all] };
}

interface Doc<T> {
  item: T;
  tf: Map<string, number>;
  length: number;
}

export interface Hit<T> {
  item: T;
  score: number;
  matched: string[];
}

/** A small in-memory BM25 index. */
export class Bm25<T> {
  private readonly docs: Doc<T>[] = [];
  private readonly df = new Map<string, number>();
  private totalLength = 0;
  private avgLength = 1;

  add(item: T, tokens: string[]): void {
    const tf = new Map<string, number>();
    for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
    for (const token of tf.keys()) this.df.set(token, (this.df.get(token) ?? 0) + 1);
    this.docs.push({ item, tf, length: tokens.length });
    this.totalLength += tokens.length;
    this.avgLength = this.totalLength / this.docs.length || 1;
  }

  get size(): number {
    return this.docs.length;
  }

  has(term: string): boolean {
    return this.df.has(term);
  }

  search(terms: string[], k1 = 1.2, b = 0.75): Hit<T>[] {
    const n = this.docs.length;
    const hits: Hit<T>[] = [];
    for (const doc of this.docs) {
      let score = 0;
      const matched: string[] = [];
      for (const term of terms) {
        const tf = doc.tf.get(term);
        if (!tf) continue;
        const df = this.df.get(term) ?? 0;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / this.avgLength));
        matched.push(term);
      }
      if (score > 0) hits.push({ item: doc.item, score, matched });
    }
    return hits.sort((x, y) => y.score - x.score);
  }
}
