import { buildComputerUsePayload } from '../packages/package-manager/tools/build-computer-use-payload.mjs'
import { buildPresentations } from './presentation-build.mjs'
export default async function setup() {
  await buildPresentations()
  await buildComputerUsePayload({ buildClient: false })
}
