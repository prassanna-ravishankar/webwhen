// Staging marks for webwhen-web-staging, driven by vars that only env.staging
// sets (the top level has none, so production passes straight through):
//   NOINDEX="1"  every response carries X-Robots-Tag, assets included
//   BANNER=text  every HTML page shows a calm strip with that text
// Assets reach this code only with assets.run_worker_first (env.staging), so
// they are fetched here first and marked like everything else. The banner is a
// <style> in <head> drawing body::before: no element under <body>, so React's
// hydration never sees it, and prerendered pages get it too.

export interface StagingEnv {
  ASSETS: Fetcher
  NOINDEX?: string
  BANNER?: string
}

export const ROBOTS = 'noindex, nofollow'

// The banner text as a CSS string: quotes, backslashes, newlines and `<` (which
// could close the <style>) become CSS escapes.
const cssString = (text: string) =>
  `"${text.replace(/["\\\n\r<]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}"`

export const bannerStyle = (text: string) =>
  `<style data-staging-banner>body::before{content:${cssString(text)};display:block;` +
  'padding:6px 16px;background:var(--ww-ink-8,#F5F4F0);border-bottom:1px solid var(--ww-ink-6,#E5E5E2);' +
  'color:var(--ww-ink-3,#6B6B70);font:500 11px/1.4 var(--ww-font-mono,ui-monospace,monospace);' +
  'letter-spacing:.08em;text-transform:uppercase;text-align:center}</style>'

export async function serveStaging(
  request: Request,
  env: StagingEnv,
  next: (request: Request) => Promise<Response>,
): Promise<Response> {
  if (env.NOINDEX !== '1' && !env.BANNER) return next(request)
  const asset = ['GET', 'HEAD'].includes(request.method) ? await env.ASSETS.fetch(request) : null
  const served = asset && asset.status !== 404 ? asset : await next(request)
  let response = new Response(served.body, served)
  if (env.NOINDEX === '1') response.headers.set('X-Robots-Tag', ROBOTS)
  if (env.BANNER && response.headers.get('content-type')?.startsWith('text/html')) {
    const style = bannerStyle(env.BANNER)
    response = new HTMLRewriter()
      .on('head', { element: (head) => void head.append(style, { html: true }) })
      .transform(response)
  }
  return response
}
