import { FAQ_ITEMS } from './content'

import styles from '@/components/landing/Landing.module.css'

export function Faq() {
  return (
    <section className={styles.section} id="faq">
      <div className={styles.container}>
        <div className={styles.eyebrow}>Questions</div>
        <h2 className={styles.sectionHeading}>Good to know.</h2>
        <dl className={styles.faq}>
          {FAQ_ITEMS.map((item) => (
            <div key={item.question} className={styles.faqItem}>
              <dt className={styles.faqQuestion}>{item.question}</dt>
              <dd className={styles.faqAnswer}>{item.answer}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  )
}

export default Faq
