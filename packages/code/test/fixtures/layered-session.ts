import { actor, openSession } from '@agnes/core/testkit'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
export async function layeredSession(options: Parameters<typeof openSession>[0]) {
  const storage = createSqliteStorage({ file: ':memory:' })
  const pins = {
    assembly: 'layered',
    results: 'typed',
    summary: 'structured-sync',
    refs: 'scoped-v1',
  } as const
  try {
    const opened = await openSession({
      ...options,
      clock: Date.now,
      tracked: {
        storage,
        contextPipeline: pins,
        contextStart: [
          {
            type: 'session/start',
            origin: 'system',
            trust: 'trusted',
            actor,
            data: {
              key: 'k',
              contextPipeline: pins,
              agnesVersion: 'test',
              resolvedProfileHash: null,
              preset: null,
            },
          },
        ],
      },
      historyAuthorizer: { authorize: () => ({ allow: true, authEpoch: 'a'.repeat(64) }) },
      resolveAuthSnapshot: async ({ session, incarnation, lane, purpose }) => ({
        ctx: {
          principal: 'p',
          workspace: 'w',
          workspaceBindingHash: 'f'.repeat(64),
          viewSession: session,
          viewIncarnation: incarnation,
          lane,
          purpose,
        },
        current: () => true,
        snapshot: {} as import('@agnes/core-common/context-pipeline').VerifiedAuthSnapshot,
        deps: [],
      }),
    })
    return {
      session: opened.session,
      log: opened.log,
      async close() {
        try {
          await opened.session.close()
        } finally {
          await storage.close()
        }
      },
    }
  } catch (error) {
    await storage.close()
    throw error
  }
}
