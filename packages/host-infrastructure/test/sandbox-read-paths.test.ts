import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeRealpathSync } from '@agnes/system-node/realpath'
import { expect, it } from 'vitest'
import { sandboxFileMasks, sandboxReadPaths } from '../src/sandbox-read-paths.js'

it('partitions aliased roots around missing and later-created private trees on every invocation', () => {
  const temp = mkdtempSync(join(tmpdir(), 'agh-read-paths-'))
  try {
    const root = join(temp, 'root'),
      alias = join(temp, 'alias'),
      denied = join(alias, 'private', 'memory'),
      key = join(root, 'cloud-key')
    mkdirSync(root)
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(root, alias, linkType)
    writeFileSync(join(root, 'public.md'), 'public')
    mkdirSync(join(root, 'public'))
    const publicPaths = new Set([join(root, 'public'), join(root, 'public.md')])
    expect(new Set(sandboxReadPaths([denied, key], root))).toEqual(publicPaths)
    expect(existsSync(denied)).toBe(false)
    expect(sandboxFileMasks([key], [key])).toEqual({ denyPaths: [root], fileDenyPaths: [] })
    expect(sandboxFileMasks([key], [join(alias, 'cloud-key')])).toEqual({
      denyPaths: [root],
      fileDenyPaths: [],
    })
    expect(sandboxFileMasks([key, denied], [])).toEqual({ denyPaths: [key, denied], fileDenyPaths: [] })
    expect(existsSync(key)).toBe(false)
    mkdirSync(denied, { recursive: true })
    writeFileSync(join(denied, 'private.md'), 'private')
    writeFileSync(key, 'synthetic-private-key')
    expect(sandboxFileMasks([key], [key])).toEqual({ denyPaths: [key], fileDenyPaths: [key] })
    expect(sandboxFileMasks([key, denied], [])).toEqual({ denyPaths: [key, denied], fileDenyPaths: [key] })
    expect(() => sandboxFileMasks([denied], [denied])).toThrow('private file is not a regular file')
    symlinkSync(denied, join(root, 'escape-to-private'), linkType)
    expect(new Set(sandboxReadPaths([denied, key], root))).toEqual(publicPaths)
    expect(sandboxReadPaths([root], alias)).toEqual([])
    if (process.platform !== 'win32') {
      const link = join(root, 'key-link')
      symlinkSync(key, link)
      expect(() => sandboxFileMasks([link], [])).toThrow()
      expect(() => sandboxFileMasks([link], [link])).toThrow()
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

it('keeps a repository .git directory denied and masks a linked worktree .git as a file', () => {
  const root = nativeRealpathSync(mkdtempSync(join(tmpdir(), 'agh-git-masks-')))
  try {
    const gitConfig = join(root, '.gitconfig')
    writeFileSync(gitConfig, '')
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: root,
        env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitConfig },
        stdio: 'pipe',
      })
    const worktree = join(root, 'linked')
    const directory = join(root, '.git')
    const file = join(worktree, '.git')
    git('init', '-b', 'main')
    git('-c', 'user.name=test', '-c', 'user.email=a@b.test', 'commit', '--allow-empty', '-m', 'init')
    const denyPaths = [directory, file]
    expect(sandboxFileMasks(denyPaths, [])).toEqual({ denyPaths, fileDenyPaths: [] })
    expect(existsSync(worktree)).toBe(false)
    git('worktree', 'add', '--detach', worktree, 'HEAD')
    expect(lstatSync(directory).isDirectory()).toBe(true)
    expect(lstatSync(file).isFile()).toBe(true)
    expect(sandboxFileMasks(denyPaths, [])).toEqual({ denyPaths, fileDenyPaths: [file] })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
