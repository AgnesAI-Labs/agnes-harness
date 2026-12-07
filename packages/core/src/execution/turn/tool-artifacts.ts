import type { ToolContextDeps } from '@agnes/core-effects/effects/tool-context'
import type { SessionImpl } from '../../step/session.js'
import { retentionForCall } from './tool-result-records.js'
import type { PlannedCall } from './tools.js'

export function toolArtifacts(
  s: SessionImpl,
  call: PlannedCall,
): Pick<ToolContextDeps, 'registerArtifact' | 'artifactJobEvent' | 'retention'> {
  const retention = retentionForCall(s, call)
  return {
    ...(retention ? { retention } : {}),
    registerArtifact: async (artifact) => {
      await s.d.log.append([
        s.ev(
          'x/core/artifact.registered',
          { artifact },
          {
            ignorable: true,
            sourceEventSeqs: [call.argsSeq],
          },
        ),
      ])
    },
    artifactJobEvent: (job) =>
      s.d.log
        .append([s.ev('artifact/job', job, { register: 'artifact/job', sourceEventSeqs: [call.argsSeq] })])
        .then(() => undefined),
  }
}
