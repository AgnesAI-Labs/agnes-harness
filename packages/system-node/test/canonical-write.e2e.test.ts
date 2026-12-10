import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it.skipIf(process.platform === 'win32')(
  'reports an uncertain outcome when flock fails after exclusive creation',
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agh-native-create-')))
    try {
      // Interpose only flock in this isolated build. The production openat, fstat and error path run unchanged.
      const header = join(root, 'fault.h')
      const compiler = join(root, 'cc')
      writeFileSync(
        header,
        '#ifndef _GNU_SOURCE\n#define _GNU_SOURCE\n#endif\n#include <errno.h>\n#include <sys/file.h>\n#define flock(fd, op) ((void)(fd), (void)(op), errno = EWOULDBLOCK, -1)\n',
      )
      writeFileSync(compiler, '#!/bin/sh\nexec "$TEST_COMPILER" -include "$TEST_HEADER" "$@"\n', {
        mode: 0o700,
      })
      const build = join(import.meta.dirname, '../scripts/build-native.mjs')
      execFileSync(process.execPath, [build, '--output-dir', root], {
        env: {
          ...process.env,
          CC: compiler,
          TEST_COMPILER: process.env.CC ?? 'cc',
          TEST_HEADER: header,
          AGNES_NATIVE_BUILDER: '',
        },
      })
      const native = createRequire(import.meta.url)(join(root, 'agnes-system.node'))
      const path = join(root, 'created')
      expect(() => native.openCanonicalExclusiveFile(path)).toThrow(
        expect.objectContaining({ code: 'FS_WRITE_OUTCOME_UNKNOWN' }),
      )
      expect(readFileSync(path)).toHaveLength(0)
      expect(() => native.openCanonicalExistingFile(path)).toThrow(
        expect.objectContaining({ code: 'FS_STALE_VERSION' }),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  30_000,
)
