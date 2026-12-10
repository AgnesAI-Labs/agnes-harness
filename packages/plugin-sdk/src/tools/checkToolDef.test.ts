/**
 * capability: tool:checkToolDef
 *
 * 解决什么问题：工具定义在注册之前没有任何校验入口，坏的 name / inputSchema /
 * handler 要等模型真的调用该工具时才在运行时炸掉，且坏定义已经留在注册表里。
 * 增加什么能力：锁住 checkToolDef 的 name、inputSchema、handler 校验与归一化行为，
 * 以及 registerToolChecked 在失败时不触碰注册表的约定。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { checkToolDef, registerToolChecked, ToolDefinitionError } from './checkToolDef.js';

const handler = () => ({ delivered: true });

test('accepts a minimal definition and fills schema defaults', () => {
  const result = checkToolDef({
    name: 'svix_send_message',
    description: 'Send a webhook message to a Svix application.',
    handler,
  });

  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.definition.name, 'svix_send_message');
  assert.deepEqual(result.definition.inputSchema, { type: 'object', properties: {}, required: [] });
  assert.equal(result.definition.handler, handler);
  assert.deepEqual(result.errors, []);
});

test('trims the name and keeps an explicit input schema', () => {
  const result = checkToolDef({
    name: '  svix_list_messages  ',
    description: 'List buffered Svix messages.',
    inputSchema: {
      type: 'object',
      properties: { appId: { type: 'string' } },
      required: ['appId'],
    },
    handler,
  });

  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.definition.name, 'svix_list_messages');
  assert.deepEqual(result.definition.inputSchema, {
    type: 'object',
    properties: { appId: { type: 'string' } },
    required: ['appId'],
  });
});

test('accepts the parameters alias and normalises it to inputSchema', () => {
  const result = checkToolDef({
    name: 'svix_poll',
    description: 'Poll a Svix sink for new messages.',
    parameters: { type: 'object', properties: { limit: { type: 'number' } } },
    handler,
  });

  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.definition.parameters, undefined);
  assert.deepEqual(result.definition.inputSchema, {
    type: 'object',
    properties: { limit: { type: 'number' } },
    required: [],
  });
});

test('rejects definitions that are not plain objects', () => {
  for (const value of [null, undefined, 'svix', 42, []]) {
    const result = checkToolDef(value);
    assert.equal(result.ok, false);
    assert.match(result.errors[0]!, /plain object/);
  }
});

test('rejects unusable names', () => {
  const cases: Array<[unknown, RegExp]> = [
    [undefined, /name must be a string/],
    ['', /name must not be empty/],
    ['   ', /name must not be empty/],
    ['1 bad name', /only contain/],
    ['x'.repeat(65), /at most 64 characters/],
  ];

  for (const [name, pattern] of cases) {
    const result = checkToolDef({ name, description: 'A tool.', handler });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => pattern.test(error)), result.errors.join('; '));
  }
});

test('rejects required keys that are not declared as properties', () => {
  const result = checkToolDef({
    name: 'svix_send_message',
    description: 'Send a webhook message.',
    inputSchema: {
      type: 'object',
      properties: { appId: { type: 'string' } },
      required: ['appId', 'eventType'],
    },
    handler,
  });

  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /"eventType" is not declared/.test(error)));
});

test('rejects a non-object input schema and non-object properties', () => {
  const notAnObject = checkToolDef({
    name: 'svix_a',
    description: 'A tool.',
    inputSchema: 'nope',
    handler,
  });
  assert.equal(notAnObject.ok, false);
  assert.ok(notAnObject.errors.some((error) => /inputSchema must be a plain object/.test(error)));

  const badProperties = checkToolDef({
    name: 'svix_b',
    description: 'A tool.',
    inputSchema: { type: 'object', properties: { appId: 'string' } },
    handler,
  });
  assert.equal(badProperties.ok, false);
  assert.ok(
    badProperties.errors.some((error) => /properties\.appId must be a schema object/.test(error)),
  );
});

test('rejects a schema whose type is not object', () => {
  const result = checkToolDef({
    name: 'svix_c',
    description: 'A tool.',
    inputSchema: { type: 'string' },
    handler,
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /inputSchema\.type must be "object"/.test(error)));
});

test('rejects a missing handler', () => {
  const result = checkToolDef({ name: 'svix_d', description: 'A tool.' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /handler must be a callable function/.test(error)));
});

test('accepts execute as the handler alias', () => {
  const execute = () => 'ok';
  const result = checkToolDef({ name: 'svix_e', description: 'A tool.', execute });
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.definition.handler, execute);
  assert.equal(result.definition.execute, undefined);
});

test('reports a name clash against the names already in the registry', () => {
  const result = checkToolDef(
    { name: 'svix_send_message', description: 'A tool.', handler },
    { existingNames: ['svix_send_message'] },
  );
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /already registered/.test(error)));
});

test('warns when the description is missing or empty', () => {
  const missing = checkToolDef({ name: 'svix_f', handler });
  assert.equal(missing.ok, true);
  assert.ok(missing.warnings.some((warning) => /description is missing/.test(warning)));

  const empty = checkToolDef({ name: 'svix_g', description: '   ', handler });
  assert.equal(empty.ok, true);
  assert.ok(empty.warnings.some((warning) => /description is empty/.test(warning)));
});

test('registerToolChecked registers the normalised definition once', () => {
  const registered: ToolDefRecord[] = [];
  const ctx = {
    tools: {
      register: (definition: ToolDefRecord) => {
        registered.push(definition);
        return { name: definition.name };
      },
    },
  };

  const handle = registerToolChecked(
    ctx,
    { name: ' svix_send_message ', description: 'Send a webhook message.', handler },
    { onWarning: () => {} },
  );

  assert.deepEqual(handle, { name: 'svix_send_message' });
  assert.equal(registered.length, 1);
  assert.equal(registered[0]!.name, 'svix_send_message');
});

test('registerToolChecked throws before touching the registry when the definition is broken', () => {
  let calls = 0;
  const ctx = {
    tools: {
      register: () => {
        calls += 1;
        return undefined;
      },
    },
  };

  assert.throws(
    () => registerToolChecked(ctx, { name: 'svix_bad', description: 'A tool.' }),
    (error: unknown) => {
      if (!(error instanceof ToolDefinitionError)) return false;
      assert.ok(error.errors.some((message) => /handler must be a callable function/.test(message)));
      return true;
    },
  );
  assert.equal(calls, 0);
});

type ToolDefRecord = Record<string, unknown>;
