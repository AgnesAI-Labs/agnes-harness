import type { RuntimeUpdateCheck, RuntimeVersionSnapshot } from '@agnes/protocol/gen/app-server'
import { useEffect, useRef, useState } from 'react'
import { type VersionApi, VersionRequestError, versionApi } from './version-api.js'

const browserApi = versionApi()

/** Local metadata on mount; only an explicit status check contacts the official repository. */
export function useVersionCheck(api: VersionApi = browserApi) {
  const [snapshot, setSnapshot] = useState<RuntimeVersionSnapshot>()
  const [check, setCheck] = useState<RuntimeUpdateCheck>()
  const [readError, setReadError] = useState(false)
  const [checkError, setCheckError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const request = useRef<AbortController>()
  const locked = useRef(false)
  const pendingCheck = useRef<{
    api: VersionApi
    checkId: string | undefined
    failure: string | undefined
  }>()
  function acceptSnapshot(value: RuntimeVersionSnapshot, checkId?: string, failure?: string) {
    const observed = value.lastCheck ?? undefined
    const changed =
      (observed !== undefined && observed.runningSha !== value.build.commit) ||
      (checkId !== undefined && observed?.checkId !== checkId)
    setSnapshot(value)
    setCheck(changed ? undefined : observed)
    setCheckError(changed ? 'runtime-changed' : (failure ?? value.lastError ?? undefined))
    setReadError(false)
    pendingCheck.current = undefined
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision explicitly retries the local read.
  useEffect(() => {
    const controller = new AbortController()
    if (pendingCheck.current?.api !== api) pendingCheck.current = undefined
    locked.current = false
    setBusy(false)
    setSnapshot(undefined)
    setReadError(false)
    void api
      .get(controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return
        const pending = pendingCheck.current
        acceptSnapshot(value, pending?.checkId, pending?.failure)
      })
      .catch(() => {
        if (!controller.signal.aborted) setReadError(true)
      })
    return () => {
      controller.abort()
      request.current?.abort()
    }
  }, [api, revision])
  async function recheck() {
    if (locked.current) return
    if (readError || !snapshot || !snapshot.canCheck) {
      setRevision((v) => v + 1)
      return
    }
    locked.current = true
    const controller = new AbortController()
    request.current?.abort()
    request.current = controller
    setBusy(true)
    setCheckError(undefined)
    try {
      let checkId: string | undefined
      let failure: string | undefined
      try {
        checkId = (await api.check(controller.signal)).checkId
      } catch (error) {
        failure =
          error instanceof VersionRequestError
            ? error.reason
            : error instanceof Error && error.name === 'TimeoutError'
              ? 'github-timeout'
              : 'unavailable'
      }
      if (controller.signal.aborted) return
      // Preserve the check context until a local read settles, including manual read retries.
      pendingCheck.current = { api, checkId, failure }
      // A local read binds the observation to its daemon's complete build identity.
      // It never triggers a second GitHub request or retries a changed observation.
      const value = await api.get(controller.signal)
      if (!controller.signal.aborted) acceptSnapshot(value, checkId, failure)
    } catch {
      if (!controller.signal.aborted) setReadError(true)
    } finally {
      if (request.current === controller) {
        locked.current = false
        if (!controller.signal.aborted) setBusy(false)
      }
    }
  }
  return { snapshot, check, readError, checkError, busy: busy || (!snapshot && !readError), recheck }
}

export type VersionCheckState = ReturnType<typeof useVersionCheck>
