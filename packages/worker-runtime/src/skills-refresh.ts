import { assertHostPublication, type Host } from '@agnes/host'
import type { WorkerResourceState } from '@agnes/resource-control-worker'

/** Re-publish the Skill generation from a freshly bootstrapped resource generation. */
export async function refreshSkills(
  host: Host,
  input: WorkerResourceState['skillResources'] | undefined,
): Promise<void> {
  assertHostPublication(await host.refreshSkillRow(input))
}
