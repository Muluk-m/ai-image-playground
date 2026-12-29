import { type RefObject, useEffect, useRef } from 'react'

const CANDIDATES =
  'a[href], button, input:not([type="hidden"]), select, textarea, [contenteditable="true"], [tabindex]'

/** 当前已打开的陷阱，只有栈顶那层接管 Tab；嵌套弹窗关闭后焦点回到下面那层。 */
const trapStack: Array<RefObject<HTMLElement | null>> = []

/** 只查需要的边界，找到后不再测量后续控件的布局。 */
function focusEdge(root: HTMLElement, last = false) {
  const items = root.querySelectorAll<HTMLElement>(CANDIDATES)
  for (let i = last ? items.length - 1 : 0; i >= 0 && i < items.length; i += last ? -1 : 1) {
    const el = items.item(i)
    if (
      el.tabIndex >= 0 &&
      !(el as HTMLButtonElement).disabled &&
      !el.closest('[inert]') &&
      el.getClientRects().length > 0
    )
      return el
  }
}

function focusContainer(container: HTMLElement) {
  if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1')
  container.focus({ preventScroll: true })
}

/**
 * 模态打开时把焦点放进容器、Tab 只在容器内循环，关闭时把焦点还给打开前的元素。
 * 容器里已有元素抢先聚焦（autoFocus）时不覆盖它。
 */
export function useFocusTrap(containerRef: RefObject<HTMLElement | null>, enabled = true) {
  // 在渲染时记下打开者：子组件的 autoFocus 发生在 effect 之前，等到 effect 再读就已经是弹窗里的元素了。
  // 只在关掉时清空，不在 effect 里清：StrictMode 会把 effect 先卸再装一遍，清了第二遍就丢了打开者。
  const openerRef = useRef<HTMLElement | null | undefined>(undefined)
  if (!enabled) openerRef.current = undefined
  else if (openerRef.current === undefined && typeof document !== 'undefined') {
    openerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
  }
  useEffect(() => {
    if (!enabled) return
    const container = containerRef.current
    if (!container) return
    // 同一次提交里替换弹窗（Lightbox 加载态 → 正文）时，渲染时记下的可能是刚卸载的旧弹窗；
    // 旧弹窗的清理已先把焦点还给真正的打开者，这时以当前焦点为准。
    let opener = openerRef.current
    if (!opener?.isConnected && document.activeElement instanceof HTMLElement) {
      opener = container.contains(document.activeElement) ? null : document.activeElement
      openerRef.current = opener
    }
    trapStack.push(containerRef)

    if (!container.contains(document.activeElement)) {
      const first = focusEdge(container)
      if (first) first.focus({ preventScroll: true })
      else focusContainer(container)
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.defaultPrevented) return
      if (
        event.target instanceof Element &&
        event.target.closest('[data-shadcn-modal]') &&
        !container.contains(event.target)
      )
        return
      if (trapStack[trapStack.length - 1] !== containerRef) return
      const edge = focusEdge(container, !event.shiftKey)
      if (!edge) {
        event.preventDefault()
        focusContainer(container)
        return
      }
      const active = document.activeElement
      // 焦点停在容器本身（tabIndex=-1）时它也是边界，否则 Shift+Tab 会直接跳到背景页。
      if (active === container || !container.contains(active) || active === edge) {
        event.preventDefault()
        focusEdge(container, event.shiftKey)?.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      const index = trapStack.indexOf(containerRef)
      const wasTop = index === trapStack.length - 1
      trapStack.splice(index, 1)
      // 下层先关时不动焦点：焦点还在上层弹窗里。
      if (!wasTop) return
      const below = trapStack[trapStack.length - 1]?.current
      if (opener?.isConnected && (!below || below.contains(opener))) {
        opener.focus({ preventScroll: true })
      } else if (below) {
        const target = focusEdge(below)
        if (target) target.focus({ preventScroll: true })
        else focusContainer(below)
      }
    }
  }, [containerRef, enabled])
}
