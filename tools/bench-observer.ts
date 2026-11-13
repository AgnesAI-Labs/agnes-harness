// Functional diagnostic: --smoke. Full scenarios refuse until all measurement capabilities exist.
import { main } from './observer-bench/driver.js'

try {
  process.exitCode = await main()
} catch {
  process.stderr.write('Observer benchmark refused: invalid arguments or unavailable isolated output.\n')
  process.exitCode = 1
}
