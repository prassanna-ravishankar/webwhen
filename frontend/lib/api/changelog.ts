import { PHASE_PRODUCTION_BUILD } from 'next/constants'
import type { ChangelogEntry } from '@/types/changelog'
import { apiUrl } from './origin'

// Fetched server-side with ISR (10min by default). The emitted JSON-LD is the
// #261 postcondition: at least one TechArticle item must appear in the
// rendered HTML.
//
// When the API can't be read:
// - During `next build`, read the fixture that scripts/sync-changelog-fixture.mjs
//   (prebuild) copies from cloudflare/webwhen/static/changelog.json. The Docker builder's
//   context is `frontend/` alone, so `../cloudflare/` isn't reachable from there.
// - At runtime, throw. The fixture isn't in the standalone image, and ISR keeps
//   serving the last good page when a revalidation throws, rather than caching
//   an empty changelog.
export async function fetchChangelog(
  options: { revalidate?: number } = {},
): Promise<ChangelogEntry[]> {
  try {
    const res = await fetch(apiUrl('/static/changelog.json'), {
      next: { revalidate: options.revalidate ?? 600 },
    })
    if (res.ok) {
      const data = (await res.json()) as ChangelogEntry[]
      if (Array.isArray(data) && data.length > 0) return data
    }
  } catch {
    // handled below
  }

  if (process.env.NEXT_PHASE !== PHASE_PRODUCTION_BUILD) {
    throw new Error('changelog unavailable from the API')
  }

  try {
    const { readFile } = await import('node:fs/promises')
    const path = await import('node:path')
    const fallbackPath = path.resolve(process.cwd(), '.changelog-fixture.json')
    const raw = await readFile(fallbackPath, 'utf-8')
    const data = JSON.parse(raw) as ChangelogEntry[]
    return Array.isArray(data) ? data : []
  } catch {
    return []
  }
}
