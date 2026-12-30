import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'

import { MarketingLayout } from '../../_components/MarketingLayout'
import { breadcrumbJsonLd } from '../../_components/breadcrumbJsonLd'
import { cn } from '@/lib/utils'
import landingStyles from '@/components/landing/Landing.module.css'
import marketingStyles from '@/components/marketing/marketing.module.css'
import { CONCEPTS } from '@/data/concepts'
import { openGraph } from '../../../../lib/seo/openGraph'

interface PageProps {
  params: Promise<{ concept: string }>
}

export function generateStaticParams() {
  return Object.keys(CONCEPTS).map((concept) => ({ concept }))
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { concept } = await params
  const data = CONCEPTS[concept]
  if (!data) return { title: 'Not found', robots: { index: false } }
  return {
    title: { absolute: data.metaTitle },
    description: data.metaDescription,
    alternates: { canonical: `/concepts/${data.slug}` },
    openGraph: openGraph({
      title: data.metaTitle,
      description: data.metaDescription,
      path: `/concepts/${data.slug}`,
      type: 'article',
    }),
  }
}

export default async function ConceptPage({ params }: PageProps) {
  const { concept } = await params
  const data = CONCEPTS[concept]
  if (!data) notFound()

  const jsonLd = breadcrumbJsonLd([
    { name: 'Home', path: '/' },
    { name: 'Concepts', path: '/concepts' },
    { name: data.title, path: `/concepts/${data.slug}` },
  ])

  return (
    <MarketingLayout activePath="/concepts">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLd }}
      />

      <section className={cn(landingStyles.section, marketingStyles.articleHero)}>
        <div className={landingStyles.container}>
          <div className={marketingStyles.reading}>
            <div className={marketingStyles.articleHeroEyebrow}>Concept</div>
            <h1 className={marketingStyles.articleHeading}>{data.title}</h1>
            <p className={marketingStyles.articleLede}>{data.lede}</p>
          </div>
        </div>
      </section>

      <section className={landingStyles.section} style={{ paddingTop: 0 }}>
        <div className={landingStyles.container}>
          <div className={marketingStyles.reading}>
            {data.sections.map((section, i) => (
              <div key={i}>
                <h2>{section.heading}</h2>
                {section.paragraphs.map((para, j) => (
                  <p key={j}>{para}</p>
                ))}
              </div>
            ))}
          </div>
        </div>
      </section>

      {data.related && data.related.length > 0 && (
        <section className={cn(landingStyles.section, landingStyles.sectionAlt)}>
          <div className={landingStyles.container}>
            <div className={landingStyles.eyebrow}>Related</div>
            <h2 className={landingStyles.sectionHeading}>
              Keep{' '}
              <span className={landingStyles.sectionHeadingAccent}>reading.</span>
            </h2>
            <div className={landingStyles.cases}>
              {data.related.map((rel) => (
                <Link
                  href={rel.path}
                  key={rel.path}
                  className={landingStyles.caseCard}
                >
                  <div className={landingStyles.caseTag}>{rel.kind}</div>
                  <p className={landingStyles.caseQuestion}>{rel.title}</p>
                </Link>
              ))}
            </div>
          </div>
        </section>
      )}

      <section className={cn(landingStyles.section, landingStyles.cta)}>
        <div className={landingStyles.container}>
          <h2 className={landingStyles.ctaHeading}>
            What are you waiting{' '}
            <span className={landingStyles.heroEmber}>for</span>?
          </h2>
          <p className={landingStyles.ctaBody}>
            Free while in beta. One condition takes about 30 seconds to set up.
          </p>
          <Link
            href="/sign-up"
            className={cn(landingStyles.btn, landingStyles.btnPrimary, landingStyles.btnLg)}
          >
            Start watching{' '}
            <span style={{ fontFamily: 'var(--ww-font-mono)' }}>→</span>
          </Link>
        </div>
      </section>
    </MarketingLayout>
  )
}
