import { build } from 'esbuild';
import { types } from 'mime-types';
import { resolve } from 'node:path';

const debug = process.argv.includes('--debug');
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  outfile: 'dist/index.js',
  minify: !debug,
  sourcemap: debug,
  keepNames: debug,
  plugins: [
    {
      name: 'asset-content-types',
      setup(builder) {
        // Resolve extension conflicts once with the locked library. The action
        // only needs its final extension table, not the full MIME database.
        builder.onResolve({ filter: /^mime-types$/ }, ({ importer }) => {
          if (importer === resolve('src/upload-transport.ts'))
            return { path: 'types', namespace: 'mime' };
        });
        builder.onLoad({ filter: /.*/, namespace: 'mime' }, () => ({
          contents: JSON.stringify({ types }),
          loader: 'json',
        }));
      },
    },
  ],
});
