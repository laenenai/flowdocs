import { readFile } from 'node:fs/promises';

import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  dts: false,
  clean: true,
  banner: { js: '#!/usr/bin/env node' },
  esbuildPlugins: [
    {
      // The entry file has a shebang and tsup adds one via `banner`. esbuild
      // preserves the source shebang, so strip it here to avoid emitting two.
      name: 'strip-entry-shebang',
      setup(build) {
        build.onLoad({ filter: /src[\\/]index\.ts$/ }, async (args) => {
          const source = await readFile(args.path, 'utf8');
          return {
            contents: source.replace(/^#![^\n]*\r?\n/, ''),
            loader: 'ts',
          };
        });
      },
    },
  ],
});
