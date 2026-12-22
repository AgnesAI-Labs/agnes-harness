import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { prepareWindowsPrivateDatabase } from '@agnes/host'
import { rpcError } from '@agnes/protocol'

const deny = (): never => {
  throw rpcError('CAPABILITY_DENIED')
}
export function openPrivateDatabase(file: string) {
  // Darwin publishes these root-owned aliases to fixed canonical directories.
  const alias = /^\/(var|tmp)\//.exec(file)?.[0].slice(0, -1)
  if (alias && lstatSync(alias).isSymbolicLink()) {
    if (lstatSync(alias).uid !== 0 || readlinkSync(alias) !== 'private' + alias) deny()
    file = '/private' + file
  }
  const shares = dirname(file),
    profile = dirname(shares)
  if (!process.getuid) {
    prepareWindowsPrivateDatabase(file)
    return new DatabaseSync(file)
  }
  const uid = process.getuid()
  const ancestors: string[] = []
  for (let p = profile; dirname(p) !== p; p = dirname(p)) ancestors.push(p)
  for (const ancestor of ancestors.reverse()) {
    if (!lstatSync(ancestor, { throwIfNoEntry: false })) {
      try {
        mkdirSync(ancestor, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    const st = lstatSync(ancestor)
    if (
      !st.isDirectory() ||
      (st.uid !== uid && st.uid !== 0) ||
      ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0)
    )
      deny()
  }
  const parent = lstatSync(profile)

  if (!parent.isDirectory() || (uid !== undefined && (parent.uid !== uid || (parent.mode & 0o022) !== 0)))
    deny()
  try {
    mkdirSync(shares, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const held = new Map<string, number>()
  const secure = (path: string, directory: boolean) => {
    const fd = openSync(
      path,
      constants.O_NOFOLLOW |
        (directory
          ? constants.O_DIRECTORY | constants.O_RDONLY
          : constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK),
      0o600,
    )
    held.set(path, fd)
    {
      const st = fstatSync(fd)
      if (
        (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1) ||
        (uid !== undefined && st.uid !== uid)
      )
        deny()
      if (directory && uid !== undefined && (st.mode & 0o022) !== 0) deny()
      if (uid !== undefined) fchmodSync(fd, directory ? 0o700 : 0o600)
      const identity = lstatSync(path)
      if (identity.dev !== st.dev || identity.ino !== st.ino || identity.isSymbolicLink()) deny()
    }
  }
  let db: DatabaseSync | undefined
  try {
    secure(shares, true)
    secure(file, false)
    for (const suffix of ['-journal', '-wal', '-shm'])
      if (lstatSync(file + suffix, { throwIfNoEntry: false })) secure(file + suffix, false)
    db = new DatabaseSync(file)
    for (const [path, fd] of held) {
      const before = fstatSync(fd),
        after = lstatSync(path)
      if (before.dev !== after.dev || before.ino !== after.ino) deny()
    }
    return db
  } catch (error) {
    db?.close()
    throw error
  } finally {
    for (const fd of held.values()) closeSync(fd)
  }
}
