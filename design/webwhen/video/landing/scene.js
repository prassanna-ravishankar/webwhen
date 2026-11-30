// webwhen landing video. One builder, four renders:
//   window.WW = { cut: 'full' | 'short', shape: 'wide' | 'tall' }
// Everything is deterministic: DOM is built once, the paused GSAP timeline
// owns every visible change, so any frame is a pure function of time.
(function () {
  const { cut, shape } = window.WW
  const root = document.getElementById('root')
  root.classList.add(shape)

  const MARK = `
    <svg viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <g stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" fill="none">
        <path d="M8.5 5 L23.5 5"/><path d="M8.5 27 L23.5 27"/>
        <path d="M9.5 5.5 C 9.5 11, 16 13.5, 16 16 C 16 18.5, 9.5 21, 9.5 26.5"/>
        <path d="M22.5 5.5 C 22.5 11, 16 13.5, 16 16 C 16 18.5, 22.5 21, 22.5 26.5"/>
      </g>
      <path class="top" d="M10.2 5.7 C 10.4 9.5, 13 12, 16 12.5 C 19 12, 21.6 9.5, 21.8 5.7 Z" fill="currentColor" opacity="0.62"/>
      <line class="stream" x1="16" y1="13" x2="16" y2="22" stroke="currentColor" stroke-width="1" stroke-linecap="round" opacity="0"/>
      <path class="pile" d="M11.6 25.4 C 12.8 23, 14.3 22, 16 22 C 17.7 22, 19.2 23, 20.4 25.4 Z" fill="currentColor" opacity="0.62"/>
      <circle class="ember" cx="16" cy="19" r="1.35" fill="#C9582A"/>
    </svg>`

  const PROMPT = 'Tell me if anyone applies for planning permission on Elm Road.'
  const FOUR = [
    { tag: 'Bills', prompt: 'Tell me what the April energy price cap is as soon as Ofgem announces it.', subj: 'Ofgem has announced the April price cap.', src: 'ofgem.gov.uk' },
    { tag: 'Tickets', prompt: 'Tell me when BBC Proms 2027 tickets go on sale.', subj: 'BBC Proms 2027 booking dates are out.', src: 'bbc.co.uk/proms' },
    { tag: 'Second-hand', prompt: 'Tell me when someone lists a pair of Quad ESL-57s on a hi-fi forum.', subj: 'A pair of Quad ESL-57s was just listed.', src: 'hi-fi forum · classifieds' },
    { tag: 'Announcements', prompt: 'Tell me when Apple announces the dates for WWDC 2027.', subj: 'Apple has announced the WWDC 2027 dates.', src: 'apple.com' },
  ]

  const chars = (text) => [...text].map((ch) => `<span class="c">${ch === ' ' ? ' ' : ch}</span>`).join('')

  root.innerHTML = `
    <section class="scene" id="hook">
      <div class="win">
        <div class="winbar"><i></i><i></i><i></i>
          <div class="url">council planning search</div>
          <svg class="refresh" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
        </div>
        <div class="winbody">
          <div class="wintitle">Planning applications</div>
          <div class="field"><span>Elm Road</span><span>search</span></div>
          <div class="empty">No new applications</div>
        </div>
      </div>
      <div class="big">Still checking?</div>
    </section>

    <section class="scene" id="compose">
      <div class="step">Ask once</div>
      <div class="composer">
        <div class="chead"><span>new request</span><span>in your own words</span></div>
        <div class="cbody">
          <p class="prompt">${chars(PROMPT)}<span class="cursor"></span></p>
          <p class="csub">webwhen keeps checking and emails you when it happens.</p>
        </div>
        <div class="cfoot">
          <span class="chip" id="chip">example · your street</span>
          <span class="btn" id="go">Watch →</span>
        </div>
      </div>
    </section>

    <section class="scene" id="wait">
      <div class="step">webwhen keeps checking</div>
      <div class="mark">${MARK}</div>
      <div class="tl">
        <div class="row"><span class="when">week 1</span><i></i><span>checked the council's planning pages · nothing new</span></div>
        <div class="row"><span class="when">week 2</span><i></i><span>checked again · nothing new</span></div>
        <div class="row hit"><span class="when">week 3</span><i></i><span>new application found</span></div>
      </div>
    </section>

    <section class="scene" id="mail">
      <div class="step">You get an email</div>
      <div class="later" id="later">3 weeks later</div>
      <div class="mail solo" data-hold>
        <div class="mfrom">${MARK}<b>webwhen</b><span>· just now</span></div>
        <div class="msubj">New planning application on Elm Road: a two-storey extension at no. 14.</div>
        <div class="mtext">It was submitted to the council this week. The plans and the comment deadline are on the application page.</div>
        <div class="msrc">Found on the council's planning portal →</div>
      </div>
    </section>

    <section class="scene" id="grid" data-hold>
      <div class="ghead">And whatever else <span class="em">you're</span> waiting for.</div>
      <div class="grid">
        ${FOUR.map((f, i) => `
          <div class="cell" id="cell${i}">
            <div class="ctag">${f.tag}</div>
            <div class="cprompt">${chars(f.prompt)}</div>
            <div class="cslot">
              <div class="checking">checking…</div>
              <div class="cmail">
                <div class="msubj">${f.subj}</div>
                <div class="msrc">${f.src} →</div>
              </div>
            </div>
          </div>`).join('')}
      </div>
    </section>

    <section class="scene" id="outro" data-hold>
      <div class="wm">${MARK}<span>webwhen</span></div>
      <div class="outline">Stop checking. webwhen tells you when it happens.</div>
      <div class="ourl">webwhen.ai · free while in beta</div>
    </section>
  `

  const tl = gsap.timeline({ paused: true })
  const $ = (s) => root.querySelector(s)
  const $$ = (s) => [...root.querySelectorAll(s)]
  const EASE = 'expo.out'

  const sceneIn = (id, t, d = 0.45) =>
    tl.fromTo(`#${id}`, { opacity: 0, y: 14 }, { opacity: 1, y: 0, duration: d, ease: EASE }, t)
  const sceneOut = (id, t, d = 0.3) => tl.to(`#${id}`, { opacity: 0, y: -10, duration: d, ease: 'power2.in' }, t)

  // Reveal characters of `el` one by one across [t, t + d].
  const type = (el, t, d) => {
    const cs = [...el.querySelectorAll('.c')]
    cs.forEach((c, i) => tl.set(c, { display: 'inline' }, t + (d * i) / cs.length))
  }
  const typed = (el, t) => tl.set(el.querySelectorAll('.c'), { display: 'inline' }, t)

  const press = (t) => {
    tl.to('#go', { y: 2, duration: 0.08 }, t).to('#go', { y: 0, duration: 0.12 }, t + 0.1)
    tl.set('#chip', { innerHTML: '<b>●</b> watching · first check now' }, t + 0.15)
  }

  // Hourglass "starting" cycle from motion.css, as GSAP, repeated `n` times.
  const hourglass = (t, n, cyc = 2.4) => {
    const m = '#wait .mark svg'
    for (let k = 0; k < n; k++) {
      const s = t + k * cyc
      tl.fromTo(`${m} .top`, { scaleY: 1 }, { scaleY: 0.05, transformOrigin: '50% 0%', duration: cyc * 0.95, ease: 'sine.inOut' }, s)
      tl.fromTo(`${m} .pile`, { scaleY: 0.1 }, { scaleY: 1, transformOrigin: '50% 100%', duration: cyc * 0.95, ease: 'sine.inOut' }, s)
      tl.fromTo(`${m} .stream`, { opacity: 0 }, { opacity: 0.55, duration: cyc * 0.08 }, s)
      tl.to(`${m} .stream`, { opacity: 0, duration: cyc * 0.08 }, s + cyc * 0.92)
      tl.fromTo(`${m} .ember`, { y: -6, opacity: 0 }, { y: 0, opacity: 1, duration: cyc * 0.5, ease: 'power1.in' }, s)
    }
    // settle: ember rests in place
    tl.set(`${m} .ember`, { y: 0, opacity: 1 }, t + n * cyc)
  }

  const gridIn = (t, typeAt, typeDur, mailAt, gap) => {
    sceneIn('grid', t)
    $$('.cell').forEach((cell, i) => {
      tl.fromTo(cell, { opacity: 0, y: 16 }, { opacity: 1, y: 0, duration: 0.45, ease: EASE }, t + 0.15 + i * 0.08)
      const p = cell.querySelector('.cprompt')
      if (typeDur > 0) type(p, typeAt, typeDur)
      else typed(p, t)
      if (typeDur > 0) {
        const chk = cell.querySelector('.checking')
        tl.to(chk, { opacity: 1, duration: 0.3 }, typeAt + typeDur + 0.1)
        tl.to(chk, { opacity: 0, duration: 0.2 }, mailAt + i * gap - 0.15)
      }
      tl.fromTo(cell.querySelector('.cmail'), { opacity: 0, y: 12 }, { opacity: 1, y: 0, duration: 0.45, ease: EASE }, mailAt + i * gap)
    })
  }

  let D
  if (cut === 'full') {
    D = 38
    // 0-3 hook
    tl.set('#hook', { opacity: 1 }, 0)
    tl.set('#hook .big', { opacity: 1 }, 0)
    ;[0.5, 1.3, 2.1].forEach((t) => {
      tl.fromTo('#hook .refresh', { rotation: 0 }, { rotation: 360, duration: 0.5, ease: 'power2.inOut', svgOrigin: '12 12' }, t)
      tl.fromTo('#hook .empty', { opacity: 0.25 }, { opacity: 1, duration: 0.45 }, t + 0.25)
    })
    sceneOut('hook', 2.7)
    // 3-9 ask once
    sceneIn('compose', 3.0)
    type($('#compose .prompt'), 3.5, 3.4)
    press(7.6)
    sceneOut('compose', 8.7)
    // 9-14 keeps checking
    sceneIn('wait', 9.0)
    hourglass(9.2, 2)
    $$('#wait .row').forEach((r, i) =>
      tl.fromTo(r, { opacity: 0, x: -10 }, { opacity: 1, x: 0, duration: 0.4, ease: EASE }, 9.7 + i * 1.3))
    sceneOut('wait', 13.7)
    // 14-20 the email
    sceneIn('mail', 14.0, 0.55)
    sceneOut('mail', 19.6)
    // 20-33 four more
    gridIn(20.0, 21.0, 3.6, 25.2, 0.8)
    sceneOut('grid', 32.6)
    // 33-38 outro
    sceneIn('outro', 33.0, 0.6)
  } else {
    D = 12
    // 0-2 ask once (already typed)
    tl.fromTo('#compose', { opacity: 0 }, { opacity: 1, duration: 0.35, ease: 'power1.out' }, 0)
    typed($('#compose .prompt'), 0)
    press(0.9)
    sceneOut('compose', 1.8)
    // 2-5 three weeks later, the email
    sceneIn('mail', 2.1, 0.4)
    tl.fromTo('#later', { opacity: 0 }, { opacity: 1, duration: 0.3 }, 2.1)
    sceneOut('mail', 4.6)
    // 5-10 four more, already typed
    gridIn(4.9, 4.9, 0, 5.6, 0.5)
    sceneOut('grid', 9.6)
    // 10-12 outro, then fade to canvas for a clean loop
    sceneIn('outro', 9.9, 0.4)
    tl.to('#outro', { opacity: 0, duration: 0.5 }, 11.4)
  }

  root.dataset.duration = String(D)
  tl.set({}, {}, D)
  window.__timelines = window.__timelines || {}
  window.__timelines['main'] = tl
  tl.seek(0)
})()
