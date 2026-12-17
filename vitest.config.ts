import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // The live server runs `npm test` on update, on a machine shared with other test runs: more workers ran it out of
    // memory, and under load the default 5 s timeout fails random tests.
    maxWorkers: 4,
    testTimeout: 30_000,
    globalSetup: ['./test/global-setup.ts'],
    // Fixtures use https://github.com/... origins to get a repoSlug, and the engine really fetches from and pushes to
    // `origin`. Git may only talk to local remotes here, so no test reaches GitHub or runs the real `gh` as git's
    // credential helper.
    // Bitbucket credentials are blanked: the live service runs this suite with its own environment, and no test may
    // read its secrets file or pick up its real keys (tests pass the env they want explicitly).
    env: { GIT_ALLOW_PROTOCOL: 'file', SDLC_SECRETS_FILE: '', BITBUCKET_EMAIL: '', BITBUCKET_API_TOKEN: '' },
  },
});
