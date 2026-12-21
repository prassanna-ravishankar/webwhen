// Run after docs:build, with wrangler dev --local --ip 127.0.0.1 --port 8787.
import assert from 'node:assert/strict'
import { get } from 'node:http'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { loadTsModule } from './_lib/load-ts.mjs'

const root = join(import.meta.dirname, '..')
const dist = join(root, '.vitepress/dist')
const { REDIRECTS } = await loadTsModule(join(root, '.vitepress/redirects.ts'))
// Wrangler rewrites same-host Location to the HTTP dev origin.
const canonical = 'http://docs.webwhen.ai'

async function check(path, status, host = 'docs.webwhen.ai', method = 'GET') {
  const response = await new Promise((resolve, reject) => {
    get({
      hostname: '127.0.0.1', port: process.argv[2] || 8787,
      path, method, headers: { Host: host }
    }, resolve).on('error', reject)
  })
  const chunks = []
  for await (const chunk of response) chunks.push(chunk)
  assert.equal(response.statusCode, status, host + path)
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  if (status >= 400) assert.equal(response.headers['cache-control'], 'no-store')
  return { headers: response.headers, body: Buffer.concat(chunks) }
}

const files = readdirSync(dist, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
for (const file of files) {
  const disk = join(file.parentPath, file.name)
  const path = disk.slice(dist.length).replace(/\/index\.html$/, '').replace(/\.html$/, '') || '/'
  const { headers, body } = await check(path, 200)
  assert(body.equals(readFileSync(disk)), path)
  if (file.name.endsWith('.html')) assert.match(headers['cache-control'], /s-maxage=300/)
  if (/\.(css|js)$/.test(path)) assert.match(headers['cache-control'], /immutable/)
}
for (const rule of REDIRECTS) {
  const paths = rule.kind === 'exact' ? [rule.from, rule.from + '/', rule.from + '.html']
    : [rule.prefix, rule.prefix + '/old']
  for (const path of paths) {
    const { headers } = await check(path + '?q=1', rule.code)
    if (rule.code === 301) assert.equal(headers.location, canonical + rule.to + '?q=1')
  }
}
for (const path of ['/api/', '/api.html']) {
  assert.equal((await check(path + '?q=1', 301)).headers.location, canonical + '/api?q=1')
}
assert.equal((await check('/api/?q=1', 301, 'docs.torale.ai')).headers.location, 'https://docs.webwhen.ai/api/?q=1')
assert.equal((await check('/health', 200)).body.toString(), 'healthy\n')
assert.equal((await check('/api', 200, 'docs.webwhen.ai', 'HEAD')).body.length, 0)
assert((await check('/missing', 404)).body.equals(readFileSync(join(dist, '404.html'))))
await check('/.hidden', 403)
console.log('Verified', files.length, 'files,', REDIRECTS.length, 'redirect rules, legacy host and error handling')
