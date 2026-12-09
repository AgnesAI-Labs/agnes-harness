type StyleScope = { users: number; observer: MutationObserver; head: HTMLHeadElement }
const scopes = new WeakMap<Document, StyleScope>()
const interceptedStyles = new WeakSet<HTMLStyleElement>()

/** Ant Design still injects variable defaults in zeroRuntime mode. Keep them below the theme bridge. */
export function retainAntdStyles(document: Document): () => void {
  let scope = scopes.get(document)
  if (!scope) {
    const { head } = document
    const wrapCss = (css: string) =>
      !css.trim() || css.trimStart().startsWith('@layer vendor {') ? css : `@layer vendor {\n${css}\n}`
    const installInnerHtmlShim = (style: HTMLStyleElement, initialRaw: string, initialWrapped: string) => {
      if (interceptedStyles.has(style)) return
      interceptedStyles.add(style)
      let rawCss = initialRaw
      let wrappedCss = initialWrapped
      const protoDesc =
        Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML') ??
        Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerHTML')
      if (!protoDesc?.get || !protoDesc.set) return
      Object.defineProperty(style, 'innerHTML', {
        configurable: true,
        get() {
          const current = style.textContent ?? ''
          return current === wrappedCss ? rawCss : (protoDesc.get?.call(style) ?? '')
        },
        set(next: string) {
          const text = String(next ?? '')
          if (text === rawCss || text === wrappedCss) return
          rawCss = text
          wrappedCss = wrapCss(text)
          style.textContent = wrappedCss
        },
      })
    }
    const layer = (style: HTMLStyleElement) => {
      const css = style.textContent ?? ''
      if (!css.trim()) {
        installInnerHtmlShim(style, '', '')
        return false
      }
      if (css.trimStart().startsWith('@layer vendor {')) {
        installInnerHtmlShim(style, css, css)
        return false
      }
      const wrapped = `@layer vendor {\n${css}\n}`
      style.textContent = wrapped
      installInnerHtmlShim(style, css, wrapped)
      return true
    }
    const layerStyles = () => {
      for (const style of document.querySelectorAll<HTMLStyleElement>('style[data-css-hash]')) {
        // cssinjs prepends sheets; only append when a sheet still sits before the document stylesheets.
        if (layer(style) && style.nextElementSibling?.tagName === 'LINK') head.append(style)
      }
    }
    // The observer runs after antd's layout reads, whose first style resolution would
    // otherwise see the unlayered variable defaults and animate to the themed values.
    const isAntdStyle = (node: Node): node is HTMLStyleElement =>
      node.nodeName === 'STYLE' && (node as Element).hasAttribute('data-rc-order')
    const appendChild = Node.prototype.appendChild
    head.insertBefore = (<T extends Node>(node: T, ref: Node | null) => {
      if (!isAntdStyle(node)) return Node.prototype.insertBefore.call(head, node, ref) as T
      layer(node)
      return appendChild.call(head, node) as T
    }) as typeof head.insertBefore
    head.appendChild = (<T extends Node>(node: T) => {
      if (isAntdStyle(node)) layer(node)
      return appendChild.call(head, node) as T
    }) as typeof head.appendChild
    const observer = new MutationObserver(layerStyles)
    observer.observe(document.head, { childList: true, subtree: true, characterData: true })
    layerStyles()
    scope = { users: 0, observer, head }
    scopes.set(document, scope)
  }
  scope.users += 1
  let released = false
  return () => {
    if (released) return
    released = true
    scope.users -= 1
    if (scope.users === 0) {
      scope.observer.disconnect()
      delete (scope.head as Partial<HTMLHeadElement>).insertBefore
      delete (scope.head as Partial<HTMLHeadElement>).appendChild
      scopes.delete(document)
    }
  }
}
