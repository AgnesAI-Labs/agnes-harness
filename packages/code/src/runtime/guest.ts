/** Executed only in the provider-owned child. No host closure or credentials cross this boundary. */
export const NODE_GUEST = String.raw`
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', async () => {
  const request = JSON.parse(input);
  const pipe = new (require('node:net').Socket)({fd: 3, readable: true, writable: true});
  let serial = 0, buffer = '';
  const pending = new Map();
  pipe.setEncoding('utf8');
  pipe.on('data', chunk => {
    buffer += chunk;
    if (buffer.length > 1048576) process.exit(1);
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const reply = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      const held = pending.get(reply.id); if (!held) continue;
      pending.delete(reply.id);
      reply.error ? held.reject(Object.assign(new Error(reply.error.message), {code: reply.error.code})) : held.resolve(reply.result);
    }
  });
  function json(value) {
    return JSON.stringify(value, (_key, item) => {
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol' ||
          typeof item === 'number' && !Number.isFinite(item)) throw new Error('Bridge values must be lossless JSON');
      return item;
    });
  }
  function call(name, args) {
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const encoded = json({jsonrpc: '2.0', id, method: 'bridge.tools.invoke', params: {name, args}}) + '\n';
      if (Buffer.byteLength(encoded) > 1048576) return reject(new Error('bridge frame too large'));
      pending.set(id, {resolve, reject}); pipe.write(encoded);
    });
  }
  const tools = Object.create(null);
  for (const name of request.names) tools[name] = (args = {}) => call(name, args);
  try {
    const source = require('node:module').stripTypeScriptTypes('async function cell(tools) {\n' + request.program + '\n}', {mode: 'strip'});
    const fn = new Function(source + ';return cell')();
    const value = await fn(tools);
    if (value !== undefined) console.log(json(value));
    if (pending.size) throw new Error('All tool calls must be awaited');
  } catch (error) {
    console.error(error.stack ?? String(error)); process.exitCode = 1;
  } finally { pipe.destroy(); }
});
`

/** Experimental stateless CPython, with top-level await and return inside an async cell. */
export const PYTHON_GUEST = String.raw`
import ast, asyncio, json, socket, sys, traceback
from types import SimpleNamespace
FRAME_BYTES = 1048576
request = json.loads(sys.stdin.read())
def invalid_reply(*_):
    raise ValueError('invalid bridge reply')
async def main():
    program = ast.parse(request['program'], '<cell>')
    if not program.body: return
    wrapper = ast.parse('async def cell(): pass')
    wrapper.body[0].body = program.body
    code = compile(wrapper, '<cell>', 'exec')
    # readuntil excludes the separator from its limit; the bridge counts it.
    reader, writer = await asyncio.open_connection(sock=socket.socket(fileno=3), limit=FRAME_BYTES - 1)
    pending, serial, failure = {}, 0, None
    def fail(message):
        nonlocal failure
        if failure is not None: return
        failure = message
        for future in pending.values():
            if not future.done(): future.set_exception(RuntimeError(message))
        pending.clear()
        writer.transport.abort()
    async def receive():
        try:
            while True:
                line = await reader.readuntil(b'\n')
                reply = json.loads(line.decode('utf-8'), parse_constant=invalid_reply)
                if (not isinstance(reply, dict) or reply.get('jsonrpc') != '2.0' or len(reply) != 3
                        or type(reply.get('id')) is not int or reply['id'] not in pending):
                    invalid_reply()
                if 'result' not in reply:
                    error = reply.get('error')
                    if (not isinstance(error, dict) or type(error.get('code')) is not int
                            or not isinstance(error.get('message'), str)):
                        invalid_reply()
                future = pending.pop(reply['id'])
                if future.done(): continue
                if 'result' in reply: future.set_result(reply['result'])
                else: future.set_exception(RuntimeError(error['message']))
        except asyncio.IncompleteReadError:
            fail('bridge closed before reply')
        except asyncio.LimitOverrunError:
            fail('bridge frame too large')
        except Exception as error:
            fail(str(error))
    receiver = asyncio.create_task(receive())
    async def call(name, args):
        nonlocal serial
        if failure is not None: raise RuntimeError(failure)
        serial += 1
        frame = json.dumps({'jsonrpc': '2.0', 'id': serial, 'method': 'bridge.tools.invoke', 'params': {'name': name, 'args': args}}, allow_nan=False).encode() + b'\n'
        if len(frame) > FRAME_BYTES: raise RuntimeError('bridge frame too large')
        future = asyncio.get_running_loop().create_future()
        pending[serial] = future
        try:
            writer.write(frame)
            await writer.drain()
        except asyncio.CancelledError:
            future.cancel()
            raise
        except Exception as error:
            fail(str(error))
        return await future
    def binding(name):
        async def invoke(args=None, **kwargs): return await call(name, args if args is not None else kwargs)
        return invoke
    tools = SimpleNamespace(**{name: binding(name) for name in request['names']})
    scope = {'tools': tools, 'asyncio': asyncio}
    try:
        exec(code, scope)
        value = await scope['cell']()
        if value is not None: print(json.dumps(value, allow_nan=False))
        if pending: raise RuntimeError('All tool calls must be awaited')
    finally:
        receiver.cancel()
        writer.close()
        await asyncio.gather(receiver, return_exceptions=True)
        try: await writer.wait_closed()
        except OSError:
            if failure is None: raise
try: asyncio.run(main())
except BaseException:
    traceback.print_exc()
    sys.exit(1)
`
