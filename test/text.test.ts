import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  canonicalize,
  canonicalQuote,
  codePointLength,
  findQuote,
  sliceCodePoints,
  splitPassages,
  wordWeight,
} from '../src/core/text.js';
import { LANDLORD } from './helpers.js';

const find = (source: string, quote: string) => findQuote(source, canonicalize(source), canonicalQuote(quote));

describe('canonicalQuote', () => {
  it('drops edge quote marks and trailing sentence punctuation, and folds case', () => {
    expect(canonicalQuote('  “Rent goes up to $620 a week.”  ')).toBe('rent goes up to $620 a week');
  });

  it('keeps a leading minus sign and a leading decimal point', () => {
    expect(canonicalQuote('-5 degrees tonight')).toBe('-5 degrees tonight');
    expect(canonicalQuote('.5 mg twice a day')).toBe('.5 mg twice a day');
  });
});

describe('findQuote', () => {
  it('finds a quote and returns the passage exactly as the source writes it', () => {
    const match = find(LANDLORD, 'Rent goes up to $620 a week from 1 March.');
    expect(match?.text).toBe('rent goes up to $620 a week from 1 March');
    expect(sliceCodePoints(LANDLORD, match!.start, match!.end)).toBe(match!.text);
  });

  it('tolerates line breaks, repeated spaces, curly quotes, dashes and full-width forms', () => {
    expect(find('rent goes\r\n   up to $620', 'rent goes up to $620')?.text).toBe('rent goes\r\n   up to $620');
    expect(find('Morgan said “fine” to that', 'Morgan said "fine" to that')?.text).toBe('Morgan said “fine” to that');
    expect(find('Hi Sam — just a heads-up', 'Hi Sam - just a heads-up')?.text).toBe('Hi Sam — just a heads-up');
    expect(find('房租涨到６２０澳元，押金不变。', '房租涨到620澳元')?.text).toBe('房租涨到６２０澳元');
  });

  it('refuses words the source does not contain', () => {
    expect(find(LANDLORD, 'pets are fine with me')).toBeUndefined();
    expect(find(LANDLORD, 'rent goes up to $640 a week')).toBeUndefined();
  });

  it('does not match inside a word of a spaced script', () => {
    expect(find('the parent goes up the hill', 'rent goes up')).toBeUndefined();
    expect(find('a weekly fee is due', 'a week')).toBeUndefined();
  });

  it('matches inside unspaced Chinese text', () => {
    expect(find('我们下周三交货吧', '下周三交货')?.text).toBe('下周三交货');
  });

  it('refuses an ellipsis joining two passages', () => {
    expect(find(LANDLORD, 'rent goes up ... from 1 March')).toBeUndefined();
  });

  it('counts offsets in code points, so emoji count once', () => {
    const match = find('👍 rent goes up to $620', 'rent goes up');
    expect(match).toMatchObject({ start: 2, end: 14, text: 'rent goes up' });
  });

  it('reports how many times the quote occurs', () => {
    expect(find('ok, noted. ok, noted. ok, noted.', 'ok, noted')?.occurrences).toBe(3);
  });
});

describe('wordWeight', () => {
  it('counts words in spaced scripts and characters in Chinese', () => {
    expect(wordWeight('rent goes up')).toBe(3);
    expect(wordWeight('押金不变')).toBe(4);
    expect(wordWeight('$620')).toBe(1);
  });
});

describe('splitPassages', () => {
  it('splits paragraphs and maps every passage back to the source', () => {
    const text = 'First paragraph. Still first.\n\nSecond paragraph here.\r\n\r\n第三段。还是第三段。';
    const passages = splitPassages(text, 20);
    expect(passages.length).toBeGreaterThanOrEqual(3);
    for (const p of passages) expect(sliceCodePoints(text, p.start, p.end)).toBe(p.text);
  });
});

// ------------------------------------------------------------------ properties

const word = fc.oneof(
  fc.stringMatching(/^[A-Za-z0-9]{1,8}$/),
  fc.constantFrom('房租', '押金', '不变', '東京', '会い', 'café', 'café', 'ÉCOLE', 'ＡＢＣ', 'naïve', '👍'),
);
const separator = fc.constantFrom(' ', '  ', '\n', '\r\n', '\t', ', ', '. ', ' — ', ' “', '” ', ' "', ' ', '　', '。', '，');
const document = fc
  .array(fc.tuple(word, separator), { minLength: 1, maxLength: 40 })
  .map((pairs) => pairs.map(([w, s]) => ({ w, s })));

describe('quote matching properties', () => {
  it('finds any run of whole words of a source, and returns a span that reads the same', () => {
    fc.assert(
      fc.property(document, fc.nat(), fc.nat(), (tokens, a, b) => {
        const source = tokens.map((t) => t.w + t.s).join('');
        const i = a % tokens.length;
        const j = i + (b % (tokens.length - i));
        const quote = tokens
          .slice(i, j + 1)
          .map((t, k) => (k === j - i ? t.w : t.w + t.s))
          .join('');
        const wanted = canonicalQuote(quote);
        fc.pre(wanted.length > 0);
        const match = findQuote(source, canonicalize(source), wanted);
        expect(match).toBeDefined();
        expect(sliceCodePoints(source, match!.start, match!.end)).toBe(match!.text);
        expect(canonicalQuote(match!.text)).toBe(wanted);
        expect(match!.end - match!.start).toBe(codePointLength(match!.text));
      }),
      { numRuns: 500 },
    );
  });

  it('never finds a quote that contains a word the source lacks', () => {
    fc.assert(
      fc.property(document, fc.nat(), (tokens, a) => {
        const source = tokens.map((t) => t.w + t.s).join('');
        fc.pre(!canonicalize(source).text.includes('zqxjv'));
        const i = a % tokens.length;
        const quote = `${tokens[i]!.w} zqxjv ${tokens[i]!.w}`;
        expect(findQuote(source, canonicalize(source), canonicalQuote(quote))).toBeUndefined();
      }),
      { numRuns: 300 },
    );
  });
});
