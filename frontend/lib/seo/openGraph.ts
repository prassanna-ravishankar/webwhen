import type { Metadata } from 'next'
import { siteUrl } from '../api/origin'

const SHARE_IMAGE = '/og-image.webp'

interface SharedPage {
  title: string
  description: string
  /** Site path, e.g. `/compare/foo`; made absolute here. */
  path: string
  type?: 'website' | 'article'
}

/**
 * Open Graph metadata for a page, with the shared share image. Every page's
 * `openGraph` goes through here: a page's `openGraph` replaces the layout's
 * whole, so a page that builds its own drops the image. Pages set no `twitter`
 * block; Next derives a `summary_large_image` card from this.
 */
export function openGraph({
  title,
  description,
  path,
  type = 'website',
}: SharedPage): NonNullable<Metadata['openGraph']> {
  return {
    type,
    url: siteUrl(path),
    title,
    description,
    images: [siteUrl(SHARE_IMAGE)],
  }
}
