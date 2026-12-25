import fs from 'node:fs';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';

/** Vite puts a content hash in every file name under /assets: a file there never changes. */
export const CACHE_IMMUTABLE = 'public, max-age=31536000, immutable';
/** index.html names the current hashed assets: the browser must revalidate it on every load. */
export const CACHE_NO_CACHE = 'no-cache';

function cacheControlFor(reqPath: string, file: string): string | undefined {
  if (reqPath.startsWith('/assets/')) return CACHE_IMMUTABLE;
  if (path.basename(file) === 'index.html') return CACHE_NO_CACHE;
  return undefined;
}

/** Built UI: static files with cache headers, then the SPA fallback (index.html for any other GET). */
export function mountUi(hono: Hono, uiDist: string): void {
  // onFound runs after serveStatic has built its Response, so a header set there is lost; remember it and set it on c.res afterwards
  const found = new WeakMap<Context, string>();
  const statics = serveStatic({
    root: path.relative(process.cwd(), uiDist) || '.',
    onFound: (file, c) => { const cc = cacheControlFor(c.req.path, file); if (cc) found.set(c, cc); },
  });
  hono.use('/*', async (c, next) => {
    await next();
    const cc = found.get(c);
    if (cc) c.header('Cache-Control', cc);
  });
  hono.use('/*', statics);
  hono.get('*', (c) => {
    c.header('Cache-Control', CACHE_NO_CACHE);
    return c.html(fs.readFileSync(path.join(uiDist, 'index.html'), 'utf8'));
  });
}
