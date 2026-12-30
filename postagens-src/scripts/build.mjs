// Junta tudo em api/postagens.mjs, o único arquivo que a Vercel executa.
import { build } from 'esbuild';
await build({
  entryPoints: ['src/vercel.ts'], outfile: '../api/postagens.mjs', bundle: true, platform: 'node', target: 'node22', format: 'esm', legalComments: 'none',
  banner: { js: "// Gerado por postagens-src/scripts/build.mjs. Não edite aqui.\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
