import type { Metadata } from 'next'

import { WaitlistRoute } from './WaitlistRoute'
import { openGraph } from '../../../lib/seo/openGraph'

const DESCRIPTION =
  "webwhen is at capacity for now. Leave your email and you'll hear when a spot opens."

export const metadata: Metadata = {
  // Root layout template (`%s · webwhen`) appends the brand suffix.
  title: 'Join the waitlist',
  description: DESCRIPTION,
  alternates: {
    canonical: '/waitlist',
  },
  openGraph: openGraph({
    title: 'Join the waitlist · webwhen',
    description: DESCRIPTION,
    path: '/waitlist',
  }),
}

export default function WaitlistRoutePage() {
  return <WaitlistRoute />
}
