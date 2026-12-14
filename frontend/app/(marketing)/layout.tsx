import type { ReactNode } from 'react'

// Upper bound on ISR for every marketing page. Pages with no revalidate of
// their own are otherwise prerendered with `s-maxage=31536000`, which the CDN
// keeps for a year; their content changes only at deploy, so an hour is
// plenty. Pages that set a lower value (explore, changelog, watch pages) keep it.
export const revalidate = 3600

// Marketing route group. NO ClerkProvider, NO auth context. Pure RSC tree
// for SEO/LCP — Clerk SDK is never reachable from this subtree's chunks.
export default function MarketingLayout({ children }: { children: ReactNode }) {
  return <>{children}</>
}
