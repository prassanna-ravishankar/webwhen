// serveStaging in workerd (Miniflare, which wrangler runs), so HTMLRewriter and
// Response are the real ones. OpenNext and the assets binding are stubs.
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, describe, expect, it } from 'vitest'

import { ROBOTS } from './staging'

const here = path.dirname(fileURLToPath(import.meta.url))

const entry = `
import { serveStaging } from './staging'
const lookups = []
const html = (body) => new Response('<!DOCTYPE html><html><head><title>t</title></head><body>' + body + '</body></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
export default {
  async fetch(request, env) {
    const assets = {
      fetch: async (req) => { lookups.push(new URL(req.url).pathname)
        return new URL(req.url).pathname === '/_next/static/app.js'
          ? new Response('js', { headers: { 'content-type': 'text/javascript' } })
          : new Response('nf', { status: 404 }) },
    }
    const next = async (req) => new URL(req.url).pathname === '/api/x'
      ? Response.json({ ok: true })
      : html('<p>page</p>')
    const res = await serveStaging(request, { ...env, ASSETS: assets }, next)
    const out = new Response(res.body, res)
    out.headers.set('x-asset-lookups', String(lookups.splice(0).length))
    return out
  },
}`

async function worker(bindings: Record<string, string>) {
  const out = await build({
    stdin: { contents: entry, resolveDir: here, loader: 'js' },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  })
  const script = out.outputFiles[0].text
  return new Miniflare(
    convertV4MiniflareOptions({ modules: true, script, bindings, compatibilityDate: '2026-12-01' }),
  )
}

const staging = await worker({ NOINDEX: '1', BANNER: 'Staging' })
const production = await worker({})
afterAll(() => Promise.all([staging.dispose(), production.dispose()]))

const get = (mf: Miniflare, p: string, init?: RequestInit) => mf.dispatchFetch(`https://staging.webwhen.ai${p}`, init as never)

describe('staging marks', () => {
  it('marks a page with the header and one banner style in <head>', async () => {
    const res = await get(staging, '/')
    expect(res.headers.get('x-robots-tag')).toBe(ROBOTS)
    const body = await res.text()
    expect(body.match(/data-staging-banner/g)).toHaveLength(1)
    expect(body).toMatch(/<style data-staging-banner>body::before\{content:"Staging";.*<\/style><\/head><body><p>page<\/p>/)
  })

  it('marks an asset, served from the assets binding, without a banner', async () => {
    const res = await get(staging, '/_next/static/app.js')
    expect(res.headers.get('x-robots-tag')).toBe(ROBOTS)
    expect(await res.text()).toBe('js')
  })

  it('marks non-HTML responses and skips the asset lookup for a POST', async () => {
    const json = await get(staging, '/api/x')
    expect(json.headers.get('x-robots-tag')).toBe(ROBOTS)
    expect(await json.json()).toEqual({ ok: true })
    const post = await get(staging, '/api/x', { method: 'POST' })
    expect(post.headers.get('x-asset-lookups')).toBe('0')
    expect(post.headers.get('x-robots-tag')).toBe(ROBOTS)
  })

  it('leaves production untouched, with no asset lookup', async () => {
    const res = await get(production, '/')
    expect(res.headers.get('x-robots-tag')).toBeNull()
    expect(res.headers.get('x-asset-lookups')).toBe('0')
    expect(await res.text()).not.toContain('data-staging-banner')
  })

  it('escapes the banner text so it cannot leave the CSS string or the <style>', async () => {
    const hostile = await worker({ BANNER: 'a"b\\c</style><script>x</script>' })
    const body = await (await get(hostile, '/')).text()
    await hostile.dispose()
    expect(body).toContain('content:"a\\22 b\\5c c\\3c /style>\\3c script>x\\3c /script>"')
    expect(body).not.toContain('<script>')
  })
})
