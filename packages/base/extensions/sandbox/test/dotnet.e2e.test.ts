import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { seatbeltConfine } from '../src/backends.js'

const mac = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')
const sdk = mac && spawnSync('dotnet', ['--list-sdks'], { encoding: 'utf8' }).stdout?.trim()

it.runIf(sdk)(
  'builds offline without a caller TMPDIR and leaves the next .NET process unchanged',
  () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'agh dotnet-')))
    const env = {
      PATH: process.env.PATH,
      HOME: cwd,
      DOTNET_CLI_HOME: cwd,
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      DOTNET_NOLOGO: '1',
      DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: 'true',
    }
    const run = ([file, ...args]: string[], inherited = false) => {
      if (!file) throw new Error('Missing command')
      return execFileSync(file, args, {
        cwd,
        env: inherited ? { ...env, TMPDIR: tmpdir() } : env,
        encoding: 'utf8',
        timeout: 90000,
      }).trim()
    }
    try {
      const major = Number(run(['dotnet', '--version']).split('.')[0])
      const target = `net${major}.0`
      writeFileSync(
        join(cwd, 'NuGet.Config'),
        '<configuration><packageSources><clear /></packageSources></configuration>',
      )
      for (const name of ['app', 'a', 'b']) {
        mkdirSync(join(cwd, name))
        const exe = name === 'app'
        writeFileSync(
          join(cwd, name, `${name}.csproj`),
          `<Project Sdk="Microsoft.NET.Sdk">
        <PropertyGroup><TargetFramework>${target}</TargetFramework>${exe ? '<OutputType>Exe</OutputType>' : ''}</PropertyGroup>
        ${exe ? '<ItemGroup><ProjectReference Include="../a/a.csproj"/><ProjectReference Include="../b/b.csproj"/></ItemGroup>' : ''}
      </Project>`,
        )
      }
      writeFileSync(
        join(cwd, 'app/Program.cs'),
        'System.Console.WriteLine(System.Environment.ProcessorCount);',
      )
      const options = { cwd, allowPaths: [cwd], denyPaths: [] }
      const build = 'dotnet build app/app.csproj'
      const app = `dotnet app/bin/Debug/${target}/app.dll`
      run(seatbeltConfine(build.split(' '), options, false))
      const baseline = run(app.split(' '))
      const result = run(
        seatbeltConfine(
          ['sh', '-c', `${build} --no-restore --no-incremental && ${app}`],
          { ...options, loopbackServe: true },
          false,
        ),
        true,
      )
      expect(result.split('\n').at(-1)).toBe(baseline)
      expect(readdirSync(cwd).filter((name) => name.startsWith('.agh-dotnet-'))).toEqual([])
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  },
  200000,
)

it.runIf(mac)('preserves build arguments, overrides and failure status and cleans up after errors', () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'agh dotnet-')))
  try {
    const file = join(cwd, 'dotnet')
    writeFileSync(file, '#!/bin/sh\nprintf "%s\\n" "$UseSharedCompilation" "$@"\nexit 17\n', { mode: 0o700 })
    const options = { cwd, allowPaths: [cwd], denyPaths: [] }
    const argv = [file, 'msbuild', 'a b; echo unexpected', '/MaxCpuCount:2']
    const shell = ['/bin/zsh', '-c', 'dotnet msbuild "$@"', 'test', ...argv.slice(2)]
    for (const command of [argv, shell]) {
      const [exe, ...args] = seatbeltConfine(command, options, false)
      if (!exe) throw new Error('Missing sandbox executable')
      const result = spawnSync(exe, args, {
        cwd,
        encoding: 'utf8',
        env: { PATH: cwd, HOME: cwd, UseSharedCompilation: 'true' },
      })
      expect(result.status).toBe(17)
      expect(result.stdout.trim().split('\n')).toEqual(['true', ...argv.slice(1)])
      expect(readdirSync(cwd)).toEqual(['dotnet'])
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
