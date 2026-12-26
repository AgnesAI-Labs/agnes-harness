import mermaid from 'mermaid'

/** Trusted entry for the sandbox document. It has no host, session, credential or RPC facade. */
export function initializeMermaidPreviewDocument(): void {
  if (parent === window || window.origin !== 'null') return
  let started = false
  const send = (type: string, height?: number) => parent.postMessage({ type, height }, '*')
  document.body.style.cssText =
    'margin:0;padding:12px;box-sizing:border-box;overflow:auto;font:14px system-ui'
  const staging = document.getElementById('mermaid-staging')
  if (!staging) return
  staging.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none'
  const render = async (source: string, dark: boolean) => {
    try {
      // Configuration is owned here; authored frontmatter/directives must not replace resource limits.
      if (!source || source.length > 32_000 || /^\s*---(?:\r?\n|$)/.test(source) || /%%\s*\{/.test(source))
        throw Error('diagram bounds')
      const foreground = dark ? '#eeeeee' : '#222222'
      const background = dark ? '#1f1f1f' : '#ffffff'
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: dark ? 'dark' : 'default',
        themeVariables: {
          xyChart: {
            backgroundColor: background,
            titleColor: foreground,
            dataLabelColor: foreground,
            legendTextColor: foreground,
            xAxisTitleColor: foreground,
            xAxisLabelColor: foreground,
            xAxisTickColor: foreground,
            xAxisLineColor: foreground,
            yAxisTitleColor: foreground,
            yAxisLabelColor: foreground,
            yAxisTickColor: foreground,
            yAxisLineColor: foreground,
            plotColorPalette: dark ? '#8da2fb,#5eead4,#fbbf24' : '#4f46e5,#0f766e,#a16207',
          },
        },
        htmlLabels: false,
        fontFamily: 'system-ui, sans-serif',
        maxTextSize: 32_000,
        maxEdges: 250,
        suppressErrorRendering: true,
        secure: [
          'secure',
          'securityLevel',
          'startOnLoad',
          'maxTextSize',
          'maxEdges',
          'suppressErrorRendering',
        ],
      })
      const { svg } = await mermaid.render('agnes-diagram', source, staging)
      if (svg.length > 2_000_000) throw Error('diagram size')
      const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml')
      const element = parsed.documentElement
      if (element.localName !== 'svg' || parsed.querySelector('parsererror')) throw Error('diagram format')
      // Even inside the sandbox the chart is a picture, with no links, event handlers or resources.
      for (const node of element.querySelectorAll(
        'script, foreignObject, image, iframe, object, embed, form',
      ))
        node.remove()
      for (const node of [element, ...element.querySelectorAll('*')]) {
        for (const attribute of [...node.attributes]) {
          const name = attribute.localName.toLowerCase()
          if (
            name.startsWith('on') ||
            name === 'target' ||
            (name === 'href' && !attribute.value.startsWith('#'))
          )
            node.removeAttributeNode(attribute)
        }
      }
      const chart = document.importNode(element, true) as unknown as SVGSVGElement
      const { width, height } = chart.viewBox.baseVal
      // Override diagram-specific intrinsic sizes, including embedded Mermaid CSS.
      if (width > 0 && height > 0) {
        const limit = Math.min(width, (616 * width) / height)
        chart.style.setProperty('width', '100%', 'important')
        chart.style.setProperty('max-width', `${limit}px`, 'important')
        chart.style.setProperty('min-width', '0', 'important')
        chart.style.setProperty('height', 'auto', 'important')
        chart.style.margin = '0 auto'
      }
      chart.style.display = 'block'
      // Some diagram families place tick labels just outside their own viewBox.
      chart.style.overflow = 'visible'
      document.body.style.background = background
      document.body.style.color = foreground
      document.body.replaceChildren(chart)
      const resize = new ResizeObserver(() =>
        send('agnes-mermaid-rendered', chart.getBoundingClientRect().height + 24),
      )
      resize.observe(chart)
      addEventListener('pagehide', () => resize.disconnect(), { once: true })
    } catch {
      document.body.replaceChildren()
      send('agnes-mermaid-error')
    }
  }
  addEventListener('message', (event) => {
    if (event.source !== parent) return
    const { type, width } = event.data ?? {}
    if (type !== 'agnes-mermaid-width' && type !== 'agnes-mermaid-source') return
    // The opaque frame may measure its viewport in device pixels. Constrain
    // the layout to the visible CSS width reported by the embedding document.
    if (Number.isSafeInteger(width) && width > 0 && width <= 32768)
      document.body.style.maxWidth = `${width}px`
    if (type !== 'agnes-mermaid-source' || started) return
    started = true
    const source: unknown = event.data.source
    if (typeof source !== 'string') {
      send('agnes-mermaid-error')
      return
    }
    void render(source, event.data.theme === 'dark')
  })
}
