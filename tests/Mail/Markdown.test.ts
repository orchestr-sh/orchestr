/**
 * Markdown converter subset used by markdown() mail bodies.
 */

import { describe, expect, it } from 'vitest';
import { markdownToHtml } from '@/Mail/Markdown';

describe('markdownToHtml', () => {
  it('renders headings at every level', () => {
    expect(markdownToHtml('# One')).toBe('<h1>One</h1>');
    expect(markdownToHtml('### Three ##')).toBe('<h3>Three</h3>');
  });

  it('wraps paragraphs and joins soft breaks', () => {
    expect(markdownToHtml('line one\nline two')).toBe('<p>line one<br>line two</p>');
  });

  it('renders strong and emphasis', () => {
    expect(markdownToHtml('**bold** and *italic*')).toBe('<p><strong>bold</strong> and <em>italic</em></p>');
    expect(markdownToHtml('__under__ _snake_')).toBe('<p><strong>under</strong> <em>snake</em></p>');
  });

  it('renders links and images', () => {
    expect(markdownToHtml('[shop](https://shop.test)')).toBe('<p><a href="https://shop.test">shop</a></p>');
    expect(markdownToHtml('![logo](https://cdn.test/logo.png)')).toBe(
      '<p><img alt="logo" src="https://cdn.test/logo.png"></p>'
    );
  });

  it('keeps code spans verbatim and fenced blocks escaped', () => {
    expect(markdownToHtml('run `npm install` now')).toBe('<p>run <code>npm install</code> now</p>');
    expect(markdownToHtml('```\n<b>raw</b>\n```')).toBe('<pre><code>&lt;b&gt;raw&lt;/b&gt;</code></pre>');
  });

  it('renders bullet and numbered lists', () => {
    expect(markdownToHtml('- one\n- two')).toBe('<ul><li>one</li><li>two</li></ul>');
    expect(markdownToHtml('1. one\n2. two')).toBe('<ol><li>one</li><li>two</li></ol>');
  });

  it('renders blockquotes and rules', () => {
    expect(markdownToHtml('> quoted')).toBe('<blockquote><p>quoted</p></blockquote>');
    expect(markdownToHtml('---')).toBe('<hr>');
  });

  it('escapes html in the source', () => {
    expect(markdownToHtml('<script>alert(1)</script>')).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
  });

  // Regression tests for the private disclosure of 2026-12-24 (CWE-835 / CWE-1333):
  // the paragraph fallback must always consume its first line, and the heading
  // expression must not backtrack over blank runs.
  it('renders block-lookalike lines as paragraph text instead of spinning', () => {
    expect(markdownToHtml('a\n```c++')).toBe('<p>a</p>\n<p>```c++</p>');
    expect(markdownToHtml('```js title')).toBe('<p>```js title</p>');
    expect(markdownToHtml('> ```c++')).toBe('<blockquote><p>```c++</p></blockquote>');
    expect(markdownToHtml('# a\u2028x')).toBe('<p># a\u2028x</p>');
    expect(markdownToHtml('# a\u2029x')).toBe('<p># a\u2029x</p>');
  });

  it('renders every paragraph line, so repeated stall lines terminate', () => {
    expect(markdownToHtml('```c++\n'.repeat(1000))).toBe('<p>```c++</p>\n'.repeat(999) + '<p>```c++</p>');
  });

  it('parses a heading line with a long blank run without exponential cost', () => {
    const line = '# a' + ' '.repeat(4000) + 'x';
    expect(markdownToHtml(line)).toBe(`<h1>${line.slice(2)}</h1>`);
  });

  it('keeps heading text semantics for hash runs and blanks', () => {
    expect(markdownToHtml('## foo ###')).toBe('<h2>foo</h2>');
    expect(markdownToHtml('## foo # bar')).toBe('<h2>foo # bar</h2>');
    expect(markdownToHtml('## ###')).toBe('<h2></h2>');
    expect(markdownToHtml('#')).toBe('<p>#</p>');
    expect(markdownToHtml('####### seven')).toBe('<p>####### seven</p>');
  });
});
