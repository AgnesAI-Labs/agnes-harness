export function createInitialUpdaterSnapshot({ currentVersion, currentCommit = null, platform, arch }) {
  return {
    currentVersion,
    currentCommit,
    platform,
    arch,
    channel: 'latest',
    lastCheckedAt: null,
    state: { kind: 'idle' },
  }
}

export function reduceUpdaterSnapshot(snapshot, event) {
  switch (event.type) {
    case 'reset-idle':
      return {
        ...snapshot,
        state: { kind: 'idle' },
      }
    case 'check-started':
      return {
        ...snapshot,
        state: { kind: 'checking' },
      }
    case 'up-to-date':
      return {
        ...snapshot,
        lastCheckedAt: event.checkedAt,
        state: {
          kind: 'up-to-date',
          latestVersion: event.latestVersion,
          releaseUrl: event.releaseUrl ?? null,
        },
      }
    case 'download-started':
      return {
        ...snapshot,
        lastCheckedAt: event.checkedAt ?? snapshot.lastCheckedAt,
        state: {
          kind: 'downloading',
          targetVersion: event.targetVersion,
          receivedBytes: 0,
          totalBytes: event.totalBytes,
          percent: 0,
          notes: event.notes,
          releaseUrl: event.releaseUrl,
        },
      }
    case 'download-progress': {
      if (snapshot.state.kind !== 'downloading') return snapshot
      const totalBytes = event.totalBytes > 0 ? event.totalBytes : snapshot.state.totalBytes
      const receivedBytes = Math.min(Math.max(0, event.receivedBytes), totalBytes)
      const percent = totalBytes > 0 ? Math.min(100, Math.floor((receivedBytes / totalBytes) * 100)) : 0
      return {
        ...snapshot,
        state: {
          ...snapshot.state,
          receivedBytes,
          totalBytes,
          percent,
        },
      }
    }
    case 'ready':
      return {
        ...snapshot,
        lastCheckedAt: event.checkedAt ?? snapshot.lastCheckedAt,
        state: {
          kind: 'ready',
          targetVersion: event.targetVersion,
          notes: event.notes,
          releaseUrl: event.releaseUrl,
          assetPath: event.assetPath,
          sha256: event.sha256,
          size: event.size,
        },
      }
    case 'checking-busy':
      return {
        ...snapshot,
        state: {
          kind: 'checking-busy',
          targetVersion: event.targetVersion,
          notes: event.notes,
          releaseUrl: event.releaseUrl,
        },
      }
    case 'blocked-busy':
      return {
        ...snapshot,
        state: {
          kind: 'blocked-busy',
          targetVersion: event.targetVersion,
          activeCount: event.activeCount,
          runningCount: event.runningCount,
          waitingCount: event.waitingCount,
          reason: event.reason,
          notes: event.notes,
          releaseUrl: event.releaseUrl,
        },
      }
    case 'installing':
      return {
        ...snapshot,
        state: {
          kind: 'installing',
          targetVersion: event.targetVersion,
          notes: event.notes,
          releaseUrl: event.releaseUrl,
        },
      }
    case 'manual-required':
      return {
        ...snapshot,
        state: {
          kind: 'manual-required',
          targetVersion: event.targetVersion,
          reason: event.reason,
          assetPath: event.assetPath,
          notes: event.notes,
          releaseUrl: event.releaseUrl,
        },
      }
    case 'error':
      return {
        ...snapshot,
        lastCheckedAt: event.checkedAt ?? snapshot.lastCheckedAt,
        state: {
          kind: 'error',
          code: event.code,
          message: event.message,
          retryable: Boolean(event.retryable),
          releaseUrl: event.releaseUrl ?? null,
          targetVersion: event.targetVersion ?? null,
        },
      }
    default:
      return snapshot
  }
}
