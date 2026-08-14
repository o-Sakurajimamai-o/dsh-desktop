'use strict'

/**
 * Locating an installed @deepseek-ai/dsh.
 *
 * Shared by the main process (which needs `lib/bin.js` to boot the host) and
 * the icon generator (which needs the web frontend's favicon). Both answer the
 * same question — where did this machine put dsh? — so the candidate list
 * lives in one place.
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

/**
 * Candidate `node_modules` roots that could hold dsh, best first: the npm
 * global prefix, a node-adjacent install, then the npx cache.
 * @param {string} [nodeExe] absolute path to node, when known.
 * @returns {string[]}
 */
function moduleRoots(nodeExe) {
  const roots = []

  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'npm', 'node_modules'))
  if (nodeExe) roots.push(path.join(path.dirname(nodeExe), 'node_modules'))
  if (process.env.npm_config_prefix) roots.push(path.join(process.env.npm_config_prefix, 'node_modules'))
  roots.push(path.join(os.homedir(), '.npm-global', 'node_modules'))
  roots.push('/usr/local/lib/node_modules', '/usr/lib/node_modules')

  // npx keeps one directory per resolved tree; prefer the most recent.
  const npxCache = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'npm-cache', '_npx')
    : path.join(os.homedir(), '.npm', '_npx')
  try {
    const cached = fs.readdirSync(npxCache, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(npxCache, entry.name, 'node_modules'))
      .filter((dir) => fs.existsSync(dir))
      .map((dir) => ({ dir, mtime: fs.statSync(dir).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    roots.push(...cached.map((entry) => entry.dir))
  } catch { /* no npx cache is fine */ }

  return roots
}

/**
 * Resolve a file inside a @deepseek-ai package.
 *
 * Each root is tried twice: hoisted at the root itself, and nested under
 * `@deepseek-ai/dsh/node_modules` — npm leaves dsh's own scoped dependencies
 * there rather than hoisting them alongside it.
 *
 * @param {string} relative e.g. `@deepseek-ai/dsh/lib/bin.js`.
 * @param {string} [nodeExe] absolute path to node, when known.
 * @returns {string | null} the first existing path, or null.
 */
function resolveDshFile(relative, nodeExe) {
  for (const root of moduleRoots(nodeExe)) {
    const candidates = [
      path.join(root, relative),
      path.join(root, '@deepseek-ai', 'dsh', 'node_modules', relative),
    ]
    const hit = candidates.find((file) => fs.existsSync(file))
    if (hit) return hit
  }
  return null
}

const DSH_BIN = path.join('@deepseek-ai', 'dsh', 'lib', 'bin.js')
const DSH_FAVICON = path.join('@deepseek-ai', 'dsh-web-frontend', 'dist', 'favicon.svg')

module.exports = { moduleRoots, resolveDshFile, DSH_BIN, DSH_FAVICON }
