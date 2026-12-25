import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRemoteRepo, testApp, tmpDir } from '../helpers.js';
import { createHttpApp } from '../../server/src/http/app.js';
import { CACHE_IMMUTABLE } from '../../server/src/http/static.js';

/** gzip on HTTP responses (never on the SSE stream) and Cache-Control on the built UI, through the real Hono app. */

const INDEX = `<!doctype html><html><head><title>sdlc</title><script type="module" src="/assets/index-abc123.js"></script></head><body><div id="root"></div><!-- ${'padding '.repeat(300)} --></body></html>\n`;
const ASSET = `console.log(${JSON.stringify('x'.repeat(10))});\n${'export const filler = "some repeated javascript text";\n'.repeat(80)}`;

function setup() {
  vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
  const dir = tmpDir('sdlc-compress-');
  const { repo, bare } = makeRemoteRepo(dir);
  const uiDist = path.join(dir, 'ui', 'dist');
  fs.mkdirSync(path.join(uiDist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(uiDist, 'index.html'), INDEX);
  fs.writeFileSync(path.join(uiDist, 'assets', 'index-abc123.js'), ASSET);
  const app = testApp(dir, new FakeRunner(() => ({ act: () => ({}) })), { server: { token: 'secret' } }, new FakeGitHub(bare));
  // enough events for /api/events/history to be well over the 1 KB compress threshold
  for (let i = 0; i < 30; i++) app.events.emit('engine.warning', { message: `warning number ${i}: something worth a line in the journal` });
  const hono = createHttpApp(app, { uiDist });
  const get = (url: string, headers: Record<string, string> = {}) => hono.request(url, { headers });
  return { app, uiDist, repo, get };
}

const AUTH = { authorization: 'Bearer secret' };
const GZIP = { 'accept-encoding': 'gzip' };
const body = async (res: Response) => Buffer.from(await res.arrayBuffer());

describe('HTTP compression', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('gzips a large JSON API response when the client accepts gzip, and leaves it identical otherwise', async () => {
    const { get } = setup();
    const plain = await get('/api/events/history', AUTH);
    expect(plain.status).toBe(200);
    expect(plain.headers.get('content-encoding')).toBeNull();
    const plainBody = await body(plain);
    expect(plainBody.length).toBeGreaterThan(1024);
    expect((JSON.parse(plainBody.toString('utf8')) as { events: unknown[] }).events).toHaveLength(30);

    const gz = await get('/api/events/history', { ...AUTH, ...GZIP });
    expect(gz.status).toBe(200);
    expect(gz.headers.get('content-encoding')).toBe('gzip');
    expect(gz.headers.get('content-length')).toBeNull();
    const gzBody = await body(gz);
    expect(gzBody.length).toBeLessThan(plainBody.length);
    expect(zlib.gunzipSync(gzBody).equals(plainBody)).toBe(true);
  });

  it('keeps /api/tasks JSON unchanged without Accept-Encoding, and gunzips to the same bytes with it', async () => {
    const { app, get, repo } = setup();
    for (let i = 0; i < 3; i++) await app.engine.createTask({ prompt: `task ${i} ${'long prompt '.repeat(40)}`, repoPath: repo, pipeline: 'auto', baseRemote: null, startAt: 'end' });
    const res = await get('/api/tasks', AUTH);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    const plain = await body(res);
    expect(plain.length).toBeGreaterThan(1024);
    const { tasks } = JSON.parse(plain.toString('utf8')) as { tasks: Array<{ id: string; status: string; initialPrompt: string }> };
    expect(tasks).toHaveLength(3);
    for (const t of tasks) { expect(typeof t.status).toBe('string'); expect(t.initialPrompt).toMatch(/^task \d long prompt/); }

    const gz = await get('/api/tasks', { ...AUTH, ...GZIP });
    expect(gz.headers.get('content-encoding')).toBe('gzip');
    expect(zlib.gunzipSync(await body(gz)).equals(plain)).toBe(true);
  });

  it('gzips a static asset and serves it byte-for-byte without Accept-Encoding', async () => {
    const { get, uiDist } = setup();
    const onDisk = fs.readFileSync(path.join(uiDist, 'assets', 'index-abc123.js'));
    expect(onDisk.length).toBeGreaterThan(1024);

    const plain = await get('/assets/index-abc123.js');
    expect(plain.status).toBe(200);
    expect(plain.headers.get('content-encoding')).toBeNull();
    expect((await body(plain)).equals(onDisk)).toBe(true);

    const gz = await get('/assets/index-abc123.js', GZIP);
    expect(gz.status).toBe(200);
    expect(gz.headers.get('content-encoding')).toBe('gzip');
    expect(zlib.gunzipSync(await body(gz)).equals(onDisk)).toBe(true);
  });

  it('never compresses the SSE stream: the first event arrives before the stream closes', async () => {
    const { app, get } = setup();
    const res = await get('/api/events', { ...AUTH, ...GZIP });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toContain('event: hello');
    await reader.cancel();
    // wake the handler's wait loop so it sees the abort now instead of on its 15 s ping timer
    app.events.emit('engine.warning', { message: 'after cancel' });
  });
});

describe('Cache-Control on the UI', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('marks found hashed assets immutable', async () => {
    const { get } = setup();
    for (const headers of [{}, GZIP]) {
      const res = await get('/assets/index-abc123.js', headers);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe(CACHE_IMMUTABLE);
      await res.arrayBuffer();
    }
  });

  it('serves index.html with no-cache for /, /index.html and SPA routes', async () => {
    const { get } = setup();
    for (const url of ['/', '/index.html', '/tasks/xyz']) {
      for (const headers of [{}, GZIP]) {
        const res = await get(url, headers);
        expect(res.status, url).toBe(200);
        expect(res.headers.get('cache-control'), url).toBe('no-cache');
        const raw = await body(res);
        const html = res.headers.get('content-encoding') === 'gzip' ? zlib.gunzipSync(raw) : raw;
        expect(html.toString('utf8'), url).toBe(INDEX);
      }
    }
  });

  it('a missing asset falls through to the SPA fallback without immutable', async () => {
    const { get } = setup();
    const res = await get('/assets/missing.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('cache-control')).not.toContain('immutable');
    expect(await res.text()).toBe(INDEX);
  });

  it('adds no Cache-Control to API responses', async () => {
    const { get } = setup();
    for (const [url, headers] of [['/api/health', {}], ['/api/tasks', AUTH], ['/api/events/history', { ...AUTH, ...GZIP }], ['/api/tasks', {}]] as const) {
      const res = await get(url, headers);
      expect(res.headers.get('cache-control'), url).toBeNull();
      await res.arrayBuffer();
    }
  });
});
