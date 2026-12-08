/**
 * capability: tool:conversation.session
 *
 * 【能力名】tool:conversation.session
 *
 * 【它做什么】把会话作用域的存储挂到宿主上下文 ctx.conversation 上，并导出取会话、
 *   结束回合、释放会话的入口（createConversationSession / conversationIdOf / sessionOf / apply）。
 *
 * 【源码里的调用形态】
 *   // 1) 宿主侧安装，与其它模块并列 apply
 *   import { apply as applyConversationSession } from '@agh/conversation-session';
 *   applyConversationSession(ctx);
 *
 *   // 2) 工具侧使用
 *   ctx.tools.register({
 *     name: 'stm32_debug_session',
 *     async execute(toolCtx, args) {
 *       const session = sessionOf(service, toolCtx);
 *       session.set('stm32.debug.lease', { pid, since: Date.now() });
 *       session.onTurnEnd(() => stopDebugSession());
 *     },
 *   });
 *
 *   // 3) 宿主在回合/会话边界回调
 *   service.endTurn(toolCtx.conversationId);
 *   service.release(toolCtx.conversationId);
 *
 * 【为什么现有插件面替代不了】ctx.tools.register 只解决「工具怎么注册」，不解决「工具状态归谁」：
 *   注册出来的 execute 是进程级单例，调用上下文里没有会话身份，也没有回合结束 / 会话结束的通知，
 *   插件只能把串口句柄、探针租约存在模块变量里，跨会话互相污染且永远不归还。
 *   会话身份与释放时机必须由宿主提供，这不是换一种工具注册写法能补上的。
 */

import { ConversationSessionStore } from './store.js';
import type { ConversationSession, ConversationSessionOptions } from './types.js';

export type {
  ConversationSession,
  ConversationSessionListener,
  ConversationSessionOptions,
} from './types.js';

export { ConversationSessionStore } from './store.js';

/** 能力名常量：宿主与插件文档都引用它，避免各处手写字符串。 */
export const CONVERSATION_SESSION_CAPABILITY = 'tool:conversation.session' as const;

/** 工具执行上下文里与会话相关的字段；由宿主注入。 */
export interface ConversationToolContext {
  conversationId?: string;
  conversation?: { id?: string; conversationId?: string };
  session?: { conversationId?: string };
}

/** 能力对象：宿主把它挂到 ctx.conversation 上，插件据此取会话。 */
export interface ConversationSessionService {
  readonly store: ConversationSessionStore;
  session(conversationId: string): ConversationSession;
  endTurn(conversationId: string): void;
  release(conversationId: string): boolean;
  dispose(): void;
}

export interface ConversationSessionHostContext {
  conversation?: {
    session?: (conversationId: string) => ConversationSession;
    endTurn?: (conversationId: string) => void;
    release?: (conversationId: string) => boolean;
    store?: ConversationSessionStore;
  };
  effect?: (execute: () => (() => void) | void) => unknown;
}

/** 造一份独立的能力对象（测试或宿主自建容器时用）。 */
export function createConversationSession(
  options: ConversationSessionOptions = {},
): ConversationSessionService {
  const store = new ConversationSessionStore(options);
  return {
    store,
    session: (conversationId: string) => store.resolve(conversationId),
    endTurn: (conversationId: string) => store.endTurn(conversationId),
    release: (conversationId: string) => store.release(conversationId),
    dispose: () => store.dispose(),
  };
}

/** 从工具执行上下文里取出宿主注入的 conversationId。 */
export function conversationIdOf(toolContext: ConversationToolContext | undefined): string {
  const candidate = toolContext?.conversationId
    ?? toolContext?.conversation?.conversationId
    ?? toolContext?.conversation?.id
    ?? toolContext?.session?.conversationId;
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    throw new Error(
      'tool:conversation.session 取不到 conversationId：工具上下文必须由宿主注入会话身份，插件不得自行编造',
    );
  }
  return candidate.trim();
}

/** 工具侧一行取会话的快捷方式。 */
export function sessionOf(
  service: ConversationSessionService,
  toolContext: ConversationToolContext | undefined,
): ConversationSession {
  return service.session(conversationIdOf(toolContext));
}

/** 宿主侧安装入口：把会话能力挂到 ctx.conversation，并在插件卸载时释放全部会话。 */
export function apply(
  ctx: ConversationSessionHostContext,
  options: ConversationSessionOptions = {},
): ConversationSessionService {
  const existing = ctx.conversation;
  if (existing && typeof existing.session === 'function' && existing.store) {
    const store = existing.store;
    return {
      store,
      session: existing.session,
      endTurn: existing.endTurn ?? ((conversationId: string) => store.endTurn(conversationId)),
      release: existing.release ?? ((conversationId: string) => store.release(conversationId)),
      dispose: () => store.dispose(),
    };
  }

  const service = createConversationSession(options);
  ctx.conversation = {
    ...existing,
    store: service.store,
    session: service.session,
    endTurn: service.endTurn,
    release: service.release,
  };
  ctx.effect?.(() => () => service.dispose());
  return service;
}

/** 与其它模块并列注册时用的插件描述。 */
export const conversationSessionPlugin = {
  name: 'conversation-session',
  capability: CONVERSATION_SESSION_CAPABILITY,
  apply,
};
