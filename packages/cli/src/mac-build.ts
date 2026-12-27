declare const __AGH_LOCAL_MAC_CUA__: boolean
declare const __AGH_RELEASE_MAC_CUA__: boolean
declare const __AGH_LOCAL_WINDOWS_CUA__: boolean
export const releaseMacBuild = typeof __AGH_RELEASE_MAC_CUA__ !== 'undefined' && __AGH_RELEASE_MAC_CUA__
export const localMacBuild =
  releaseMacBuild || (typeof __AGH_LOCAL_MAC_CUA__ !== 'undefined' && __AGH_LOCAL_MAC_CUA__)
export const localWindowsBuild = typeof __AGH_LOCAL_WINDOWS_CUA__ !== 'undefined' && __AGH_LOCAL_WINDOWS_CUA__
export const localCuaBuild = localMacBuild || localWindowsBuild
export const windowsUsage = [
  'agh computer-use install | status | stop-all | permissions | uninstall [--json]',
  'agh doctor computer-use [--json]',
]
export const macUsage = releaseMacBuild
  ? [
      'agh computer-use install | status | stop-all [--json]',
      'agh computer-use permissions | uninstall',
      'agh doctor computer-use [--json]',
    ]
  : [
      'agh computer-use [native] install | status | stop-all | demo [--json]',
      'agh computer-use [native] app list | app find|open|new|activate|hide|restore|quit <名称或 Bundle ID> [--json]',
      'agh computer-use [native] permissions | start | uninstall',
      'agh computer-use actions <可见的 Desktop 会话 UUID>',
      'agh doctor computer-use [--json]',
    ]
