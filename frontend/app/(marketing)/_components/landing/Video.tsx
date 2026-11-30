'use client'

import { useEffect, useRef, useState } from 'react'

import { cn } from '@/lib/utils'

import styles from '@/components/landing/Landing.module.css'

// Below-the-fold demo video. Nothing but the poster loads until the section
// nears the viewport: then the 12s cut autoplays muted on a loop. The full
// cut loads only when asked for. Phones get the 9:16 renders; the query
// matches the <=768px breakpoint in Landing.module.css that reshapes the frame.
const MOBILE_QUERY = '(max-width: 768px)'
const SRC = {
  short: { wide: '/video/landing-short-16x9.mp4', tall: '/video/landing-short-9x16.mp4' },
  full: { wide: '/video/landing-full-16x9.mp4', tall: '/video/landing-full-9x16.mp4' },
}

type Cut = 'short' | 'full'
type Shape = 'wide' | 'tall'

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

export function Video() {
  const frameRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const [cut, setCut] = useState<Cut | null>(null)
  const [shape, setShape] = useState<Shape>('wide')

  // Follow the viewport so the source always matches the frame's shape,
  // including after a phone rotates or a window crosses the breakpoint.
  useEffect(() => {
    const mq = window.matchMedia(MOBILE_QUERY)
    const sync = () => setShape(mq.matches ? 'tall' : 'wide')
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])

  // Attach the short cut once the frame is close to the viewport.
  useEffect(() => {
    const frame = frameRef.current
    if (!frame || prefersReducedMotion()) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setCut((prev) => prev ?? 'short')
          io.disconnect()
        }
      },
      { rootMargin: '200px 0px' },
    )
    io.observe(frame)
    return () => io.disconnect()
  }, [])

  const lastCut = useRef<Cut | null>(null)
  useEffect(() => {
    const video = videoRef.current
    if (!video || !cut) return
    // Keep the playhead when only the shape changed (both renders share a
    // timeline); start over when switching cuts.
    const resumeAt = lastCut.current === cut ? video.currentTime : 0
    lastCut.current = cut
    video.src = SRC[cut][shape]
    if (resumeAt > 0) video.currentTime = resumeAt
    video.play().catch(() => {
      // Autoplay refused (data saver, low-power mode): the poster stays.
    })
  }, [cut, shape])

  const full = cut === 'full'

  return (
    <section className={styles.section} id="video">
      <div className={styles.container}>
        <div className={styles.eyebrow}>See it work</div>
        <h2 className={styles.sectionHeading}>
          One request, start to finish.{' '}
          <span className={styles.sectionHeadingAccent}>Then four more.</span>
        </h2>
        <div ref={frameRef} className={styles.videoFrame}>
          <picture>
            <source media={MOBILE_QUERY} srcSet="/video/landing-poster-9x16.jpg" />
            <img
              src="/video/landing-poster-16x9.jpg"
              alt="Four webwhen requests side by side, each with the email it sent."
              className={styles.videoPoster}
              loading="lazy"
              decoding="async"
            />
          </picture>
          <video
            ref={videoRef}
            className={styles.video}
            muted
            playsInline
            loop={!full}
            controls={full}
            preload="none"
            aria-label="webwhen demo video. No sound."
          />
        </div>
        {!full && (
          <button
            type="button"
            className={cn(styles.btn, styles.btnSecondary, styles.videoButton)}
            onClick={() => setCut('full')}
          >
            Watch the full video · 38s
          </button>
        )}
      </div>
    </section>
  )
}

export default Video
