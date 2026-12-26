import { describe, it, expect } from 'vitest';
import { pathSegments } from '../../ui/src/lib/paths.js';

describe('pathSegments: where a long path may wrap', () => {
  it('cuts after every slash and keeps the slash on the left piece', () => {
    expect(pathSegments('/a/b/c')).toEqual(['/', 'a/', 'b/', 'c']);
    expect(pathSegments('/home/u/.sdlc/repos/org-drivers-ed/mobile-flutter')).toEqual(['/', 'home/', 'u/', '.sdlc/', 'repos/', 'org-drivers-ed/', 'mobile-flutter']);
  });
  it('keeps "https://" in one piece', () => {
    expect(pathSegments('https://example.atlassian.net/browse/X-1')).toEqual(['https://', 'example.atlassian.net/', 'browse/', 'X-1']);
  });
  it('leaves a string without slashes whole, and an empty string empty', () => {
    expect(pathSegments('feature-branch')).toEqual(['feature-branch']);
    expect(pathSegments('')).toEqual([]);
  });
  it('gives the input back when joined', () => {
    for (const s of ['/a/b/c', 'a/b/', '//x//y', 'https://github.com/o/r/pull/1#discussion_r1', 'sdlc/feature-t_1', '/', 'plain']) expect(pathSegments(s).join('')).toBe(s);
  });
});
