import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { inCssLayer, readWebStyleSource, readWebUiStyleSource } from '../../../tools/web-style-source.mjs'
import { tabsAria } from '../../../tools/web-tabs-aria.mjs'
import { settled } from './settled.js'

const root = resolve(import.meta.dirname, '../../..')
const css = [
  readWebStyleSource(resolve(root, 'packages/web/public/style.css')),
  inCssLayer(readFileSync(createRequire(import.meta.url).resolve('antd/dist/antd.css'), 'utf8'), 'vendor'),
  readWebUiStyleSource(resolve(root, 'packages/web-ui/src/tokens.css')),
].join('\n')

// One probe bundle renders every V6 R2 surface; the touch pages and the desktop page both load it.
async function remediationProbe(includeSegmented = false) {
  const result = await build({
    stdin: {
      resolveDir: resolve(root, 'packages/web-ui'),
      loader: 'tsx',
      contents: `
    import React, { useState } from 'react'
    import { createAntdRoot } from './src/antd-root.js'
    import { Button } from './src/ui/button.js'
    import { Disclosure } from './src/ui/disclosure.js'
    import { FactList } from './src/ui/fact-list.js'
    import { Field } from './src/ui/field.js'
    import { Segmented } from './src/ui/segmented.js'
    import { SettingsInput } from './src/settings-layout.js'
    function Probe() {
      const [visible, setVisible] = useState(false)
      const [wrappedVisible, setWrappedVisible] = useState(false)
      const [version, setVersion] = useState('before')
      const [view, setView] = useState('conversation')
      return <main style={{ maxWidth: 912, margin: '0 auto', padding: 16, display: 'grid', gap: 16, alignContent: 'start' }}>
        {${includeSegmented} && <>
          <Segmented label="File version" value={version} onChange={setVersion}
            options={[{ value: 'before', label: 'Before' }, { value: 'after', label: 'After' }]} />
          <Segmented label="Session view" navigation="tabs" className="session-view-switch" value={view} onChange={setView}
            options={[{ value: 'conversation', label: 'Conversation' }, { value: 'trace', label: 'Trace' }]} />
        </>}
        <form className="credential-editor-form credential-editor-card" id="r2-cred-card">
          <Field label="Name">
            <SettingsInput id="credential-label" data-testid="credential-label" defaultValue="Audit key" />
          </Field>
          <div className="credential-secret-group" id="r2-secret-short">
            <Field
              label="Secret"
              hint="Write-only."
              labelAction={
                <Button
                  size="small"
                  className="credential-secret-toggle"
                  data-testid="credential-show"
                  aria-pressed={visible}
                  onClick={() => setVisible((v) => !v)}
                >
                  {visible ? 'Hide' : 'Show'}
                </Button>
              }
            >
              <SettingsInput
                id="credential-value"
                data-testid="credential-value"
                type={visible ? 'text' : 'password'}
                defaultValue=""
              />
            </Field>
          </div>
          <div className="credential-secret-group" id="r2-secret-wrapped">
            <Field
              label="Long wrapped API credential secret value label for narrow mobile phones"
              labelAction={
                <Button
                  size="small"
                  className="credential-secret-toggle"
                  data-testid="credential-show-wrapped"
                  aria-pressed={wrappedVisible}
                  onClick={() => setWrappedVisible((v) => !v)}
                >
                  {wrappedVisible ? 'Hide' : 'Show'}
                </Button>
              }
            >
              <SettingsInput
                id="credential-value-wrapped"
                data-testid="credential-value-wrapped"
                type={wrappedVisible ? 'text' : 'password'}
                defaultValue=""
              />
            </Field>
          </div>
        </form>

        <FactList
          id="r2-facts"
          rows={[
            { key: 'version', label: 'Current version', value: '0.1.1', mono: true, testId: 'r2-short' },
            {
              key: 'browser-slots',
              label: 'Browser slots registered in this session',
              value: 'No browser slots are registered',
              testId: 'r2-prose',
            },
            {
              key: 'adversarial',
              label: 'SuperLongUnbrokenProviderConfigurationIdentifierLabelForAuditTest',
              value: 'Enabled',
              testId: 'r2-long-label',
            },
          ]}
        />

        <div className="plugin-detail-actions" id="r2-actions">
          <Button id="r2-btn-enabled" appearance="secondary">Update from source</Button>
          <Button
            id="r2-btn-rollback"
            appearance="secondary"
            disabled
            disabledReason="No verified rollback target is available."
          >
            Rollback (target unknown)
          </Button>
          <Button id="r2-btn-danger" appearance="danger">Revoke trust</Button>
        </div>

        <section className="plugin-drain-notice" id="r2-drain">
          <div className="plugin-drain-header">
            <div className="plugin-drain-copy">
              <p className="plugin-drain-lead">2 ongoing sessions</p>
            </div>
          </div>
          <Disclosure variant="plain" className="plugin-drain-disclosure" summary="Ongoing sessions">
            <ul role="list" className="plugin-drain-list">
              <li className="plugin-drain-plugin">
                <strong className="plugin-drain-group-title">Navigation</strong>
                <ul role="list" className="plugin-drain-gen-list">
                  <li className="plugin-drain-row">
                    <div className="plugin-drain-row-head">
                      <span className="plugin-drain-version">Version 0.1.0</span>
                      <span className="plugin-drain-row-meta">
                        <span className="plugin-drain-meta">2 sessions · 1 historical session</span>
                      </span>
                    </div>
                  </li>
                  <li className="plugin-drain-row">
                    <div className="plugin-drain-row-head">
                      <span className="plugin-drain-version">Version 0.1.0</span>
                      <span className="plugin-drain-row-meta">
                        <span className="plugin-drain-meta">1 historical session</span>
                      </span>
                    </div>
                  </li>
                </ul>
              </li>
            </ul>
          </Disclosure>
        </section>

        <div className="confirm-review-content" id="r2-contribs">
          <ul role="list" className="confirm-contributions agh-structured-list">
            <li><p>Extension · alpha</p></li>
            <li><p>Skill · beta</p></li>
          </ul>
        </div>

        <ul role="list" className="skill-import-files" id="r2-skill-files">
          <li>skills/demo/SKILL.md</li>
          <li>skills/demo/README.md</li>
        </ul>

        <ul role="list" className="plugin-config-errors" id="r2-config-errors">
          <li><span role="alert">/name: required</span></li>
          <li><span role="alert">/token: invalid</span></li>
        </ul>

        <div className="session-search-results" role="listbox" id="r2-search">
          <div className="session-search-option" role="option" aria-selected="true" id="r2-opt-active">
            <span className="session-search-option-heading"><strong>Active result</strong></span>
          </div>
          <div className="session-search-option" role="option" aria-selected="false" id="r2-opt-idle">
            <span className="session-search-option-heading"><strong>Second result</strong></span>
          </div>
        </div>
      </main>
    }
    createAntdRoot(document.getElementById('fixture')).render(<Probe />)
  `,
    },
    bundle: true,
    write: false,
    jsx: 'automatic',
    format: 'iife',
    plugins: [tabsAria],
  })
  return result.outputFiles[0]?.text ?? ''
}

test('light segmented thumbs and keyboard focus are distinct and use the active skin', async ({ page }) => {
  await page.setContent(`<html lang="en"><head><style>${css} body { display: block }</style></head>
    <body data-agnes-region="app"><div id="fixture"></div></body></html>`)
  await page.addScriptTag({ content: await remediationProbe(true) })
  const radio = page.getByRole('radiogroup', { name: 'File version' })
  const tabs = page.getByRole('tablist', { name: 'Session view' })
  await expect(radio).toBeVisible()
  const before = radio.getByRole('radio', { name: 'Before' })
  const conversation = tabs.getByRole('tab', { name: 'Conversation' })
  await page.keyboard.press('Tab')
  await expect(before).toBeFocused()
  await before.press('ArrowRight')
  const after = radio.getByRole('radio', { name: 'After' })
  await expect(after).toBeFocused()
  await expect(after).toBeChecked()
  await page.keyboard.press('Tab')
  await expect(conversation).toBeFocused()
  await conversation.press('ArrowRight')
  const trace = tabs.getByRole('tab', { name: 'Trace' })
  await expect(trace).toBeFocused()
  await expect(trace).toHaveAttribute('aria-selected', 'true')

  for (const group of [radio, tabs]) {
    const cues = await group.evaluate((node) => {
      const thumb = node.querySelector('.agh-segmented-thumb')
      const selected = node.querySelector('[data-selected="true"]')
      if (!thumb || !selected) throw new Error('Missing selected segmented option')
      const track = getComputedStyle(node).backgroundColor
      const thumbStyle = getComputedStyle(thumb)
      const option = getComputedStyle(selected)
      const sample = document.createElement('canvas').getContext('2d')
      if (!sample) throw new Error('Cannot sample computed colors')
      const luminance = (...colors: string[]) => {
        sample.clearRect(0, 0, 1, 1)
        for (const color of colors) {
          sample.fillStyle = color
          sample.fillRect(0, 0, 1, 1)
        }
        const rgb = [...sample.getImageData(0, 0, 1, 1).data].slice(0, 3).map((value) => {
          const s = value / 255
          return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * (rgb[0] ?? 0) + 0.7152 * (rgb[1] ?? 0) + 0.0722 * (rgb[2] ?? 0)
      }
      const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
      const trackLightness = luminance(track)
      const thumbLightness = luminance(track, thumbStyle.backgroundColor)
      return {
        edgeStyle: thumbStyle.outlineStyle,
        edgeWidth: Number.parseFloat(thumbStyle.outlineWidth),
        edgeContrast: contrast(trackLightness, luminance(track, thumbStyle.outlineColor)),
        textContrast: contrast(thumbLightness, luminance(track, thumbStyle.backgroundColor, option.color)),
      }
    })
    expect(cues.edgeStyle).toBe('solid')
    expect(cues.edgeWidth).toBeGreaterThanOrEqual(1)
    expect(cues.edgeContrast).toBeGreaterThanOrEqual(3)
    expect(cues.textContrast).toBeGreaterThanOrEqual(4.5)
  }
  // The focused outline is separate from the selected thumb and uses the same semantic color.
  await expect(trace).toHaveCSS('outline-width', '2px')
  await expect(trace).toHaveCSS('outline-color', 'rgb(50, 72, 175)')
  await trace.press('Shift+Tab')
  await expect(after).toBeFocused()
  await expect(radio.locator('[data-selected="true"]')).toHaveCSS('outline-color', 'rgb(50, 72, 175)')
  await after.press('Tab')
  await expect(trace).toBeFocused()
  await page.locator('html').evaluate((root) => {
    root.style.setProperty('--agnes-segment-track', '#e2efe8')
    root.style.setProperty('--agnes-bg-control', '#b9dac9')
    root.style.setProperty('--agnes-brand-focus-ring', '#174d39')
  })
  await expect(radio).toHaveCSS('background-color', 'rgb(226, 239, 232)')
  await expect(radio.locator('.agh-segmented-thumb')).toHaveCSS('background-color', 'rgb(185, 218, 201)')
  await expect(radio.locator('.agh-segmented-thumb')).toHaveCSS('outline-color', 'rgb(23, 77, 57)')
  await expect(trace).toHaveCSS('outline-color', 'rgb(23, 77, 57)')
  await page.locator('html').evaluate((root) => {
    root.removeAttribute('style')
    root.classList.add('dark')
  })
  await expect(radio.locator('.agh-segmented-thumb')).toHaveCSS('outline-style', 'none')
  const darkTrack = await radio.evaluate((node) => {
    const probe = document.createElement('span')
    probe.style.backgroundColor = 'var(--agnes-segment-track)'
    node.append(probe)
    const color = getComputedStyle(probe).backgroundColor
    probe.remove()
    return color
  })
  await expect(radio).toHaveCSS('background-color', darkTrack)
})

// 1. [P1 #1] Real mobile Chromium touchscreen.tap across 320/360/390px, DSF 1 & 3, and integer + fractional vertical offsets:
// tapping all 4 inner edges of Secret input NEVER triggers Show/Hide via touch-target adjustment.
// Each width and device scale factor taps 32 probes (4 input/offset cases x 8 points) and is its own test: run as one
// test with the desktop checks below, the 192 taps exceeded the 20s budget on hosted macOS.
for (const dsf of [1, 3] as const) {
  for (const width of [320, 360, 390]) {
    test(`V6 R2 remediation: mobile secret touch isolation at ${width}px, DSF ${dsf}`, async ({
      browser,
    }) => {
      const probeScript = await remediationProbe()
      const touchContext = await browser.newContext({
        viewport: { width: 320, height: 900 },
        hasTouch: true,
        isMobile: true,
        deviceScaleFactor: dsf,
      })
      const touchPage = await touchContext.newPage()
      try {
        await touchPage.setContent(
          `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>V6 R3 Touch</title><style>${css}
            html, body { display: block; height: auto; min-height: 0; margin: 0; background: var(--agnes-bg-page); }
            #touch-spacer { height: 0px; }
          </style></head><body data-agnes-region="app"><div id="touch-spacer"></div><div id="fixture"></div></body></html>`,
        )
        await touchPage.addScriptTag({ content: probeScript })
        await settled(touchPage)
        await touchPage.evaluate(() => {
          const win = window as unknown as { __lastTapClickTarget?: string }
          document.addEventListener(
            'click',
            (event) => {
              const el = event.target instanceof Element ? event.target : null
              win.__lastTapClickTarget =
                el?.id || el?.closest('[data-testid]')?.getAttribute('data-testid') || el?.tagName || ''
            },
            true,
          )
        })
        await touchPage.setViewportSize({ width, height: 900 })
        await touchPage.evaluate(() => {
          const spacer = document.getElementById('touch-spacer')
          if (spacer) spacer.style.height = '0px'
        })
        await settled(touchPage)
        const baseMetrics = await touchPage.evaluate(() => {
          const head = document.querySelector('#r2-secret-short .agh-field-head')
          const inp = document.getElementById('credential-value')
          const headRect = head?.getBoundingClientRect()
          const inpRect = inp?.getBoundingClientRect()
          return {
            headHeight: headRect?.height ?? 0,
            gap: inpRect && headRect ? inpRect.top - headRect.bottom : 0,
            inpTop: inpRect?.top ?? 0,
          }
        })
        expect(baseMetrics.headHeight, `dsf=${dsf} ${width}px header slot height`).toBeCloseTo(44, 1)
        expect(baseMetrics.gap, `dsf=${dsf} ${width}px header-to-input clearance`).toBeGreaterThanOrEqual(
          11.9,
        )
        const integerSpacer = Number((Math.ceil(baseMetrics.inpTop) - baseMetrics.inpTop).toFixed(6))
        const target332Spacer = Number(Math.max(0, 332.796875 - baseMetrics.inpTop).toFixed(6))
        for (const spacerPx of [0, integerSpacer, target332Spacer]) {
          await touchPage.evaluate((px) => {
            const spacer = document.getElementById('touch-spacer')
            if (spacer) spacer.style.height = `${px}px`
            // Show/Hide taps scroll the page to reach the wrapped toggle. The spacer offsets are viewport
            // positions measured from the top, so every case starts there; a partly hidden input would also be
            // scrolled into view by mobile Chromium after fill() focuses it, moving it after its box was read.
            window.scrollTo(0, 0)
          }, spacerPx)
          await settled(touchPage)
          const targets =
            spacerPx === 0
              ? ([
                  ['credential-value', 'credential-show'],
                  ['credential-value-wrapped', 'credential-show-wrapped'],
                ] as const)
              : ([['credential-value', 'credential-show']] as const)
          for (const [inputId, toggleTestId] of targets) {
            const input = touchPage.locator(`#${inputId}`)
            const toggle = touchPage.getByTestId(toggleTestId)
            await input.fill('dummy-secret-value')
            const box = await input.boundingBox()
            if (!box) throw new Error(`missing bounding box for ${inputId} at ${width}px`)
            const trX = box.x + box.width - 12
            const trY = box.y + 2
            const points: Array<[string, number, number, boolean]> = [
              ['top-right (12px in, 2px down, rounded)', Math.round(trX), Math.round(trY), false],
              ['top-right (12px in, 2px down, exact)', trX, trY, false],
              ['top-right (12px in, 2px down, blurred)', Math.round(trX), Math.round(trY), true],
              ['top-right (12px in, 3px down)', Math.round(trX), Math.round(box.y + 3), false],
              ['top-left (12px in, 2px down)', Math.round(box.x + 12), Math.round(trY), false],
              [
                'bottom-right (12px in, 2px up)',
                Math.round(box.x + box.width - 12),
                Math.round(box.y + box.height - 2),
                false,
              ],
              [
                'bottom-left (12px in, 2px up)',
                Math.round(box.x + 12),
                Math.round(box.y + box.height - 2),
                false,
              ],
              ['center', Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2), false],
            ]
            for (const [label, x, y, blurBefore] of points) {
              // Ensure masked starting state before every individual tap probe.
              if ((await input.getAttribute('type')) !== 'password') {
                await toggle.tap()
              }
              await expect(input).toHaveAttribute('type', 'password')
              await expect(toggle).toHaveAttribute('aria-pressed', 'false')
              if (blurBefore) {
                await touchPage.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
              } else {
                await input.focus()
              }
              await touchPage.evaluate(() => {
                ;(window as unknown as { __lastTapClickTarget?: string }).__lastTapClickTarget = ''
              })
              await touchPage.touchscreen.tap(x, y)
              const delivered = await touchPage.evaluate(
                () => (window as unknown as { __lastTapClickTarget?: string }).__lastTapClickTarget ?? '',
              )
              const ctx = `dsf=${dsf} ${width}px spacer=${spacerPx} ${inputId} ${label}`
              expect(delivered, `${ctx} delivered click target`).toBe(inputId)
              await expect(input, `${ctx} must stay masked`).toHaveAttribute('type', 'password')
              await expect(toggle, `${ctx} must not toggle`).toHaveAttribute('aria-pressed', 'false')
            }
            if (spacerPx === 0) {
              await toggle.tap()
              await expect(input).toHaveAttribute('type', 'text')
              await expect(toggle).toHaveAttribute('aria-pressed', 'true')
              await toggle.tap()
              await expect(input).toHaveAttribute('type', 'password')
            }
          }
        }
      } finally {
        await touchContext.close()
      }
    })
  }
}

test('V6 R2 remediation: FactList bounds LTR/RTL, 3:1 boundaries, rollback parity, drain inset focus, single contribution hairline, active search cue', async ({
  page,
}) => {
  const probeScript = await remediationProbe()
  await page.setContent(
    `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>V6 R3</title><style>${css}
      html, body { display: block; height: auto; min-height: 0; margin: 0; background: var(--agnes-bg-page); }
    </style></head><body data-agnes-region="app"><div id="fixture"></div></body></html>`,
  )
  await page.addScriptTag({ content: probeScript })
  await settled(page)

  // 2. [P2 #2] Bullet-free semantic lists preserve explicit role="list" (and keep native <li> semantics under alerts).
  const listChecks = await page.evaluate(() =>
    [...document.querySelectorAll('#r2-drain ul, #r2-contribs ul, #r2-skill-files, #r2-config-errors')].map(
      (ul) => ({
        role: ul.getAttribute('role'),
        listStyleType: getComputedStyle(ul).listStyleType,
        liAlertRoles: [...ul.querySelectorAll(':scope > li')].map((li) => li.getAttribute('role')),
      }),
    ),
  )
  expect(listChecks).toEqual([
    { role: 'list', listStyleType: 'none', liAlertRoles: [null] },
    { role: 'list', listStyleType: 'none', liAlertRoles: [null, null] },
    { role: 'list', listStyleType: 'none', liAlertRoles: [null, null] },
    { role: 'list', listStyleType: 'none', liAlertRoles: [null, null] },
    { role: 'list', listStyleType: 'none', liAlertRoles: [null, null] },
  ])
  const configAlertCount = await page.locator('#r2-config-errors > li > span[role="alert"]').count()
  expect(configAlertCount).toBe(2)

  // 3. [P2 #3] FactList bounded label track & stacked prose rows at 320px & 912px in BOTH LTR & RTL.
  for (const dir of ['ltr', 'rtl'] as const) {
    await page.evaluate((d) => {
      document.documentElement.dir = d
    }, dir)
    for (const width of [320, 912]) {
      await page.setViewportSize({ width, height: 900 })
      await settled(page)
      const measured = await page.evaluate(() => {
        const probe = (testId: string) => {
          const row = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
          const label = row?.querySelector<HTMLElement>('.agh-fact-label')
          const value = row?.querySelector<HTMLElement>('.agh-fact-value')
          if (!row || !label || !value) throw new Error(`missing row ${testId}`)
          const r = row.getBoundingClientRect()
          const lr = label.getBoundingClientRect()
          const vr = value.getBoundingClientRect()
          return {
            rowWidth: r.width,
            rowHeight: r.height,
            labelBottom: lr.bottom,
            valueTop: vr.top,
            valueWidth: vr.width,
            valueHeight: vr.height,
          }
        }
        return {
          prose: probe('r2-prose'),
          longLabel: probe('r2-long-label'),
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        }
      })
      expect(measured.docOverflow, `${dir} ${width}px overflow`).toBeLessThanOrEqual(0)
      expect(measured.prose.valueTop, `${dir} ${width}px prose stacked`).toBeGreaterThanOrEqual(
        measured.prose.labelBottom - 1,
      )
      expect(measured.prose.valueWidth, `${dir} ${width}px prose value width`).toBeGreaterThanOrEqual(
        measured.prose.rowWidth - 40,
      )
      expect(measured.prose.rowHeight, `${dir} ${width}px prose height`).toBeLessThanOrEqual(96)
      expect(measured.longLabel.valueWidth, `${dir} ${width}px longLabel value width`).toBeGreaterThanOrEqual(
        45,
      )
      expect(measured.longLabel.valueHeight, `${dir} ${width}px longLabel value height`).toBeLessThanOrEqual(
        32,
      )
    }
  }
  await page.evaluate(() => {
    document.documentElement.dir = 'ltr'
  })

  // 4. [P2 #6] Tooltip-wrapped unavailable rollback matches enabled sibling height on desktop, 390px, and 320px.
  for (const [width, expectedHeight] of [
    [1280, 32],
    [390, 44],
    [320, 44],
  ] as const) {
    await page.setViewportSize({ width, height: 900 })
    await settled(page)
    const heights = await page.evaluate(() => {
      const enabled = document.getElementById('r2-btn-enabled')?.getBoundingClientRect().height ?? 0
      const rollback = document.getElementById('r2-btn-rollback')?.getBoundingClientRect().height ?? 0
      return { enabled, rollback }
    })
    expect(Math.round(heights.enabled), `${width}px enabled`).toBe(expectedHeight)
    expect(Math.round(heights.rollback), `${width}px rollback`).toBe(expectedHeight)
  }

  // 5. [P2 #8 & #9] Drain trailing count pills + unclipped inset focus ring collapsed & expanded at 390px.
  await page.setViewportSize({ width: 390, height: 900 })
  await settled(page)
  const drainSummary = page.locator('#r2-drain .plugin-drain-disclosure > .agh-disclosure-summary')
  for (const state of ['collapsed', 'expanded'] as const) {
    if (state === 'expanded') await drainSummary.click()
    await drainSummary.focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await settled(page)
    const focusCheck = await page.evaluate(() => {
      const card = document.getElementById('r2-drain')
      const summary = card?.querySelector<HTMLElement>('.plugin-drain-disclosure > .agh-disclosure-summary')
      if (!card || !summary) throw new Error('missing drain notice')
      const cardStyle = getComputedStyle(card)
      const s = getComputedStyle(summary)
      return {
        cardOverflow: cardStyle.overflow,
        boxShadow: s.boxShadow,
        outlineOffset: Number.parseFloat(s.outlineOffset),
      }
    })
    expect(focusCheck.cardOverflow, `drain ${state} card overflow`).not.toBe('hidden')
    expect(focusCheck.boxShadow, `drain ${state} inset focus line`).toContain('inset')
    expect(focusCheck.outlineOffset, `drain ${state} negative outline-offset`).toBeLessThan(0)
  }
  const trailingDeltas = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('#r2-drain .plugin-drain-row-head')].map((head) => {
      const pill = head.querySelector<HTMLElement>('.plugin-drain-row-meta .plugin-drain-meta')
      if (!pill) throw new Error('missing trailing pill')
      return Math.abs(head.getBoundingClientRect().right - pill.getBoundingClientRect().right)
    }),
  )
  expect(trailingDeltas).toHaveLength(2)
  for (const delta of trailingDeltas) expect(delta).toBeLessThanOrEqual(2)

  // 6. [P2 #13] Single 1px divider between .confirm-contributions items (zero 2px seam).
  const contribBorders = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('#r2-contribs .confirm-contributions > li')].map((li) => {
      const s = getComputedStyle(li)
      return { top: s.borderTopWidth, bottom: s.borderBottomWidth }
    }),
  )
  expect(contribBorders).toEqual([
    { top: '0px', bottom: '0px' },
    { top: '1px', bottom: '0px' },
  ])

  // 7. In both themes, check >= 4.5:1 text contrast on inputs/buttons and >= 3:1 contrast on the focus ring
  // and active search option indicator. Both secondary button states are flat, with distinct surfaces,
  // border colors, and text colors.
  await page.setViewportSize({ width: 1280, height: 900 })
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((dark) => {
      document.documentElement.classList.toggle('dark', dark)
    }, theme === 'dark')
    await page.locator('#credential-value').focus()
    await settled(page)
    const contrastMetrics = await page.evaluate(() => {
      const parseRgb = (str: string): [number, number, number, number] => {
        const m = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/)
        if (!m) throw new Error(`Cannot parse color: ${str}`)
        return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])]
      }
      const composite = (
        fg: [number, number, number, number],
        bg: [number, number, number],
      ): [number, number, number] => [
        fg[0] * fg[3] + bg[0] * (1 - fg[3]),
        fg[1] * fg[3] + bg[1] * (1 - fg[3]),
        fg[2] * fg[3] + bg[2] * (1 - fg[3]),
      ]
      const lum = (rgb: [number, number, number]) =>
        rgb
          .map((c) => {
            const s = c / 255
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
          })
          .reduce((acc, v, i) => acc + v * ([0.2126, 0.7152, 0.0722][i] ?? 0), 0)
      const cr = (a: [number, number, number], b: [number, number, number]) =>
        (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)

      const card = document.getElementById('r2-cred-card')
      const input = document.getElementById('credential-value')
      const enabled = document.getElementById('r2-btn-enabled')
      const disabled = document.getElementById('r2-btn-rollback')
      const danger = document.getElementById('r2-btn-danger')
      const activeOpt = document.getElementById('r2-opt-active')
      if (!card || !input || !enabled || !disabled || !danger || !activeOpt) {
        throw new Error('missing contrast probe elements')
      }
      const cardBg = parseRgb(getComputedStyle(card).backgroundColor).slice(0, 3) as [number, number, number]
      const pageBg = parseRgb(getComputedStyle(document.body).backgroundColor).slice(0, 3) as [
        number,
        number,
        number,
      ]
      const inputStyle = getComputedStyle(input)
      const inputBg = composite(parseRgb(inputStyle.backgroundColor), cardBg)
      const inputText = composite(parseRgb(inputStyle.color), inputBg)
      const inputFocusBorder = composite(parseRgb(inputStyle.borderTopColor), cardBg)
      const enabledBtn = getComputedStyle(enabled)
      const disabledBtn = getComputedStyle(disabled)
      const dangerBtn = getComputedStyle(danger)
      const enabledSurface = composite(parseRgb(enabledBtn.backgroundColor), pageBg)
      const enabledText = composite(parseRgb(enabledBtn.color), enabledSurface)
      const dangerSurface = composite(parseRgb(dangerBtn.backgroundColor), pageBg)
      const dangerText = composite(parseRgb(dangerBtn.color), dangerSurface)
      const activeOptBg = composite(parseRgb(getComputedStyle(activeOpt).backgroundColor), pageBg)
      const activeMarker = getComputedStyle(activeOpt, '::before')
      const activeMarkerBg = composite(parseRgb(activeMarker.backgroundColor), activeOptBg)
      return {
        inputTextVsBg: cr(inputText, inputBg),
        inputFocusBorderVsCard: cr(inputFocusBorder, cardBg),
        secondaryTextVsBg: cr(enabledText, enabledSurface),
        dangerTextVsBg: cr(dangerText, dangerSurface),
        enabledBg: enabledBtn.backgroundColor,
        disabledBg: disabledBtn.backgroundColor,
        enabledBorder: enabledBtn.borderTopColor,
        disabledBorder: disabledBtn.borderTopColor,
        enabledColor: enabledBtn.color,
        disabledColor: disabledBtn.color,
        enabledShadow: enabledBtn.boxShadow,
        disabledShadow: disabledBtn.boxShadow,
        activeMarkerWidth: Number.parseFloat(activeMarker.width),
        activeMarkerContrast: cr(activeMarkerBg, activeOptBg),
      }
    })
    expect(contrastMetrics.inputTextVsBg, `${theme} input text contrast`).toBeGreaterThanOrEqual(4.5)
    expect(contrastMetrics.inputFocusBorderVsCard, `${theme} focused input border`).toBeGreaterThanOrEqual(3)
    expect(contrastMetrics.secondaryTextVsBg, `${theme} secondary button text`).toBeGreaterThanOrEqual(4.5)
    expect(contrastMetrics.dangerTextVsBg, `${theme} soft-danger button text`).toBeGreaterThanOrEqual(4.5)
    expect(contrastMetrics.enabledBorder, `${theme} enabled vs disabled border`).not.toBe(
      contrastMetrics.disabledBorder,
    )
    expect(contrastMetrics.enabledBg, `${theme} enabled vs disabled surface`).not.toBe(
      contrastMetrics.disabledBg,
    )
    expect(contrastMetrics.enabledColor, `${theme} enabled vs disabled text color`).not.toBe(
      contrastMetrics.disabledColor,
    )
    expect(contrastMetrics.enabledShadow, `${theme} enabled secondary button shadow`).toBe('none')
    expect(contrastMetrics.disabledShadow, `${theme} disabled secondary button shadow`).toBe('none')
    expect(contrastMetrics.activeMarkerWidth, `${theme} search active marker width`).toBeGreaterThanOrEqual(3)
    expect(
      contrastMetrics.activeMarkerContrast,
      `${theme} search active marker contrast`,
    ).toBeGreaterThanOrEqual(3)
  }
})
