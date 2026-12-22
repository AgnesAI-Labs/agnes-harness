import { WriteStream } from 'node:fs'
import { Socket } from 'node:net'
import { type MainIO, main } from '@agnes/cli'

// Compiled by tsc -b packages/cli with exactOptionalPropertyTypes.
export function embeddedVersion(io: MainIO) {
  const proto = io.stderr instanceof WriteStream ? WriteStream.prototype : Socket.prototype
  const methods = { write: proto.write, _write: proto._write, _writev: proto._writev }
  return [main(['--version'], io), main(['--version'], { ...io, nativeDiagnosticWrites: methods })]
}
