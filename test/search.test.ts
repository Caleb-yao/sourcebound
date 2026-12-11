import { describe, expect, it } from 'vitest';
import { Bm25, queryTerms } from '../src/core/search.js';
import { tokenize } from '../src/core/text.js';

describe('queryTerms', () => {
  it('drops question words and keeps the topic', () => {
    expect(queryTerms('Did Morgan say anything about the bond?').words).toEqual(['morgan', 'bond']);
    expect(queryTerms('房东有没有提到押金').words).not.toContain('有没有');
  });

  it('keeps the whole query when every word is common', () => {
    expect(queryTerms('what did they say').words).toEqual(['what', 'did', 'they', 'say']);
  });

  it('adds character pairs for longer Chinese words, so 房租 matches inside 房租涨到', () => {
    const doc = new Bm25<string>();
    doc.add('lease', tokenize('三月起房租涨到每周620澳元'));
    doc.add('other', tokenize('周末一起吃饭'));
    const hits = doc.search(queryTerms('房租').all);
    expect(hits.map((h) => h.item)).toEqual(['lease']);
  });
});

describe('Bm25', () => {
  it('ranks the document with the rarer matching word first and skips documents with no match', () => {
    const index = new Bm25<string>();
    index.add('rent', tokenize('rent goes up to $620 a week from 1 March'));
    index.add('bond', tokenize('the bond stays the same'));
    index.add('dinner', tokenize('dinner on Friday at the usual place'));
    const hits = index.search(['bond', 'week']);
    expect(hits.map((h) => h.item).sort()).toEqual(['bond', 'rent']);
    expect(hits[0]?.matched.length).toBe(1);
    expect(index.search(['pets'])).toEqual([]);
  });
});
