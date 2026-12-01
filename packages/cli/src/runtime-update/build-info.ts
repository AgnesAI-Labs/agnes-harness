import { HARNESS_VERSION } from '@agnes/protocol'
import type { RuntimeBuildInfo } from '@agnes/protocol/gen/app-server'

declare const AGNES_BUILD_INFO: RuntimeBuildInfo | undefined
/** Immutable metadata embedded by the build, never the checkout's current HEAD. */
export function runtimeBuildInfo(): RuntimeBuildInfo {
  return typeof AGNES_BUILD_INFO === 'object'
    ? { ...AGNES_BUILD_INFO }
    : {
        schemaVersion: 1,
        version: HARNESS_VERSION,
        buildId: null,
        commit: null,
        builtAt: null,
        distribution: 'unknown',
      }
}
