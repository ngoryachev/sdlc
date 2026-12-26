/**
 * A path, branch or URL cut after every run of slashes, each piece keeping its slashes: `/a/b/c` → `/`, `a/`, `b/`, `c`;
 * `https://x/y` → `https://`, `x/`, `y`. Joined, the pieces give the input back. `PathText` puts a line-break
 * opportunity between them, so a long path wraps at a separator instead of letter by letter.
 */
export function pathSegments(s: string): string[] {
  return s.match(/[^/]*\/+|[^/]+$/g) ?? [];
}
