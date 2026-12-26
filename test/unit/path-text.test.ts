import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PathText } from '../../ui/src/components/PathText.js';

const html = (value: string, className?: string) => renderToStaticMarkup(createElement(PathText, { value, className }));

describe('PathText: a path that wraps only after a slash', () => {
  it('puts a <wbr> after every slash run, keeps the text and the full value in the tooltip', () => {
    const out = html('/home/u/.sdlc/repos/org-drivers-ed/mobile-flutter', 'mono');
    expect(out).toBe('<span class="path mono" title="/home/u/.sdlc/repos/org-drivers-ed/mobile-flutter">/<wbr/>home/<wbr/>u/<wbr/>.sdlc/<wbr/>repos/<wbr/>org-drivers-ed/<wbr/>mobile-flutter</span>');
    expect(out.replace(/<[^>]+>/g, '')).toBe('/home/u/.sdlc/repos/org-drivers-ed/mobile-flutter');
  });
  it('keeps "https://" together and has no <wbr> in a value without slashes', () => {
    expect(html('https://x.example/a')).toBe('<span class="path" title="https://x.example/a">https://<wbr/>x.example/<wbr/>a</span>');
    expect(html('main')).toBe('<span class="path" title="main">main</span>');
  });
  it('renders an empty value as an empty span instead of throwing', () => {
    expect(html('')).toBe('<span class="path" title=""></span>');
  });
  it('escapes markup in the value', () => {
    expect(html('a/<b>')).toBe('<span class="path" title="a/&lt;b&gt;">a/<wbr/>&lt;b&gt;</span>');
  });
});
