import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server'
import { NextResponse } from 'next/server'

import { adminEnabled } from '@/lib/adminFlag'

// Only the authenticated app and the Clerk auth flows go through middleware
// — marketing routes (/, /explore, /tasks/[id], /compare/*, /use-cases/*,
// /concepts/*, /changelog, /terms, /privacy) intentionally bypass it.
//
// Rationale:
//   1. clerkMiddleware() requires CLERK_PUBLISHABLE_KEY at module init; if
//      the env var is missing every request 500s. Scoping the matcher to
//      auth-relevant paths means a missing key only breaks auth flows, not
//      the whole site.
//   2. Avoids paying the per-request Clerk overhead on routes that don't
//      need it. Matches the structural PR #337 invariant (marketing
//      surfaces never touch Clerk).
//   3. Sitemap/manifest/static-asset routes bypass naturally because they
//      don't match the matcher prefixes below.
const isProtectedRoute = createRouteMatcher([
  '/dashboard(.*)',
  '/settings(.*)',
  '/admin(.*)',
  '/welcome(.*)',
])

const isAdminRoute = createRouteMatcher(['/admin(.*)'])

// jwtKey: @clerk/nextjs never reads CLERK_JWT_KEY from env, so pass it here.
// With it, session tokens verify against the PEM key with no network call
// (a secret on the Cloudflare Worker). Unset (GKE), Clerk fetches JWKS as
// before.
export default clerkMiddleware(
  async (auth, req) => {
    // Hidden admin is a 404 before auth.protect(). A notFound() in the page
    // would stream the shell first and answer 200.
    if (!adminEnabled && isAdminRoute(req)) {
      return NextResponse.rewrite(new URL('/_not-found', req.url))
    }
    if (isProtectedRoute(req)) {
      await auth.protect()
    }
  },
  { jwtKey: process.env.CLERK_JWT_KEY },
)

export const config = {
  // Run middleware only for the authenticated app shell and Clerk's own
  // sign-in/sign-up/waitlist surfaces. Everything else (marketing, RSC
  // static pages, _next/*, /sitemap.xml, /manifest.webmanifest,
  // /favicon.ico) is naturally unmatched.
  matcher: [
    '/dashboard/:path*',
    '/dashboard',
    '/settings/:path*',
    '/settings',
    '/admin/:path*',
    '/admin',
    '/welcome',
    '/sign-in/:path*',
    '/sign-up/:path*',
    '/waitlist',
  ],
}
