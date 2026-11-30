import type { Metadata } from 'next'

import { MarketingLayout } from './_components/MarketingLayout'
import { Hero } from './_components/landing/Hero'
import { Steps } from './_components/landing/Steps'
import { Cases } from './_components/landing/Cases'
import { Examples } from './_components/landing/Examples'
import { Faq } from './_components/landing/Faq'
import { Video } from './_components/landing/Video'
import { FAQ_ITEMS } from './_components/landing/content'
import { CTA } from './_components/landing/CTA'
import { LandingExamplesProvider } from './_components/landing/LandingExamplesContext'
import { SCHEMA_CONTEXT } from '../../lib/seo/jsonLd'
import { JsonLd } from '../../lib/seo/jsonLdComponent'
import { siteUrl } from '../../lib/api/origin'
import { SITE_DESCRIPTION, SITE_TITLE } from '../../lib/seo/siteCopy'
import { generateFAQStructuredData } from '@/utils/structuredData'

// Per lib/publicRoutes.ts: /, priority 1.0.
export const metadata: Metadata = {
  // absolute: skip the root "%s · webwhen" template, the title already
  // leads with the name.
  title: { absolute: SITE_TITLE },
  description: SITE_DESCRIPTION,
  alternates: { canonical: '/' },
  openGraph: {
    type: 'website',
    url: siteUrl('/'),
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    images: [siteUrl('/og-image.webp')],
  },
  twitter: {
    card: 'summary_large_image',
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    images: [siteUrl('/og-image.webp')],
  },
}

const softwareJsonLd = {
  '@context': SCHEMA_CONTEXT,
  '@type': 'SoftwareApplication',
  name: 'webwhen',
  applicationCategory: 'WebApplication',
  operatingSystem: 'Web',
  offers: {
    '@type': 'Offer',
    price: '0',
    priceCurrency: 'USD',
  },
  description: SITE_DESCRIPTION,
}

export default function LandingPage() {
  return (
    <MarketingLayout activePath="">
      <JsonLd data={softwareJsonLd} />
      <JsonLd data={generateFAQStructuredData(FAQ_ITEMS)} />
      <LandingExamplesProvider>
        <Hero />
        <Steps />
        <Video />
        <Examples />
        <Faq />
        <Cases />
        <CTA />
      </LandingExamplesProvider>
    </MarketingLayout>
  )
}
