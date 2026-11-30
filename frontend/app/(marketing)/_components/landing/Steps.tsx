import styles from '@/components/landing/Landing.module.css'

export function Steps() {
  return (
    <section className={styles.section} id="how">
      <div className={styles.container}>
        <div className={styles.eyebrow}>How it works</div>
        <h2 className={styles.sectionHeading}>
          Ask once.{' '}
          <span className={styles.sectionHeadingAccent}>
            webwhen keeps checking for you.
          </span>
        </h2>
        <div className={styles.steps}>
          <div className={styles.step}>
            <div className={styles.stepNum}>01 / write it</div>
            <h3 className={styles.stepHeading}>Write what you&apos;re waiting for.</h3>
            <p className={styles.stepBody}>
              Type it the way you&apos;d say it to a friend. There are no
              settings to learn.
            </p>
            <div className={styles.stepHint}>
              Email me when BBC Proms 2027 tickets go on sale.
            </div>
          </div>
          <div className={styles.step}>
            <div className={styles.stepNum}>02 / it checks</div>
            <h3 className={styles.stepHeading}>webwhen keeps checking, so you don&apos;t.</h3>
            <p className={styles.stepBody}>
              It looks across the web right away, then checks again on its own
              schedule: sooner when something looks close, later when nothing
              is moving.
            </p>
            <div className={styles.stepHint}>
              first check right away · then on its own schedule
            </div>
          </div>
          <div className={styles.step}>
            <div className={styles.stepNum}>03 / the email</div>
            <h3 className={styles.stepHeading}>You get an email when it happens.</h3>
            <p className={styles.stepBody}>
              The email tells you what happened and, where it can, links to
              where webwhen found it. No daily digests in between.
            </p>
            <div className={styles.stepHint}>
              quiet until <span className={styles.stepHintEm}>the moment</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

export default Steps
