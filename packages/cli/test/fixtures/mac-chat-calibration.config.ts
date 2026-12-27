// Use the already-built CLI and embedded debug helper. Never regenerate payloads during calibration.
import shared from '../../../../vitest.shared.js'

export default {
  test: {
    exclude: shared.test?.exclude,
    reporters: shared.test?.reporters,
    include: ['packages/cli/test/mac-native-chat.e2e.test.ts'],
    retry: 0,
  },
}
