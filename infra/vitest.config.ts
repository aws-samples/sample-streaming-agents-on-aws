import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    // `cdk.out` contains asset-staged copies of the frontend source tree
    // (DockerImageAsset). Its test files have already been executed in their
    // own package — don't re-collect them from the staged copy here.
    exclude: ['**/node_modules/**', '**/cdk.out/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
    },
  },
});
