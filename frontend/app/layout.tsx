import type { Metadata } from 'next'
import type { ReactNode } from 'react'
import './globals.css'
import { OrganizationJsonLd } from '../components/seo/OrganizationJsonLd'
import { PostHogProvider } from '../components/analytics/PostHogProvider'
import { getSiteOrigin } from '../lib/api/origin'
import { SITE_DESCRIPTION, SITE_TITLE } from '../lib/seo/siteCopy'

// Root metadata — per-page metadata in (marketing)/* and (app)/* overrides
// title via `template`. See app/(marketing)/page.tsx etc.
export const metadata: Metadata = {
  title: {
    default: SITE_TITLE,
    template: '%s · webwhen',
  },
  description: SITE_DESCRIPTION,
  metadataBase: new URL(getSiteOrigin()),
}

// Root layout intentionally does NOT mount <ClerkProvider>. The (app) and
// (auth) route-group layouts mount it; marketing routes therefore SSR to HTML
// containing zero Clerk JS, so marketing pages ship without Clerk runtime.
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <OrganizationJsonLd />
      </head>
      <body>
        <PostHogProvider>{children}</PostHogProvider>
      </body>
    </html>
  )
}
