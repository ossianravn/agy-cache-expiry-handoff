// Builds self-contained distribution bundles under `dist/` (committed to git so
// `agy plugin install` requires zero build or npm install steps) plus test builds.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const distDir = path.join(root, 'dist')
const testOutDir = path.join(root, 'dist-test')

fs.mkdirSync(distDir, { recursive: true })

// 1. Bundle browser UI and inline JS + CSS into a single self-contained HTML file (strict CSP compliant).
const uiBuild = await esbuild.build({
  entryPoints: [path.join(root, 'src/ui/app.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
})

const uiJs = uiBuild.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>')
const uiCss = fs.readFileSync(path.join(root, 'src/ui/styles.css'), 'utf8')
const uiTemplate = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8')

const finalHtml = uiTemplate
  .replace('/* __INLINE_CSS__ */', () => uiCss)
  .replace('/* __INLINE_JS__ */', () => uiJs)

fs.writeFileSync(path.join(distDir, 'app.html'), finalHtml, 'utf8')

// 2. Bundle MCP App server (includes @modelcontextprotocol/sdk + zod -> zero runtime deps).
await esbuild.build({
  entryPoints: [path.join(root, 'src/server/index.ts')],
  outfile: path.join(distDir, 'server.mjs'),
  bundle: true,
  minify: true,
  format: 'esm',
  platform: 'node',
  target: ['node20'],
  banner: {
    // Allow CJS deps bundled inside ESM to use require() if needed.
    js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);',
  },
})

// 3. Bundle fast zero-dep lifecycle hook script (`hooks.json`).
await esbuild.build({
  entryPoints: [path.join(root, 'src/hook/index.ts')],
  outfile: path.join(distDir, 'hook.mjs'),
  bundle: true,
  minify: true,
  format: 'esm',
  platform: 'node',
  target: ['node20'],
})

// 4. Bundle background sidecar script (`sidecars/monitor/sidecar.json`).
await esbuild.build({
  entryPoints: [path.join(root, 'src/sidecar/index.ts')],
  outfile: path.join(distDir, 'sidecar.mjs'),
  bundle: true,
  minify: true,
  format: 'esm',
  platform: 'node',
  target: ['node20'],
})

// 5. Bundle tests into dist-test/ if present.
const testsDir = path.join(root, 'tests')
if (fs.existsSync(testsDir)) {
  const testFiles = fs
    .readdirSync(testsDir)
    .filter(f => f.endsWith('.test.ts'))
    .map(f => path.join(testsDir, f))

  if (testFiles.length > 0) {
    fs.mkdirSync(testOutDir, { recursive: true })
    await esbuild.build({
      entryPoints: testFiles,
      outdir: testOutDir,
      outExtension: { '.js': '.mjs' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: ['node20'],
    })
  }
}

const sizes = ['app.html', 'server.mjs', 'hook.mjs', 'sidecar.mjs'].map(f => {
  const bytes = fs.statSync(path.join(distDir, f)).size
  return `${f} (${(bytes / 1024).toFixed(1)} KB)`
})
console.log('Built:', sizes.join(', '))
