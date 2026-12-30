import type { MetadataRoute } from 'next'
import { publicWatchPath } from '@/lib/watchRoutes'
import { PUBLIC_ROUTES } from '../lib/publicRoutes'
import { fetchPublicTasksList } from '../lib/api/public'
import { fetchChangelog } from '../lib/api/changelog'
import { siteUrl } from '../lib/api/origin'

// Single source-of-truth sitemap, served at /sitemap.xml. Replaces the
// previous split between backend's /sitemap.xml (index) + /sitemap-dynamic.xml
// (DB-derived) and frontend's /sitemap-static.xml (enumerated routes). Next's
// framework convention emits XML, content-type, and ETag for us; ISR handles
// freshness via `revalidate` below.

export const revalidate = 86400

// Public-tasks endpoint caps `limit` at 100 (server-side Pydantic validation).
// At current scale the public-task count is well under that; if it grows past
// 100, split into a sitemap-index with paged children (Next supports paged
// sitemaps via the `id` segment in `app/sitemap/[id]/sitemap.ts`).
const PUBLIC_TASK_LIMIT = 100

// `lastmod` is set only where a real date exists: the newest changelog entry
// and each public watch's `updated_at`. Other routes carry none, since a
// date that moves on every regeneration teaches crawlers to ignore it.
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [entries, tasks] = await Promise.all([
    // Same cadence as the public-tasks fetch, so this call doesn't make the
    // sitemap regenerate more often.
    fetchChangelog({ revalidate: 3600 }),
    // Falls back to [] if the backend is unreachable so a CI build never
    // breaks; ISR fills in once the API comes up.
    fetchPublicTasksList({ limit: PUBLIC_TASK_LIMIT }).catch(() => []),
  ])
  const changelogDate = latestDate(entries.map((entry) => entry.date))

  const enumerated: MetadataRoute.Sitemap = PUBLIC_ROUTES.map((route) => ({
    url: siteUrl(route.path),
    ...(route.path === '/changelog' && changelogDate
      ? { lastModified: changelogDate }
      : {}),
    priority: route.priority ?? 0.8,
  }))

  enumerated.push({ url: siteUrl('/explore'), priority: 0.8 })

  for (const task of tasks) {
    enumerated.push({
      url: siteUrl(publicWatchPath(task.id)),
      ...(task.updated_at ? { lastModified: new Date(task.updated_at) } : {}),
      priority: 0.6,
    })
  }

  return enumerated
}

/** Newest of the given `YYYY-MM-DD` dates, or undefined if there are none. */
function latestDate(dates: string[]): string | undefined {
  return dates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().at(-1)
}
