import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    server: 'src/server.ts',
    'migrate-cli': 'src/migrate-cli.ts',
  },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  sourcemap: true,
  clean: true,
  // Workspace libraries live in devDependencies on purpose: they are
  // source-only TypeScript and get bundled here. Runtime npm dependencies stay
  // external and are installed by pnpm in the image.
  noExternal: [/^@collab\//],
});
