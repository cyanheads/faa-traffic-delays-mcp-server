/**
 * @fileoverview Tests for literal Markdown rendering and whitespace normalization of FAA text.
 * @module tests/mcp-server/tools/format-helpers.test
 */

import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import { blockquote, cell, fenced, inline, span } from '@/mcp-server/tools/format-helpers.js';
import { fastestCpuMicros } from '../../helpers/measure-thread-cpu.js';

const commonmark = new MarkdownIt('commonmark');

function readLiteral(markdown: string, blocks: string[]): string {
  const tokens = commonmark.parse(markdown, {});
  expect(tokens.map((token) => token.type)).toEqual(blocks);
  return tokens
    .flatMap((token) => token.children ?? [])
    .map((token) => {
      if (token.type === 'hardbreak') return '\n';
      expect(token.type).toBe('text');
      return token.content;
    })
    .join('');
}

function readQuote(value: string): string {
  return readLiteral(blockquote(value), [
    'blockquote_open',
    'paragraph_open',
    'inline',
    'paragraph_close',
    'blockquote_close',
  ]);
}

describe('multiline FAA text', () => {
  it('preserves literal markers, edge whitespace, and blank lines after CommonMark parsing', () => {
    const value = [
      '',
      '# North route',
      '- West route',
      '1. East route',
      '---',
      '',
      'South route',
      '===',
      '  Mention *literal* and `token` and FCA005:NO_AR_ATLANTIC.  ',
      '',
      '',
    ].join('\n');
    expect(readQuote(value)).toBe(value);
  });

  it.each([blockquote, fenced])(
    'bounds worst-case rendering CPU across a 64-fold input span',
    (render) => {
      const inputOfSize = (size: number) => `${'\\'.repeat(size)}[x]\t\u202e\n${'`'.repeat(size)}`;
      const baselineSize = 5_000;
      const baselineInput = inputOfSize(baselineSize);
      const baseline = fastestCpuMicros(() => render(baselineInput), 1, 7);
      for (const size of [20_000, 80_000, 320_000]) {
        const input = inputOfSize(size);
        const limit = baseline * 4 * (size / baselineSize);
        expect(fastestCpuMicros(() => render(input), 1, 7, limit)).toBeLessThan(limit);
      }
    },
  );
  it('escapes links and HTML after backslash runs on every quoted line', () => {
    const value = 'USE <FIX> [route](u)\n![x](u)\n\\[x]';
    expect(readQuote(value)).toBe(value);
  });
  it('reads back normalized blockquote lines and one space for each tab', () => {
    expect(readQuote('A\t\tB\u0000\u0085\u202e\r\nC\u2066\rD\nE')).toBe('A  B\nC\nD\nE');
  });
  it('preserves tabs inside fences while normalizing line endings and removing controls', () => {
    const text = fenced('A\t\tB\u0000\u0085\u202e\r\nC\u2066\rD\nE');
    expect(commonmark.parse(text, {})[0]).toMatchObject({
      type: 'fence',
      content: 'A\t\tB\nC\nD\nE\n',
    });
  });
  it('uses a fence longer than the longest run in the text', () => {
    expect(fenced('a```b')).toBe('````text\na```b\n````');
  });
});

describe('inline', () => {
  it('preserves punctuation and edge spaces in a heading after CommonMark parsing', () => {
    const value = '  FCA005:NO_AR_ATLANTIC *literal* `token` #  ';
    expect(readLiteral(`## ${inline(value)}`, ['heading_open', 'inline', 'heading_close'])).toBe(
      value,
    );
  });

  it('flattens CR, LF, and TAB runs to one space', () => {
    expect(inline('A\r\n\tB\nC')).toBe('A B C');
  });

  it.each([
    ['an image', '![x](https://example.com/diagram.png)'],
    ['a link', '[route](https://example.com)'],
    ['a reference link', '[route][ref]'],
    ['an HTML tag', '<strong>North</strong>'],
    ['an autolink', '<https://example.com>'],
  ])('escapes %s so it renders as text', (_label, input) => {
    expect(readLiteral(inline(input), ['paragraph_open', 'inline', 'paragraph_close'])).toBe(input);
  });

  it('doubles a backslash run before an escaped character so it cannot cancel the escape', () => {
    expect(inline('a\\[b')).toBe('a\\\\\\[b');
    expect(inline('a\\\\](u)')).toBe('a\\\\\\\\\\](u)');
    const value = `${'\\'.repeat(16)}x`;
    expect(readLiteral(inline(value), ['paragraph_open', 'inline', 'paragraph_close'])).toBe(value);
  });

  it('leaves backslashes before ordinary text alone', () => {
    expect(inline('C:\\path\\x')).toBe('C:\\path\\x');
  });

  it('removes C0 and C1 controls and bidi embedding, override, and isolate controls', () => {
    expect(
      inline(
        'A\u{1B}[31mB\u{0}C\u{7F}D\u{85}E\u{9B}F\u{202A}G\u{202E}H\u{2066}I\u{2069}J\u{200B}K',
      ),
    ).toBe('A\\[31mBCDEFGHIJ\u{200B}K');
  });

  it('keeps ordinary FAA text unchanged', () => {
    expect(inline('RWY:Construction / LOW CEILINGS 16L/16R')).toBe(
      'RWY:Construction / LOW CEILINGS 16L/16R',
    );
  });

  /**
   * Each batch processes 80k characters. At 16 times the baseline size the CPU budget is
   * 64 times the baseline, between linear and quadratic growth, and capped at 100 ms per call.
   */
  it('grows linearly with the length of a backslash run', () => {
    const baselineInput = `${'\\'.repeat(5_000)}x`;
    const baseline = fastestCpuMicros(() => inline(baselineInput), 16, 21);
    for (const size of [20_000, 80_000]) {
      const input = `${'\\'.repeat(size)}x`;
      const limit = Math.min(100_000, baseline * 4 * (size / 5_000));
      expect(fastestCpuMicros(() => inline(input), 80_000 / size, 21, limit)).toBeLessThan(limit);
    }
  });
});

describe('cell', () => {
  it('keeps an embedded pipe and backslashes inside one table cell', () => {
    const value = 'a|b\\[c](u)<d>';
    const tokens = new MarkdownIt().parse(
      ['| Route | Status |', '| --- | --- |', `| ${cell(value)} | Active |`].join('\n'),
      {},
    );
    expect(tokens.filter((token) => token.type === 'td_open')).toHaveLength(2);
    expect(tokens.flatMap((token) => token.children ?? []).map((token) => token.content)).toEqual([
      'Route',
      'Status',
      value,
      'Active',
    ]);
  });

  it('renders emphasis and backticks literally next to an embedded pipe', () => {
    const value = '  East\\|West *literal* `token`  ';
    const tokens = new MarkdownIt().parse(`| Route |\n| --- |\n| ${cell(value)} |`, {});
    const body = tokens.slice(tokens.findIndex((token) => token.type === 'tbody_open'));
    const children = body.flatMap((token) => token.children ?? []);
    expect(children.map((token) => [token.type, token.content])).toEqual([['text', value]]);
  });

  it('removes control and bidi characters', () => {
    expect(cell('US/\u{1B}Pa\u{202E}cific')).toBe('US/Pacific');
  });

  it('renders an absent value as an em dash', () => {
    expect(cell(undefined)).toBe('—');
  });
});

describe('span', () => {
  it('renders both bounds through the inline escaping', () => {
    expect(
      readLiteral(span('[a](u)', '<b>'), ['paragraph_open', 'inline', 'paragraph_close']),
    ).toBe('[a](u) → <b>');
  });
});
