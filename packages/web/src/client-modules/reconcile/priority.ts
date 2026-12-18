import { homeNavigation } from '@agnes/web-client'
import type { ReadyClientModule } from './contracts.js'

export const isRealBrowser = (): boolean =>
  typeof requestAnimationFrame === 'function' &&
  typeof document !== 'undefined' &&
  typeof navigator === 'object' &&
  !/jsdom|HappyDOM/i.test(navigator.userAgent) &&
  /\[native code\]/.test(Function.prototype.toString.call(requestAnimationFrame))

export const isSidebarModule = (mod: ReadyClientModule): boolean =>
  mod.presentationRoles?.includes('navigation') || mod.slots.includes('ui:sidebar')

export const isChatModule = (mod: ReadyClientModule): boolean =>
  mod.presentationRoles?.includes('conversation') ||
  mod.presentationRoles?.includes('composer') ||
  mod.slots.includes('ui:conversation') ||
  mod.slots.includes('ui:composer')

let recentInputUntil = 0
let inputWatcherInstalled = false
const interactionWakeups = new Set<() => void>()

export function ensureInputWatcher(): void {
  if (inputWatcherInstalled || !isRealBrowser() || typeof window === 'undefined') return
  inputWatcherInstalled = true
  const onInput = (event: Event) => {
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest('#sidebar-toggle, .sidebar')) {
      recentInputUntil = 0
      for (const wake of interactionWakeups) wake()
      return
    }
    recentInputUntil = performance.now() + 650
  }
  window.addEventListener('pointerdown', onInput, { capture: true, passive: true })
  window.addEventListener('keydown', onInput, { capture: true, passive: true })
}

export function waitForInteractionQuiet(signal: AbortSignal): Promise<void> {
  if (signal.aborted || !isRealBrowser() || document.visibilityState === 'hidden') return Promise.resolve()
  ensureInputWatcher()
  const remaining = recentInputUntil - performance.now()
  if (remaining <= 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      if (timer !== undefined) clearTimeout(timer)
      interactionWakeups.delete(finish)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const schedule = () => {
      const left = recentInputUntil - performance.now()
      if (left <= 0 || signal.aborted) {
        finish()
        return
      }
      timer = setTimeout(schedule, Math.ceil(left) + 8)
    }
    interactionWakeups.add(finish)
    signal.addEventListener('abort', finish, { once: true })
    schedule()
  })
}

export function nextFrame(signal: AbortSignal): Promise<void> {
  if (signal.aborted || !isRealBrowser() || document.visibilityState === 'hidden') return Promise.resolve()
  return new Promise<void>((resolve) => {
    // A hidden workbench iframe may still report "visible" while animation frames are suspended.
    const finish = () => {
      clearTimeout(timer)
      cancelAnimationFrame(frame)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const frame = requestAnimationFrame(finish)
    const timer = setTimeout(finish, 100)
    signal.addEventListener('abort', finish, { once: true })
  })
}

export function waitForChatView(signal: AbortSignal): Promise<void> {
  if (!homeNavigation.getSnapshot() || signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      if (done) return
      done = true
      if (timer !== undefined) clearTimeout(timer)
      window.removeEventListener('pointerdown', bump, true)
      window.removeEventListener('keydown', bump, true)
      signal.removeEventListener('abort', finish)
      stop()
      resolve()
    }
    const bump = () => {
      if (timer !== undefined) clearTimeout(timer)
      // Preload off-screen chat modules once the user pauses interaction on a full-screen home page.
      timer = setTimeout(finish, 1600)
    }
    const stop = homeNavigation.subscribe(() => {
      if (!homeNavigation.getSnapshot()) finish()
    })
    window.addEventListener('pointerdown', bump, { capture: true, passive: true })
    window.addEventListener('keydown', bump, { capture: true, passive: true })
    signal.addEventListener('abort', finish, { once: true })
    bump()
  })
}
