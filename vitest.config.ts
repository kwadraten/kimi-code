import { defineConfig } from 'vitest/config';
import { kimiCodeProjects } from './apps/kimi-code/vitest.projects';
import { TimedSequencer } from './scripts/vitest-shards.mjs';

export default defineConfig({
  test: {
    sequence: { sequencer: TimedSequencer },
    projects: [
      'packages/*/vitest.config.ts',
      ...kimiCodeProjects,
      'tests/scenarios',
    ],
    coverage: {
      provider: 'v8',
      include: [
        'packages/*/src/**/*.ts',
        'apps/*/src/**/*.ts',
      ],
      exclude: ['**/*.test.ts', '**/*.spec.ts', '**/dist/**'],
      reporter: ['text', 'html'],
    },
  },
});
