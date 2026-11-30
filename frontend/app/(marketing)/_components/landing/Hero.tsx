'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'

import { HERO_EXAMPLES as hero } from './content'
import { useLandingExamples } from './LandingExamplesContext'
import { cn } from '@/lib/utils'

import styles from '@/components/landing/Landing.module.css'

// === Cycle pacing ====================================================
// `IDLE_MS` is the dwell after a prompt is fully typed.
const IDLE_MS = 3000
const TYPE_MS_PER_CHAR = 28
const DELETE_MS_PER_CHAR = 18

type Phase = 'idle' | 'deleting' | 'typing'

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return false
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

export function Hero() {
  const { snapshot } = useLandingExamples()

  // Deterministic first paint: index 0, full prompt, idle phase.
  const [index, setIndex] = useState(0)
  const [paused, setPaused] = useState(false)
  const [phase, setPhase] = useState<Phase>('idle')
  const [typed, setTyped] = useState<string>(() => hero[0]?.prompt ?? '')

  const targetIndexRef = useRef(0)

  useEffect(() => {
    if (hero.length <= 1) return
    if (paused) return
    if (prefersReducedMotion()) {
      const id = window.setTimeout(() => {
        const next = (targetIndexRef.current + 1) % hero.length
        targetIndexRef.current = next
        setIndex(next)
        setTyped(hero[next]?.prompt ?? '')
      }, IDLE_MS + 1500)
      return () => window.clearTimeout(id)
    }

    let cancelled = false
    let timeoutId: number | undefined

    const tickDelete = () => {
      if (cancelled) return
      setTyped((prev) => {
        if (prev.length <= 1) {
          const next = (targetIndexRef.current + 1) % hero.length
          targetIndexRef.current = next
          setIndex(next)
          setPhase('typing')
          return ''
        }
        timeoutId = window.setTimeout(tickDelete, DELETE_MS_PER_CHAR)
        return prev.slice(0, -1)
      })
    }

    const tickType = () => {
      if (cancelled) return
      const target = hero[targetIndexRef.current]?.prompt ?? ''
      setTyped((prev) => {
        if (prev.length >= target.length) {
          setPhase('idle')
          return target
        }
        timeoutId = window.setTimeout(tickType, TYPE_MS_PER_CHAR)
        return target.slice(0, prev.length + 1)
      })
    }

    if (phase === 'idle') {
      timeoutId = window.setTimeout(() => {
        if (cancelled) return
        setPhase('deleting')
      }, IDLE_MS)
    } else if (phase === 'deleting') {
      timeoutId = window.setTimeout(tickDelete, DELETE_MS_PER_CHAR)
    } else if (phase === 'typing') {
      timeoutId = window.setTimeout(tickType, TYPE_MS_PER_CHAR)
    }

    return () => {
      cancelled = true
      if (timeoutId !== undefined) window.clearTimeout(timeoutId)
    }
  }, [phase, paused])

  const current = hero[index] ?? hero[0]
  const liveCount = snapshot.totalPublicConditions
  const isAnimating = phase !== 'idle'

  return (
    <section className={styles.hero}>
      <div className={cn(styles.container, styles.heroGrid)}>
        <div>
          <div className={styles.heroMeta}>
            <span className={styles.liveDot}></span>
            webwhen is watching {liveCount.toLocaleString('en-US')}{' '}
            {liveCount === 1 ? 'thing' : 'things'} right now
          </div>
          <h1 className={styles.heroTitle}>
            Stop checking. webwhen tells you{' '}
            <span className={styles.heroEmber}>when</span> it happens.
          </h1>
          <p className={styles.heroLede}>
            Tickets going on sale. A price drop on something you&apos;ve been
            eyeing. A release date finally announced. Write what you&apos;re
            waiting for in your own words. webwhen keeps checking the web and
            emails you when it happens.
          </p>
          <div className={styles.heroActions}>
            <Link
              href="/sign-up"
              className={cn(styles.btn, styles.btnPrimary, styles.btnLg)}
            >
              Start watching{' '}
              <span style={{ fontFamily: 'var(--ww-font-mono)' }}>→</span>
            </Link>
          </div>
        </div>
        <div
          onMouseEnter={() => setPaused(true)}
          onMouseLeave={() => setPaused(false)}
        >
          <div className={styles.composer}>
            <div className={styles.composerHead}>
              <span>new request</span>
              <span>in your own words</span>
            </div>
            <div className={styles.composerBody}>
              <p className={styles.composerPrompt} aria-hidden="true">
                {typed}
                <span
                  className={cn(
                    styles.composerCursor,
                    isAnimating && styles.composerCursorWorking,
                  )}
                ></span>
              </p>
              <span
                className={styles.srOnly}
                aria-live="polite"
                aria-atomic="true"
              >
                {phase === 'idle' ? current?.prompt ?? '' : ''}
              </span>
              <p className={styles.composerSub}>
                webwhen keeps checking and emails you when it happens.
              </p>
            </div>
            <div className={styles.composerFoot}>
              <div>
                <span className={styles.chip}>
                  {current?.tag ?? 'example'}
                </span>
              </div>
              <Link
                href="/sign-up"
                className={cn(styles.btn, styles.btnPrimary)}
                style={{ padding: '8px 14px' }}
              >
                Watch{' '}
                <span style={{ fontFamily: 'var(--ww-font-mono)' }}>→</span>
              </Link>
            </div>
          </div>
          <div className={styles.log}>
            {(current?.steps ?? []).map((step, i, arr) => {
              const isLast = i === arr.length - 1
              return (
                <div
                  key={`${index}-${i}`}
                  className={cn(styles.logItem, isLast && styles.logItemEmber)}
                >
                  <span className={styles.logItemTime}>{step.when}</span>
                  <span className={styles.logItemDot}></span>
                  <span className={styles.logItemBody}>{step.text}</span>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </section>
  )
}

export default Hero
