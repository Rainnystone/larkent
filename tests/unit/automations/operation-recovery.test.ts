import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { automationSchema } from '../../../src/automations/tools';

// The bridge keeps a known rejection: the same operation id replays the failure
// and never sends the card again. A client can only learn that from what it
// reads, so the schema and the skill have to say it in those words.
const skill = () => readFile(join(process.cwd(), 'plugins/automation/skills/automations/SKILL.md'), 'utf8');

it('states in automation.schema what a client does after each result category', () => {
  const schema = automationSchema({
    profile: 'synthetic',
    chatId: 'oc_synthetic',
    actorId: 'ou_synthetic',
    runType: 'im',
    availability: () => undefined,
    timezone: 'Asia/Shanghai',
    agentTasks: false,
  });
  expect(schema.operationIds.recovery).toEqual({
    unknown: 'query-original-id',
    'execution-failed': 'new-operation',
  });
});

it('keeps the original operation for an unknown result and starts a new one after a definite failure', async () => {
  const text = await skill();
  expect(text).toContain('一个编号对应一次尝试');
  expect(text).toMatch(/unknown[^\n]{0,60}沿用原编号调用 `automation\.operation\.get`/);
  expect(text).toMatch(/execution-failed[^\n]{0,160}用新的 operationId 重新提交/);
});

it('does not bring back the blanket rule that every retry keeps the original id', async () => {
  const text = await skill();
  expect(text).not.toContain('重试必须保留原编号');
  expect(text).not.toContain('禁止盲目重发或换编号重建');
  expect(text).not.toContain('重试保留本次 operationId');
});

it('states the retry rule once', async () => {
  const text = await skill();
  const lines = text.split('\n');
  expect(lines.filter(line => line.includes('用新的 operationId 重新提交'))).toHaveLength(1);
  expect(lines.filter(line => line.includes('沿用原编号'))).toHaveLength(1);
});

it('points a retry after a rejected revision at the draft that is still pending', async () => {
  // Submitting a revision closes the draft it replaced before its card is sent,
  // so a retry cannot select that closed draft again.
  const text = await skill();
  expect(text).not.toContain('带上同一个选择器');
  expect(text).toMatch(/修订的确认卡被拒后[^\n]*以[^\n]*待确认草稿[^\n]*supersedesOperationId/);
});
