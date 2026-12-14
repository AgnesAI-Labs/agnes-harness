import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { BUNDLED_EXAMPLES } from '@agnes/package-manager'
import { checkPackagedClientModules } from './client-module-check.js'
import { copyExamplePayload } from './example-payload.js'

const repoPackages = join(import.meta.dirname, '../..')

/** Ship the curated example payload independently of the user's workspace. */
export async function copyBundledExamples(outputDirectory: string): Promise<void> {
  for (const { family, name } of BUNDLED_EXAMPLES) {
    const source = join(repoPackages, '..', 'examples', family, name)
    if (!existsSync(join(source, 'package.json'))) continue
    const destination = join(outputDirectory, 'bundled-examples', family, name)
    await copyExamplePayload(source, destination)
    await checkPackagedClientModules(destination)
  }
}
