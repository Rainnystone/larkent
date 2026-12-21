import { expect, it } from 'vitest';
import { createSdkClientFactory } from '../../../src/mcp/sdk-client';
import { startTestMcpServer } from '../../helpers/mcp-test-server';
import { setTimeout as delay } from 'node:timers/promises';

async function waitFor(condition: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (condition()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
    await delay(10);
  }
}

it('cancels only the matching call when concurrent calls share a tool name and arguments', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const server = await startTestMcpServer({
    tools: [{
      name: 'slow',
      handler: async args => {
        await gate;
        return { content: [{ type: 'text', text: 'slow:' + String(args.value) }] };
      },
    }],
  });
  const client = createSdkClientFactory()({ serverId: 'alpha:drive', url: server.url, headers: {} });
  try {
    await client.connect();
    await client.listTools();
    const controller = new AbortController();
    const first = client.callTool('slow', { value: 'same' })
      .then(result => ({ ok: true as const, result }), error => ({ ok: false as const, error }));
    const second = client.callTool('slow', { value: 'same' }, { signal: controller.signal })
      .then(result => ({ ok: true as const, result }), error => ({ ok: false as const, error }));
    await waitFor(() => server.toolCalls.length === 2, 5000, 'both calls dispatched');
    const requests = server.requests.filter(request => request.rpcMethod === 'tools/call');
    expect(requests).toHaveLength(2);

    controller.abort();
    const secondOutcome = await Promise.race([second, delay(2000).then(() => 'pending' as const)]);
    expect(secondOutcome).not.toBe('pending');
    expect(secondOutcome).toMatchObject({ ok: false });

    const firstEarly = await Promise.race([first, delay(100).then(() => 'pending' as const)]);
    expect(firstEarly).toBe('pending');
    await waitFor(() => requests.filter(request => request.aborted).length === 1, 3000, 'one upstream request aborted');
    expect(requests[0]?.aborted).toBe(false);
    expect(requests[1]?.aborted).toBe(true);

    release();
    const firstOutcome = await first;
    expect(firstOutcome).toMatchObject({
      ok: true,
      result: { content: [{ type: 'text', text: 'slow:same' }] },
    });
  } finally {
    release();
    await client.close();
    await server.close();
  }
});
