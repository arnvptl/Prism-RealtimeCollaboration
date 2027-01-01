import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/server.ts'],
  outDir: 'dist',
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  sourcemap: true,
  clean: true,
  splitting: false,
  // Workspace packages are devDependencies that export raw TypeScript sources,
  // so they must be bundled into dist/server.js. Everything listed in
  // `dependencies` stays external and is resolved from node_modules at runtime.
  noExternal: [/^@collab\//],
});
