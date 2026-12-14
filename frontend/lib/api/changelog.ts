import type { ChangelogEntry } from '@/types/changelog'
import { apiUrl } from './origin'

// Fetched server-side with ISR (10min by default). The emitted JSON-LD is the #261
// postcondition — at least one TechArticle item must appear in the
// rendered HTML; the filesystem fallback below preserves that invariant
// when the backend HTTP endpoint isn't reachable during `next build`.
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
    // fall through to filesystem fallback
  }

  // Build-time fallback: scripts/sync-changelog-fixture.mjs (prebuild) copies
  // backend/static/changelog.json into frontend/.changelog-fixture.json before
  // `next build`. Resolving relative to ../backend/ doesn't work in the Docker
  // builder stage because the frontend image's build context is `frontend/`
  // alone — `../backend/` is outside the context.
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
