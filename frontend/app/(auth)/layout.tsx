import type { Metadata } from 'next'
import type { ReactNode } from 'react'
import { ClerkProvider } from '@clerk/nextjs'

// Clerk's <SignIn>/<SignUp> read cookies + must not be prerendered with a
// placeholder publishable key during build.
export const dynamic = 'force-dynamic'

// Sign-in, sign-up and the waitlist gate stay out of search results; links on
// them are still followed.
export const metadata: Metadata = {
  robots: { index: false, follow: true },
}


// The (auth) route group hosts Clerk's <SignIn> / <SignUp> catch-all surfaces.
// Wrapping in a centered card mirrors the App.tsx-era AuthLayout.
function AuthCard({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen flex items-center justify-center bg-muted/30">
      {children}
    </div>
  )
}

export default function AuthLayout({ children }: { children: ReactNode }) {
  if (process.env.NEXT_PUBLIC_WEBWHEN_NOAUTH === '1') {
    return <AuthCard>{children}</AuthCard>
  }
  return (
    <ClerkProvider waitlistUrl="/waitlist">
      <AuthCard>{children}</AuthCard>
    </ClerkProvider>
  )
}
