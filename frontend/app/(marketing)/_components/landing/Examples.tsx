import Link from 'next/link'

import { EXAMPLE_CARDS } from './content'

import styles from '@/components/landing/Landing.module.css'

export function Examples() {
  return (
    <section className={styles.section} id="examples">
      <div className={styles.container}>
        <div className={styles.eyebrow}>What people wait for</div>
        <h2 className={styles.sectionHeading}>
          If it shows up on the web,{' '}
          <span className={styles.sectionHeadingAccent}>
            webwhen can wait for it.
          </span>
        </h2>
        <div className={styles.cases}>
          {EXAMPLE_CARDS.map((card) => (
            <Link key={card.tag} href="/sign-up" className={styles.exampleCard}>
              <div className={styles.caseTag}>{card.tag}</div>
              <p className={styles.caseQuestion}>{card.prompt}</p>
              <div className={styles.caseResult}>
                <span>you get an email with the answer</span>
                <span aria-hidden="true">→</span>
              </div>
            </Link>
          ))}
        </div>
      </div>
    </section>
  )
}

export default Examples
