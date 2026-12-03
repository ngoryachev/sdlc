import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['./test/global-setup.ts'],
    // Fixtures use https://github.com/... origins to get a repoSlug, and the engine really fetches from and pushes to
    // `origin`. Git may only talk to local remotes here, so no test reaches GitHub or runs the real `gh` as git's
    // credential helper.
    env: { GIT_ALLOW_PROTOCOL: 'file' },
  },
});
