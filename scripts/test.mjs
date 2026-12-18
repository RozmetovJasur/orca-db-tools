// Runs the TypeScript tests: bundles each with esbuild into .test-build/ and hands them to node --test.
//   node scripts/test.mjs                 every test under tests/unit and tests/db
//   node scripts/test.mjs introspect ddl  only files whose name contains one of these words
// Database tests use the throwaway servers of scripts/test-dbs.sh and are skipped when those are down.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'

const words = process.argv.slice(2)
const files = ['tests/unit', 'tests/db'].flatMap((d) => readdirSync(d).filter((f) => f.endsWith('.test.ts')).map((f) => path.join(d, f)))
  .filter((f) => !words.length || words.some((w) => path.basename(f).includes(w)))
if (!files.length) { console.error('no matching tests'); process.exit(1) }
// A folder per process: several runs at once must not overwrite each other
const out = `.test-build/${process.pid}`
mkdirSync(out, { recursive: true })
await build({ entryPoints: files, outdir: out, outbase: 'tests', bundle: true, platform: 'node', format: 'esm', target: 'node20', packages: 'external', outExtension: { '.js': '.mjs' }, sourcemap: 'inline', logLevel: 'error' })
const r = spawnSync(process.execPath, ['--enable-source-maps', '--test', '--test-reporter=spec', ...files.map((f) => path.join(out, path.relative('tests', f).replace(/\.ts$/, '.mjs')))], { stdio: 'inherit' })
spawnSync('rm', ['-rf', out])
process.exit(r.status ?? 1)
