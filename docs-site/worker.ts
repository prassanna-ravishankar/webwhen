import { REDIRECTS } from './.vitepress/redirects'

type Env = { ASSETS: { fetch(request: Request): Promise<Response> } }

async function serve(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  const redirect = (target: string) =>
    Response.redirect('https://docs.webwhen.ai' + target + url.search, 301)

  if (url.hostname === 'docs.torale.ai') return redirect(path)
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
  }
  if (path === '/health') return new Response('healthy\n')
  if (/\/(?:\.|%2e)/i.test(path)) return new Response(null, { status: 403 })

  const clean = path === '/' || path === '/404.html' ? path : path.replace(/(\/|\.html)$/, '')
  const rule = REDIRECTS.find(r => r.kind === 'exact' ? clean === r.from : path.startsWith(r.prefix))
  if (rule) return rule.code === 410 ? new Response(null, { status: 410 }) : redirect(rule.to)
  if (clean !== path) return redirect(clean || '/')

  // Request exact files from the binding. Its automatic /index.html
  // canonicalization would conflict with our no-trailing-slash policy.
  const asset = (file: string) => {
    url.pathname = file.replaceAll('@', '%40')
    return env.ASSETS.fetch(new Request(url, request))
  }
  if (path === '/') return asset('/index.html')
  if (/\.[^/]+$/.test(path)) {
    const file = await asset(path)
    if (file.status !== 404) return file
  } else {
    const page = await asset(path + '.html')
    if (page.status !== 404) return page
    const index = await asset(path + '/index.html')
    if (index.status !== 404) return index
  }

  const missing = await env.ASSETS.fetch(new Request(url.origin + '/404.html'))
  return new Response(missing.body, { status: 404, headers: missing.headers })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const response = await serve(request, env)
    const headers = new Headers(response.headers)
    headers.set('X-Frame-Options', 'SAMEORIGIN')
    headers.set('X-Content-Type-Options', 'nosniff')
    headers.set('X-XSS-Protection', '1; mode=block')
    headers.set('Referrer-Policy', 'no-referrer-when-downgrade')
    if (response.status >= 400) {
      headers.set('Cache-Control', 'no-store')
    } else if (headers.get('Content-Type')?.startsWith('text/html')) {
      headers.set('Cache-Control', 'public, max-age=60, s-maxage=300')
    } else if (response.ok && /\.(js|css|png|jpe?g|gif|ico|svg|woff2?|ttf|eot)$/i.test(new URL(request.url).pathname)) {
      headers.set('Cache-Control', 'public, max-age=31536000, immutable')
    }
    return new Response(request.method === 'HEAD' ? null : response.body, { status: response.status, headers })
  },
}
