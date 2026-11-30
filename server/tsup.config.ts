import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  sourcemap: true,
  clean: true,
  // The shared package ships TypeScript source (an "internal package"), so it is bundled in.
  noExternal: ['@live-activity/shared'],
});
