import { expect, it, vi } from 'vitest';
import { bridgeToolInstructions } from '../../../src/bridge-tools/prompt';
import { TOOL_OPERATIONS, TOOL_REQUEST_SCHEMA } from '../../../src/bridge-tools/protocol';
import type { ToolRunContext } from '../../../src/bridge-tools/server';
import { PluginCatalog } from '../../../src/plugins/catalog';

const ENTRY_INSTRUCTION =
  'Bridge plugins：共用入口为 lark-channel-bridge tool；客户端 JS 绝对路径在环境 LARK_BRIDGE_TOOL_CLIENT，用 node <该路径> tool 调用，按当前 shell 安全引用路径。' +
  '从 stdin 发送版本化 JSON（version:1, operation, params），stdout 是本轮实际工具结果。' +
  '按需 plugins.list、plugins.inspect（params.plugin）、plugins.read（params.skill）；唯一的插件/skill 名或别名可直达，歧义时选择候选 ID 并原样回传其 reference 为 params.reference，同 ID 包仅靠 canonical 名无法消歧。' +
  '资源读取使用 plugins.read 的 params.resource（包内路径）和 params.reference（读取结果的版本引用）；脚本按返回路径用 runtime 现有工具执行，遵守当前访问模式。旧引用失效需重新发现。' +
  '根据结果在本轮补字段或修正；最终回复由你负责。连接由环境提供，不得展示或保存运行凭据。创建任务须以实际工具回执为准，人工确认后生效；其他变更按 schema 可用性处理。';

it('adds mcp.list and mcp.call to the version 1 protocol schema', () => {
  expect(TOOL_OPERATIONS).toEqual(expect.arrayContaining(['mcp.list', 'mcp.call']));
  const schema = TOOL_REQUEST_SCHEMA as any;
  expect(schema.properties.operation.enum).toEqual(expect.arrayContaining(['mcp.list', 'mcp.call']));
  expect(schema.$defs.mcpCallParams).toMatchObject({
    type: 'object',
    additionalProperties: false,
    required: ['tool'],
    properties: {
      tool: { type: 'string', minLength: 1 },
      arguments: { type: 'object' },
    },
  });
  expect(schema.allOf).toEqual(expect.arrayContaining([
    expect.objectContaining({
      if: { properties: { operation: { const: 'mcp.call' } } },
      then: expect.objectContaining({
        required: ['params'],
        properties: { params: { $ref: '#/$defs/mcpCallParams' } },
      }),
    }),
  ]));
});

it('keeps instructions byte-identical without MCP and appends a concise non-enumerating contract when active', async () => {
  const base: ToolRunContext = {
    catalog: await PluginCatalog.load([]),
    profile: 'synthetic',
    chatId: 'oc_synthetic',
    actorId: 'ou_synthetic',
    runType: 'im',
    availability: () => undefined,
    store: {} as never,
    timezone: 'UTC',
    agentTasks: false,
    cwd: '/synthetic',
    now: () => 123,
  };
  const without = await bridgeToolInstructions(base);
  expect(without).toEqual([
    ENTRY_INSTRUCTION,
    '<bridge_plugins>{"plugins":[],"diagnostics":[]}</bridge_plugins>',
    '<bridge_run>{"profile":"synthetic","chatId":"oc_synthetic","actorId":"ou_synthetic","runType":"im","now":123,"timezone":"UTC","agentTasks":false,"cwd":"/synthetic","automationUnavailable":null}</bridge_run>',
  ]);

  const listExposedTools = vi.fn(() => [{
    name: 'sentinel_tool_name',
    server: 'fixture-mcp:echo',
    description: 'Echo',
    inputSchema: { type: 'object' },
  }]);
  const callTool = vi.fn(async () => ({ content: [], isError: false }));
  const withMcp = await bridgeToolInstructions({ ...base, mcp: { listExposedTools, callTool } });
  expect(withMcp.slice(0, 3)).toEqual(without);
  expect(withMcp).toHaveLength(4);
  const contract = withMcp[3]!;
  expect(contract).toContain('mcp.list');
  expect(contract).toContain('mcp.call');
  expect(withMcp.join('\n')).not.toContain('sentinel_tool_name');
  expect(listExposedTools).not.toHaveBeenCalled();
});
