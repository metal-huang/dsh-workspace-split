/**
 * Pre-publish npm package surface gate for @metal-huang/dsh-workspace-split.
 *
 * Verifies metadata (author, homepage, bugs, repository, license), enforces a
 * single English README.md at package root (no README.<lang>.md), and inspects
 * the real tarball produced by `npm pack --ignore-scripts`.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PKG_DIR = join(REPO_ROOT, 'packages', 'dsh-workspace-split')
const SECONDARY_README_RE = /^readme\..+\.(md|markdown|txt)$/i
const errors = []

function fail(msg) {
  errors.push(msg)
}

const pkg = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'))

const authorName =
  typeof pkg.author === 'string' ? pkg.author.trim() : String(pkg.author?.name || '').trim()
if (!authorName) fail('package.json: missing non-empty author')
if (typeof pkg.homepage !== 'string' || !/^https:\/\//.test(pkg.homepage)) {
  fail('package.json: missing https:// homepage')
}
const bugsUrl = typeof pkg.bugs === 'string' ? pkg.bugs : pkg.bugs?.url
if (typeof bugsUrl !== 'string' || !/^https:\/\//.test(bugsUrl)) {
  fail('package.json: missing https:// bugs.url')
}
if (!pkg.repository?.url) fail('package.json: missing repository.url')
if (!pkg.license) fail('package.json: missing license')

const rootFiles = readdirSync(PKG_DIR, { withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => e.name)
if (!rootFiles.includes('README.md')) fail('package root: missing English README.md')
if (!rootFiles.includes('LICENSE')) fail('package root: missing LICENSE')
const diskSecondary = rootFiles.filter((f) => SECONDARY_README_RE.test(f))
if (diskSecondary.length > 0) {
  fail(`package root: secondary README not allowed (${diskSecondary.join(', ')})`)
}
if (!existsSync(join(PKG_DIR, 'client.js'))) {
  fail('package root: missing built client.js (run `pnpm run build` first)')
}

const tmpRel = `.tmp-check-pack-${process.pid}`
const tmpAbs = join(PKG_DIR, tmpRel)
mkdirSync(tmpAbs, { recursive: true })
try {
  const packRes = spawnSync('npm', ['pack', '--ignore-scripts', '--pack-destination', tmpRel], {
    cwd: PKG_DIR,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  })
  if (packRes.status !== 0) {
    fail(`npm pack failed: ${(packRes.stderr || packRes.stdout || '').trim()}`)
  } else {
    const tgzName = readdirSync(tmpAbs).find((f) => f.endsWith('.tgz'))
    if (!tgzName) {
      fail('npm pack produced no .tgz tarball')
    } else {
      const tarOut = execFileSync('tar', ['-tzf', `${tmpRel}/${tgzName}`], {
        cwd: PKG_DIR,
        encoding: 'utf8',
      })
      const entries = tarOut
        .split(/\r?\n/)
        .map((line) => line.trim().replace(/^package\//, ''))
        .filter(Boolean)
      const entrySet = new Set(entries)
      for (const required of [
        'package.json',
        'README.md',
        'LICENSE',
        'index.js',
        'client.js',
        'cordis.patch.yml',
      ]) {
        if (!entrySet.has(required)) fail(`tarball missing required entry: ${required}`)
      }
      const tarSecondary = entries.filter((p) => !p.includes('/') && SECONDARY_README_RE.test(p))
      if (tarSecondary.length > 0) {
        fail(`tarball contains secondary README: ${tarSecondary.join(', ')}`)
      }
      if (errors.length === 0) {
        console.log(`check:pack ok (${pkg.name}@${pkg.version}, ${entries.length} tarball entries)`)
      }
    }
  }
} finally {
  rmSync(tmpAbs, { recursive: true, force: true, maxRetries: 3 })
}

if (errors.length > 0) {
  console.error(`\ncheck:pack failed (${errors.length}):`)
  for (const err of errors) console.error(`  ✗ ${err}`)
  process.exit(1)
}
