import type { Metadata } from 'next'
import { siteUrl } from '../api/origin'

// public/og-image.webp is 2400x1260.
const SHARE_IMAGE = {
  path: '/og-image.webp',
  width: 2400,
  height: 1260,
  alt: 'webwhen: Get notified when it matters.',
}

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
    images: [
      {
        url: siteUrl(SHARE_IMAGE.path),
        width: SHARE_IMAGE.width,
        height: SHARE_IMAGE.height,
        alt: SHARE_IMAGE.alt,
      },
    ],
  }
}
