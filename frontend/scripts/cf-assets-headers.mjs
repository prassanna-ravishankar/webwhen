// Write .open-next/assets/_headers from next.config.js headers().
//
// On Workers, files under .open-next/assets (/_next/static/*, public/*) are
// served by the assets binding without running Next, so next.config headers
// never reach them: hashed chunks would lose their immutable Cache-Control and
// every asset its security headers. Workers Static Assets read a _headers file
// instead. Generating it from next.config keeps a single source of truth.

import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import nextConfig from '../next.config.js'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

// Next's `/:path*` suffix is the _headers `*` splat. Anything else would need a
// translation this script doesn't know, so refuse rather than guess.
const toPattern = (source) => {
  if (source === '/:path*') return '/*'
  const m = /^(\/[\w./-]*?)\/:path\*$/.exec(source)
  if (m) return `${m[1]}/*`
  throw new Error(`cf-assets-headers: no _headers pattern for ${source}`)
}

const rules = await nextConfig.headers()
for (const { source, has, missing } of rules) {
  if (has || missing) throw new Error(`cf-assets-headers: ${source} is conditional; _headers can't express it`)
}
const out = rules
  .map(({ source, headers }) =>
    [toPattern(source), ...headers.map(({ key, value }) => `  ${key}: ${value}`)].join('\n'),
  )
  .join('\n')

writeFileSync(path.join(root, '.open-next/assets/_headers'), `${out}\n`)
console.log(`cf-assets-headers: wrote ${rules.length} rules to .open-next/assets/_headers`)
