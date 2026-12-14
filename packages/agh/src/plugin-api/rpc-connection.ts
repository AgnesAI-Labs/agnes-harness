/**
 * capability: sdk_export:rpcConnection
 *
 * 能力名：connection.rpc
 * 它做什么：在可信连接上注册会话级 RPC 处理程序。每个连接作用域的 RPC 以路径（如 /dsh-ppt）
 *   为命名空间，handler(endpoint, payload) 返回 { ok: true, value } 或 { ok: false, error }，
 *   供同一插件的浏览器端调用工具会话。
 * 源码里的调用形态：
 *   webCtx.connection.rpc.handle('/dsh-ppt', rpcHandler, { authority: 'trusted-host' })
 * 为什么现有插件面替代不了：AGH 没有可信连接 RPC 处理程序注册，浏览器插件无法调用工具侧服务。
 */

export interface RpcError {
  code: string
  message: string
}

export type RpcEnvelope =
  | { ok: true; value: unknown }
  | { ok: false; error: RpcError }

export type RpcHandler = (endpoint: string, payload: unknown) => Promise<RpcEnvelope> | RpcEnvelope

export interface RpcHandleOptions {
  authority?: 'trusted-host'
}

export interface RpcConnectionHost {
  register(input: { path: string; authority: 'trusted-host'; handler: RpcHandler }): () => void
}

export interface ConnectionRpc {
  handle(path: string, handler: RpcHandler, options?: RpcHandleOptions): () => void
}

const BACKSLASH = String.fromCharCode(92)

function validPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') &&
    !value.includes(BACKSLASH) && !value.includes('?') && !value.includes('#') && !value.includes('..')
}

function normalizeError(error: unknown): RpcError {
  if (error && typeof error === 'object' && 'code' in error && 'message' in error) {
    const value = error as { code?: unknown; message?: unknown }
    return {
      code: typeof value.code === 'string' && value.code !== '' ? value.code : 'internal',
      message: typeof value.message === 'string' && value.message !== '' ? value.message : 'RPC handler failed'
    }
  }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) }
}

export function createConnectionRpc(host: RpcConnectionHost): ConnectionRpc {
  return {
    handle(path, handler, options = {}) {
      if (!validPath(path)) throw new Error('connection.rpc.handle path must be a safe absolute URL prefix')
      if (typeof handler !== 'function') throw new Error('connection.rpc.handle handler must be a function')
      const authority = options.authority ?? 'trusted-host'
      if (authority !== 'trusted-host') throw new Error('connection.rpc.handle only supports trusted-host authority')
      const wrapped: RpcHandler = async (endpoint, payload) => {
        try {
          const result = await handler(endpoint, payload)
          if (!result || typeof result !== 'object' || !('ok' in result)) {
            return { ok: false, error: { code: 'invalid-response', message: 'RPC handler returned an invalid envelope' } }
          }
          return result
        } catch (error) {
          return { ok: false, error: normalizeError(error) }
        }
      }
      return host.register({ path, authority, handler: wrapped })
    }
  }
}
