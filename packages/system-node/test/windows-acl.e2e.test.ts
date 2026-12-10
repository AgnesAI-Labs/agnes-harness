// Real NTFS behaviour of the Windows workspace grant primitives, on synthetic directories under the
// system temporary directory. The non-NTFS case attaches a small FAT32 virtual disk and needs an
// elevated shell.
import { execFileSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, parse } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  applyWindowsAclGrant,
  inspectWindowsAcl,
  readWindowsObjectIdentity,
  restoreWindowsAclGrant,
  type WindowsAclSnapshot,
  windowsAclFingerprint,
  windowsAclGrantEntries,
} from '../src/windows-acl.js'
import { createWindowsAclWorker } from '../src/windows-acl-worker.js'

const USERS = '*S-1-5-32-545'
let base = ''
let scripts = ''
const links: string[] = []

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'agh-acl-'))
  scripts = mkdtempSync(join(tmpdir(), 'agh-acl-tools-'))
})
afterEach(() => {
  for (const link of links.splice(0)) rmdirSync(link)
  // Fixtures may carry protected, empty or NULL DACLs; reset them before removal. icacls reports a
  // nonzero status for any object it skips, and the removal below still fails loudly if needed.
  for (const directory of [base, scripts]) {
    try {
      execFileSync('icacls', [directory, '/reset', '/T', '/C', '/Q'], { stdio: 'ignore' })
    } catch {}
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 })
  }
})

const pause = new Int32Array(new SharedArrayBuffer(4))
const code = (expected: string) => expect.objectContaining({ code: expected })
const icacls = (path: string, ...args: string[]) => execFileSync('icacls', [path, ...args], { stdio: 'pipe' })
const writeSid = () => `S-1-4-${randomInt(1, 2 ** 30)}-${randomInt(1, 2 ** 30)}`
const aces = (sddl: string) => sddl.match(/\([^()]*\)/g) ?? []
const key = (snapshot: { identity: { volumeId: string; fileId: string } }) =>
  `${snapshot.identity.volumeId}:${snapshot.identity.fileId}`

function currentUserSid(): string {
  const line = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).trim()
  const sid = /"(S-1-[\d-]+)"$/.exec(line)?.[1]
  if (!sid) throw new Error(`Cannot read the current user SID from: ${line}`)
  return sid
}

// SetFileSecurityW with a self-relative descriptor whose DACL is present but NULL. Neither icacls
// nor the .NET ACL classes can express a NULL DACL.
function setNullDacl(directory: string, file: string): void {
  const script = join(scripts, 'null-dacl.ps1')
  writeFileSync(
    script,
    `param([string]$Directory, [string]$File)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class AghNullDacl {
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool SetFileSecurityW(string name, uint information, byte[] descriptor);
  public static void Apply(string path) {
    byte[] descriptor = new byte[20];
    descriptor[0] = 1; descriptor[2] = 0x04; descriptor[3] = 0x80;
    if (!SetFileSecurityW(path, 4, descriptor)) throw new Win32Exception(Marshal.GetLastWin32Error());
  }
}
'@
[AghNullDacl]::Apply($Directory)
[AghNullDacl]::Apply($File)
`,
  )
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, directory, file],
    { stdio: 'pipe', timeout: 45_000 },
  )
}

function workspace(): string {
  const root = join(base, '工作 区')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'a.txt'), 'a')
  mkdirSync(join(root, 'own'))
  writeFileSync(join(root, 'own', 'b.txt'), 'b')
  icacls(join(root, 'own'), '/grant', `${USERS}:(OI)(CI)(RX)`)
  icacls(root, '/grant', `${USERS}:(RX)`)
  return root
}

// Gives an empty directory a reparse point with a third-party, non-name-surrogate tag, which is
// what a cloud-file placeholder (OneDrive Files On-Demand) looks like to everything but its filter.
function setPlaceholderTag(path: string): void {
  const script = join(scripts, 'placeholder.ps1')
  writeFileSync(
    script,
    `param([string]$Path)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class AghPlaceholder {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(SafeFileHandle handle, uint code, byte[] input, uint inputSize, IntPtr output, uint outputSize, out uint returned, IntPtr overlapped);
  public static void Apply(string path) {
    using (SafeFileHandle handle = CreateFileW(path, 0x40000000, 7, IntPtr.Zero, 3, 0x02000000 | 0x00200000, IntPtr.Zero)) {
      if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      byte[] buffer = new byte[28];
      BitConverter.GetBytes(0x00000234u).CopyTo(buffer, 0);
      BitConverter.GetBytes((ushort)4).CopyTo(buffer, 4);
      Guid.NewGuid().ToByteArray().CopyTo(buffer, 8);
      uint returned;
      if (!DeviceIoControl(handle, 0x000900A4, buffer, (uint)buffer.Length, IntPtr.Zero, 0, out returned, IntPtr.Zero))
        throw new Win32Exception(Marshal.GetLastWin32Error());
    }
  }
}
'@
[AghPlaceholder]::Apply($Path)
`,
  )
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, path],
    { stdio: 'pipe' },
  )
}

function logonSid(): string {
  const text = execFileSync('whoami', ['/logonid'], { encoding: 'utf8' }).trim()
  const sid = /S-1-5-5-\d+-\d+/.exec(text)?.[0]
  if (!sid) throw new Error(`Cannot read the logon SID from: ${text}`)
  return sid
}

function grant(before: WindowsAclSnapshot, sid: string) {
  const result = applyWindowsAclGrant({ before, grantId: 'grant-1', writeSid: sid })
  const root = result.changes.find((change) => key(change) === key(before))
  return { result, root }
}

describe.skipIf(process.platform !== 'win32')('Windows ACL primitives on NTFS', () => {
  it('keeps one identity for a Chinese, spaced and long root across inspections', () => {
    const root = join(base, '工作 区 空格')
    const long = join(root, 'a'.repeat(100), 'b'.repeat(100), 'c'.repeat(100))
    mkdirSync(long, { recursive: true })
    expect(long.length).toBeGreaterThan(260)
    for (const path of [root, long]) {
      const first = inspectWindowsAcl(path)
      const second = inspectWindowsAcl(path)
      expect(second.identity).toEqual(first.identity)
      expect(first.path).toBe(realpathSync.native(path))
      expect(first.fingerprint).toBe(windowsAclFingerprint(first.identity, first.securityDescriptor))
      // An NTFS file reference is a 64-bit number; the 128-bit ID reads the same.
      expect(BigInt(`0x${first.identity.fileId}`)).toBe(statSync(path, { bigint: true }).ino)
    }
  })

  it('a replacement directory never inherits the root identity', () => {
    const root = join(base, 'project')
    const moved = join(base, 'archived')
    mkdirSync(root)
    const before = inspectWindowsAcl(root)
    renameSync(root, moved)
    mkdirSync(root)
    expect(inspectWindowsAcl(root).identity).not.toEqual(before.identity)
    expect(inspectWindowsAcl(moved).identity).toEqual(before.identity)
    expect(() => applyWindowsAclGrant({ before, grantId: 'grant-1', writeSid: writeSid() })).toThrow(
      code('E_ACL_IDENTITY_MISMATCH'),
    )
  })

  it('refuses a drive root, links, files and missing roots', () => {
    expect(() => inspectWindowsAcl(parse(base).root)).toThrow(code('E_ACL_DRIVE_ROOT'))
    const target = join(base, 'target')
    const link = join(base, 'link')
    mkdirSync(join(target, 'child'), { recursive: true })
    symlinkSync(target, link, 'junction')
    links.push(link)
    expect(() => inspectWindowsAcl(link)).toThrow(code('E_ACL_REPARSE'))
    expect(() => inspectWindowsAcl(join(link, 'child'))).toThrow(code('E_ACL_REPARSE'))
    writeFileSync(join(base, 'file'), '')
    expect(() => inspectWindowsAcl(join(base, 'file'))).toThrow(code('ENOTDIR'))
    expect(() => inspectWindowsAcl(join(base, 'missing'))).toThrow(code('ENOENT'))
  })

  it('reads a root identity under the same refusals, without the tree', () => {
    const root = workspace()
    expect(readWindowsObjectIdentity(root)).toEqual(inspectWindowsAcl(root).identity)
    const link = join(base, 'identity-link')
    symlinkSync(root, link, 'junction')
    links.push(link)
    expect(() => readWindowsObjectIdentity(link)).toThrow(code('E_ACL_REPARSE'))
    expect(() => readWindowsObjectIdentity(join(link, 'src'))).toThrow(code('E_ACL_REPARSE'))
    expect(() => readWindowsObjectIdentity(parse(base).root)).toThrow(code('E_ACL_DRIVE_ROOT'))
    expect(() => readWindowsObjectIdentity(join(base, 'missing'))).toThrow(code('ENOENT'))
  })

  it('records a link that stays inside the root and refuses one that leaves it', () => {
    const root = join(base, 'root')
    mkdirSync(join(root, 'real'), { recursive: true })
    mkdirSync(join(base, 'outside'))
    const inside = join(root, 'inside-link')
    symlinkSync(join(root, 'real'), inside, 'junction')
    links.push(inside)
    expect(inspectWindowsAcl(root).descendants.map(({ path }) => basename(path))).toContain('inside-link')
    const outside = join(root, 'outside-link')
    symlinkSync(join(base, 'outside'), outside, 'junction')
    links.push(outside)
    expect(() => inspectWindowsAcl(root)).toThrow(code('E_ACL_REPARSE'))
  })

  it('refuses a volume that is not NTFS', () => {
    try {
      execFileSync('net', ['session'], { stdio: 'ignore' })
    } catch {
      throw new Error('This case needs an elevated shell: it attaches a FAT32 virtual disk with diskpart')
    }
    const letter = [...'ZYXWVUTSRQPONMLKJIHG'].find((candidate) => !existsSync(`${candidate}:\\`))
    if (!letter) throw new Error('No free drive letter for the FAT32 virtual disk')
    const disk = join(scripts, 'fat32.vhd')
    const diskpart = (name: string, lines: string[]) => {
      const script = join(scripts, name)
      writeFileSync(script, `${lines.join('\r\n')}\r\n`)
      execFileSync('diskpart', ['/s', script], { stdio: 'pipe' })
    }
    diskpart('attach.txt', [
      `create vdisk file="${disk}" maximum=64 type=expandable`,
      `select vdisk file="${disk}"`,
      'attach vdisk',
      'create partition primary',
      'format fs=fat32 quick label=AGHACL',
      `assign letter=${letter}`,
    ])
    try {
      const deadline = Date.now() + 30_000
      while (!existsSync(`${letter}:\\`) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 250)
      const root = `${letter}:\\workspace`
      mkdirSync(root)
      expect(() => inspectWindowsAcl(root)).toThrow(code('E_ACL_UNSUPPORTED_VOLUME'))
    } finally {
      diskpart('detach.txt', [`select vdisk file="${disk}"`, 'detach vdisk'])
    }
  }, 120_000)

  it('tells a NULL DACL from an empty DACL', () => {
    const nullRoot = join(base, 'null-root')
    mkdirSync(nullRoot)
    const root = join(base, 'root')
    mkdirSync(root)
    const nullFile = join(root, 'null.txt')
    writeFileSync(nullFile, '')
    setNullDacl(nullRoot, nullFile)
    expect(() => inspectWindowsAcl(nullRoot)).toThrow(code('E_ACL_NULL_DACL'))

    // An empty DACL grants nothing, and every open asks for SYNCHRONIZE besides what it names, so not
    // even the owner can open such an object to read its descriptor: it is refused for missing
    // rights, never taken for a NULL DACL.
    const emptyTree = join(base, 'empty-tree')
    mkdirSync(emptyTree)
    writeFileSync(join(emptyTree, 'empty.txt'), '')
    icacls(join(emptyTree, 'empty.txt'), '/inheritance:r')
    expect(() => inspectWindowsAcl(emptyTree)).toThrow(
      expect.objectContaining({ code: 'EACCES', path: join(realpathSync.native(emptyTree), 'empty.txt') }),
    )
    expect(() => inspectWindowsAcl(root)).toThrow(
      expect.objectContaining({ code: 'E_ACL_NULL_DACL', path: join(realpathSync.native(root), 'null.txt') }),
    )

    // An empty root DACL denies listing it: refused for missing rights, not as a NULL DACL.
    const emptyRoot = join(base, 'empty-root')
    mkdirSync(emptyRoot)
    icacls(emptyRoot, '/inheritance:r')
    expect(() => inspectWindowsAcl(emptyRoot)).toThrow(code('EACCES'))
  }, 60_000)

  it('refuses a grant without the rights it needs and leaves the root unchanged', () => {
    const root = join(base, 'root')
    mkdirSync(join(root, 'src'), { recursive: true })
    icacls(root, '/inheritance:r', '/grant:r', `*${currentUserSid()}:(OI)(CI)M`, '*S-1-5-18:(OI)(CI)F')
    const before = inspectWindowsAcl(root)
    expect(() => applyWindowsAclGrant({ before, grantId: 'grant-1', writeSid: writeSid() })).toThrow(
      code('EACCES'),
    )
    expect(inspectWindowsAcl(root).fingerprint).toBe(before.fingerprint)
  })

  it('can grant a writable workspace through an ancestor without explicit traverse access', () => {
    const ancestor = join(base, 'ancestor')
    const root = join(ancestor, '工作 区')
    mkdirSync(root, { recursive: true })
    // The normal Windows token can traverse a path without FILE_TRAVERSE on an open handle.
    // Apply a deny to the ancestor only; it must not affect the workspace's own permissions.
    icacls(ancestor, '/deny', `*${currentUserSid()}:(X)`)
    const before = inspectWindowsAcl(root)
    const { result, root: change } = grant(before, writeSid())
    expect(result.complete, JSON.stringify(result.failures)).toBe(true)
    expect(change?.added).toHaveLength(3)
  })

  it('grants, keeps every other entry, allows ordinary work and restores exactly', () => {
    const root = workspace()
    const before = inspectWindowsAcl(root)
    expect(before.descendants.map(({ path }) => basename(path))).toContain('own')
    expect(before.inheritedDescendants).toBeGreaterThanOrEqual(2)
    const sid = writeSid()
    const { result, root: change } = grant(before, sid)
    expect(result.failures).toEqual([])
    expect(result.complete, JSON.stringify(result.failures)).toBe(true)
    expect(change?.added).toHaveLength(3)
    expect(change?.added).toEqual(expect.arrayContaining([...windowsAclGrantEntries(sid)]))
    expect(change?.removed).toEqual([])
    // A directory below the root inherits all three entries (0x10 marks them inherited).
    const own = result.changes.find(({ path }) => basename(path) === 'own')
    expect(own?.added).toHaveLength(3)
    expect(own?.added).toEqual(
      expect.arrayContaining([
        { kind: 'allow', sid, mask: 0x110156, flags: 0x13 },
        { kind: 'deny', sid: 'S-1-1-0', mask: 0x40, flags: 0x12 },
        { kind: 'label', sid: 'S-1-16-4096', mask: 0x01, flags: 0x13 },
      ]),
    )
    expect(own?.removed).toEqual([])

    const granted = inspectWindowsAcl(root)
    expect(granted.fingerprint).toBe(change?.afterFingerprint)
    for (const ace of aces(before.securityDescriptor)) expect(granted.securityDescriptor).toContain(ace)
    const grantedOwn = granted.descendants.find(({ path }) => basename(path) === 'own')
    const beforeOwn = before.descendants.find(({ path }) => basename(path) === 'own')
    for (const ace of aces(beforeOwn?.securityDescriptor ?? '').filter((ace) => !ace.includes('ID;')))
      expect(grantedOwn?.securityDescriptor).toContain(ace)

    for (const directory of [root, join(root, 'own'), join(root, 'src')]) {
      const file = join(directory, 'new.txt')
      writeFileSync(file, 'one')
      appendFileSync(file, 'two')
      expect(readFileSync(file, 'utf8')).toBe('onetwo')
      renameSync(file, join(directory, 'renamed.txt'))
      rmSync(join(directory, 'renamed.txt'))
      mkdirSync(join(directory, 'made'))
      writeFileSync(join(directory, 'made', 'x'), 'x')
      rmSync(join(directory, 'made'), { recursive: true })
    }
    expect(inspectWindowsAcl(root).fingerprint).toBe(change?.afterFingerprint)

    const restored = restoreWindowsAclGrant({
      before,
      grantId: 'grant-1',
      expectedCurrentFingerprint: change?.afterFingerprint ?? '',
      removableChanges: change?.added ?? [],
    })
    expect(restored.failures).toEqual([])
    expect(restored.complete, JSON.stringify(restored.failures)).toBe(true)
    const after = inspectWindowsAcl(root)
    expect(after.securityDescriptor).toBe(before.securityDescriptor)
    expect(after.fingerprint).toBe(before.fingerprint)
    expect(after.securityDescriptor).not.toContain(sid)
    const now = new Map(after.descendants.map((item) => [key(item), item]))
    for (const item of before.descendants)
      expect(now.get(key(item))?.securityDescriptor).toBe(item.securityDescriptor)
  })

  it('keeps an entry another grant shares when only the exclusive ones are removed', () => {
    const root = workspace()
    const first = grant(inspectWindowsAcl(root), writeSid())
    const second = grant(inspectWindowsAcl(root), writeSid())
    expect(second.result.complete, JSON.stringify(second.result.failures)).toBe(true)
    // The deny and the label already stood, so the second grant only added its own allow entry.
    expect(second.root?.added.map(({ kind }) => kind)).toEqual(['allow'])
    const restored = restoreWindowsAclGrant({
      before: inspectWindowsAcl(root),
      grantId: 'grant-2',
      expectedCurrentFingerprint: second.root?.afterFingerprint ?? '',
      removableChanges: second.root?.added ?? [],
    })
    expect(restored.complete, JSON.stringify(restored.failures)).toBe(true)
    const after = inspectWindowsAcl(root)
    expect(after.fingerprint).toBe(first.root?.afterFingerprint)
  })

  it('reaches a hard-linked file through every name and takes the grant back from all of them', () => {
    const root = join(base, 'root')
    mkdirSync(root)
    const outside = join(base, 'outside.txt')
    writeFileSync(outside, 'shared')
    linkSync(outside, join(root, 'alias.txt'))
    const before = inspectWindowsAcl(root)
    expect(before.descendants).toEqual([])
    const sid = writeSid()
    const { result, root: change } = grant(before, sid)
    expect(result.complete, JSON.stringify(result.failures)).toBe(true)
    // One descriptor serves both names, so the grant is visible through the outside name too.
    expect(execFileSync('icacls', [outside], { encoding: 'utf8' })).toContain(sid)
    const restored = restoreWindowsAclGrant({
      before,
      grantId: 'grant-1',
      expectedCurrentFingerprint: change?.afterFingerprint ?? '',
      removableChanges: change?.added ?? [],
    })
    expect(restored.complete, JSON.stringify(restored.failures)).toBe(true)
    expect(execFileSync('icacls', [outside], { encoding: 'utf8' })).not.toContain(sid)
  })

  it('accepts a root that is a non-surrogate reparse point, as a cloud-file placeholder is', () => {
    const root = join(base, 'placeholder')
    mkdirSync(root)
    setPlaceholderTag(root)
    try {
      // Node's stat follows the reparse point, which no filter handles here; fsutil reads the tag.
      expect(execFileSync('fsutil', ['reparsepoint', 'query', root], { encoding: 'utf8' })).toMatch(
        /0x0*234\b/i,
      )
      expect(readWindowsObjectIdentity(root)).toMatchObject({
        volumeId: expect.any(String),
        fileId: expect.any(String),
      })
    } finally {
      execFileSync('fsutil', ['reparsepoint', 'delete', root], { stdio: 'ignore' })
    }
  })

  it('holds the root and its parent against renames while a walk runs', async () => {
    const root = join(base, 'held', 'tree')
    for (let folder = 0; folder < 60; folder++) {
      const path = join(root, `folder-${folder}`)
      mkdirSync(path, { recursive: true })
      for (let file = 0; file < 60; file++) writeFileSync(join(path, `file-${file}.txt`), 'x')
    }
    const worker = createWindowsAclWorker()
    try {
      await worker.inspect(join(base, 'held'))
      // A rename that lands before the worker opens the root makes the walk fail with ENOENT; that is
      // the directory being absent, not a hold failing, so the attempt is repeated.
      let attempts = { root: [] as string[], parent: [] as string[] }
      let walked: Awaited<ReturnType<typeof worker.inspect>> | undefined
      for (let round = 0; round < 4 && !walked; round++) {
        attempts = { root: [], parent: [] }
        let done = false
        const walk = worker.inspect(root).finally(() => {
          done = true
        })
        walk.catch(() => undefined)
        // Each attempt in order: 'renamed', or the code that refused it. The worker takes its holds a
        // moment after the request and the result arrives a moment after it lets them go, so a rename
        // may succeed at either end; none may succeed between two refused ones.
        Atomics.wait(pause, 0, 0, 20)
        while (!done) {
          for (const [name, from, to] of [
            ['root', root, join(base, 'held', 'moved')],
            ['parent', join(base, 'held'), join(base, 'held-moved')],
          ] as const) {
            try {
              renameSync(from, to)
              renameSync(to, from)
              attempts[name].push('renamed')
            } catch (error) {
              const found = (error as { code?: string }).code
              if (found !== 'EBUSY' && found !== 'EPERM' && found !== 'EACCES') throw error
              attempts[name].push(found)
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        try {
          walked = await walk
        } catch (error) {
          if ((error as { code?: string }).code !== 'ENOENT') throw error
        }
      }
      expect(walked?.inheritedDescendants).toBeGreaterThan(3600)
      const held = (list: string[]) =>
        list.slice(
          list.findIndex((item) => item !== 'renamed'),
          list.findLastIndex((item) => item !== 'renamed') + 1,
        )
      expect([...attempts.root, ...attempts.parent].some((item) => item !== 'renamed')).toBe(true)
      expect(held(attempts.root), JSON.stringify(attempts)).not.toContain('renamed')
      expect(held(attempts.parent), JSON.stringify(attempts)).not.toContain('renamed')
    } finally {
      await worker.close()
    }
  })

  it('runs the primitives on a worker thread with the same results', async () => {
    const root = workspace()
    const worker = createWindowsAclWorker()
    try {
      const before = await worker.inspect(root)
      expect(before).toEqual(inspectWindowsAcl(root))
      const sid = writeSid()
      const result = await worker.apply({ before, grantId: 'grant-1', writeSid: sid })
      expect(result.complete, JSON.stringify(result.failures)).toBe(true)
      expect(result.ownedFingerprint).toBe(inspectWindowsAcl(root).ownedFingerprint)
      const change = result.changes.find((item) => key(item) === key(before))
      const restored = await worker.restore({
        before,
        grantId: 'grant-1',
        expectedCurrentFingerprint: change?.afterFingerprint ?? '',
        removableChanges: change?.added ?? [],
      })
      expect(restored.complete, JSON.stringify(restored.failures)).toBe(true)
      expect(inspectWindowsAcl(root).securityDescriptor).toBe(before.securityDescriptor)
      expect(inspectWindowsAcl(root).fingerprint).toBe(before.fingerprint)
    } finally {
      await worker.close()
    }
  })

  it('keeps the owned fingerprint of an inner root while an outer grant comes and goes', () => {
    const outer = workspace()
    const inner = join(outer, 'src')
    const innerSid = writeSid()
    const innerBefore = inspectWindowsAcl(inner)
    const { root: innerChange } = grant(innerBefore, innerSid)
    const innerGranted = inspectWindowsAcl(inner)
    const outerBefore = inspectWindowsAcl(outer)
    const { result, root: outerChange } = grant(outerBefore, writeSid())
    expect(result.complete, JSON.stringify(result.failures)).toBe(true)
    const nested = inspectWindowsAcl(inner)
    expect(nested.fingerprint).not.toBe(innerGranted.fingerprint)
    expect(nested.ownedFingerprint).toBe(innerGranted.ownedFingerprint)
    restoreWindowsAclGrant({
      before: outerBefore,
      grantId: 'grant-1',
      expectedCurrentFingerprint: outerChange?.afterFingerprint ?? '',
      removableChanges: outerChange?.added ?? [],
    })
    expect(inspectWindowsAcl(inner).ownedFingerprint).toBe(innerGranted.ownedFingerprint)
    restoreWindowsAclGrant({
      before: innerBefore,
      grantId: 'grant-1',
      expectedCurrentFingerprint: inspectWindowsAcl(inner).fingerprint,
      removableChanges: innerChange?.added ?? [],
    })
    expect(inspectWindowsAcl(inner).securityDescriptor).toBe(innerBefore.securityDescriptor)
    expect(inspectWindowsAcl(inner).fingerprint).toBe(innerBefore.fingerprint)
  })

  it('refuses a root or object that gives Everyone or the logon session a write right', () => {
    const everyone = workspace()
    icacls(everyone, '/grant', '*S-1-1-0:(OI)(CI)(M)')
    const before = inspectWindowsAcl(everyone)
    expect(() => applyWindowsAclGrant({ before, grantId: 'grant-1', writeSid: writeSid() })).toThrow(
      code('E_ACL_BROAD_WRITE'),
    )
    expect(inspectWindowsAcl(everyone).fingerprint).toBe(before.fingerprint)

    rmSync(join(base, '工作 区'), { recursive: true, force: true })
    const root = workspace()
    icacls(join(root, 'src', 'a.txt'), '/grant', `*${logonSid()}:(W)`)
    const snapshot = inspectWindowsAcl(root)
    expect(() =>
      applyWindowsAclGrant({ before: snapshot, grantId: 'grant-1', writeSid: writeSid() }),
    ).toThrow(
      expect.objectContaining({
        code: 'E_ACL_BROAD_WRITE',
        path: realpathSync.native(join(root, 'src', 'a.txt')),
      }),
    )
    expect(inspectWindowsAcl(root)).toEqual(snapshot)
    // Read access for everyone is ordinary and stays allowed.
    icacls(join(root, 'src', 'a.txt'), '/remove:g', `*${logonSid()}`)
    icacls(root, '/grant', '*S-1-1-0:(OI)(CI)(RX)')
    expect(grant(inspectWindowsAcl(root), writeSid()).result.complete).toBe(true)
  })

  it('refuses a tree with entries inherited from where it was before a move, changing nothing', () => {
    // A folder moved within a volume keeps what it inherited at its old place.
    const old = join(base, 'old-parent')
    const fresh = join(base, 'new-parent')
    mkdirSync(join(old, 'proj', 'inner'), { recursive: true })
    mkdirSync(fresh)
    icacls(old, '/grant', '*S-1-5-32-546:(OI)(CI)(RX)')
    const root = join(fresh, 'proj')
    renameSync(join(old, 'proj'), root)
    const before = inspectWindowsAcl(root)
    expect(() => applyWindowsAclGrant({ before, grantId: 'grant-1', writeSid: writeSid() })).toThrow(
      code('E_ACL_STALE_INHERITANCE'),
    )
    expect(inspectWindowsAcl(root)).toEqual(before)
    expect(inspectWindowsAcl(join(root, 'inner')).securityDescriptor).toContain(';;;BG)')

    // Re-applying inheritance from the current parent clears it; then the grant goes ahead.
    icacls(root, '/reset', '/T')
    expect(grant(inspectWindowsAcl(root), writeSid()).result.complete).toBe(true)

    // The same for a folder moved into a workspace: it is named, and nothing below is replaced.
    mkdirSync(join(old, 'moved-in'))
    const workspaceRoot = workspace()
    renameSync(join(old, 'moved-in'), join(workspaceRoot, 'src', 'moved-in'))
    const snapshot = inspectWindowsAcl(workspaceRoot)
    expect(() =>
      applyWindowsAclGrant({ before: snapshot, grantId: 'grant-1', writeSid: writeSid() }),
    ).toThrow(
      expect.objectContaining({
        code: 'E_ACL_STALE_INHERITANCE',
        path: realpathSync.native(join(workspaceRoot, 'src', 'moved-in')),
      }),
    )
    expect(inspectWindowsAcl(workspaceRoot)).toEqual(snapshot)
    expect(inspectWindowsAcl(join(workspaceRoot, 'src', 'moved-in')).securityDescriptor).toContain(';;;BG)')
  })

  it('refuses to write over a concurrent ACL change', () => {
    const root = workspace()
    const stale = inspectWindowsAcl(root)
    icacls(root, '/grant', '*S-1-5-32-546:(RX)')
    const sid = writeSid()
    expect(() => applyWindowsAclGrant({ before: stale, grantId: 'grant-1', writeSid: sid })).toThrow(
      code('E_ACL_CHANGED'),
    )
    expect(inspectWindowsAcl(root).securityDescriptor).not.toContain(sid)

    const before = inspectWindowsAcl(root)
    icacls(join(root, 'src', 'a.txt'), '/grant', '*S-1-5-32-546:(R)')
    expect(() => applyWindowsAclGrant({ before, grantId: 'grant-1', writeSid: sid })).toThrow(
      code('E_ACL_CHANGED'),
    )
    expect(inspectWindowsAcl(root).securityDescriptor).not.toContain(sid)

    const { root: change } = grant(inspectWindowsAcl(root), sid)
    icacls(root, '/grant', '*S-1-5-32-547:(RX)')
    const changed = inspectWindowsAcl(root)
    expect(() =>
      restoreWindowsAclGrant({
        before: changed,
        grantId: 'grant-1',
        expectedCurrentFingerprint: change?.afterFingerprint ?? '',
        removableChanges: change?.added ?? [],
      }),
    ).toThrow(code('E_ACL_CHANGED'))
    expect(inspectWindowsAcl(root).securityDescriptor).toContain(sid)
  })
})
