import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { PluginCatalog } from '../../../src/plugins/catalog';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), 'plugin-mcp-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function skillFixture(name = 'synthetic', extra: Record<string, unknown> = {}) {
  const root = await tempRoot();
  await mkdir(join(root, '.codex-plugin'));
  await mkdir(join(root, 'skills', 'sample'), { recursive: true });
  await writeFile(join(root, 'skills', 'sample', 'SKILL.md'), 'Synthetic skill');
  const manifest = { name, version: '1.0.0', description: 'MCP fixture', skills: './skills', ...extra };
  await writeFile(join(root, '.codex-plugin', 'plugin.json'), JSON.stringify(manifest));
  return { root, manifestPath: join(root, '.codex-plugin', 'plugin.json'), manifest };
}
async function mcpOnlyFixture(name: string, mcpServers: unknown, extra: Record<string, unknown> = {}) {
  const root = await tempRoot();
  await mkdir(join(root, '.codex-plugin'));
  await writeFile(join(root, '.codex-plugin', 'plugin.json'), JSON.stringify({
    name, version: '1.0.0', description: 'MCP only fixture', mcpServers, ...extra,
  }));
  return { root, manifestPath: join(root, '.codex-plugin', 'plugin.json') };
}

const driveUrl = 'https://drive.example.workers.dev/mcp';

it('declares valid bearer/header/no-auth servers, exposes full declarations to the hub and summaries to inspect', async () => {
  const p = await skillFixture('my-plugin', {
    mcpServers: {
      drive: { transport: 'streamable-http', url: driveUrl, auth: { type: 'bearer' } },
      wiki: { transport: 'streamable-http', url: 'http://127.0.0.1:8787/mcp', auth: { type: 'header', headerName: 'X-Api-Key', prefix: 'Token ' } },
      open: { transport: 'streamable-http', url: 'http://localhost:9000/mcp' },
    },
  });
  const catalog = await PluginCatalog.load([p.root]);
  expect(catalog.diagnostics).toEqual([]);
  expect(catalog.mcpDeclarations()).toEqual([
    { id: 'my-plugin:drive', plugin: 'my-plugin', name: 'drive', transport: 'streamable-http', url: driveUrl, auth: { type: 'bearer' } },
    { id: 'my-plugin:open', plugin: 'my-plugin', name: 'open', transport: 'streamable-http', url: 'http://localhost:9000/mcp' },
    { id: 'my-plugin:wiki', plugin: 'my-plugin', name: 'wiki', transport: 'streamable-http', url: 'http://127.0.0.1:8787/mcp', auth: { type: 'header', headerName: 'X-Api-Key', prefix: 'Token ' } },
  ]);
  const inspect = await catalog.resolveInspect('my-plugin');
  expect(inspect).toMatchObject({ code: 'plugin', data: {
    availability: 'available',
    mcpServers: [
      { name: 'drive', transport: 'streamable-http', auth: 'bearer', diagnostics: [] },
      { name: 'open', transport: 'streamable-http', auth: 'none', diagnostics: [] },
      { name: 'wiki', transport: 'streamable-http', auth: 'header', diagnostics: [] },
    ],
  } });
  const inspectText = JSON.stringify(inspect);
  expect(inspectText).not.toContain(driveUrl);
  expect(inspectText).not.toContain('X-Api-Key');
  expect(inspectText).not.toContain('Token ');
  const list = await catalog.list();
  expect(list).toEqual([{ id: 'my-plugin', version: '1.0.0', description: 'MCP fixture' }]);
  expect(JSON.stringify(list)).not.toContain('mcpServers');
  expect(JSON.stringify(list)).not.toContain('drive');
});

it('accepts loopback http and rejects unsafe or malformed urls per server without echoing values', async () => {
  const p = await skillFixture('urls', {
    mcpServers: {
      okhttps: { transport: 'streamable-http', url: 'https://example.com/mcp' },
      okloop: { transport: 'streamable-http', url: 'http://127.0.0.1:3000/mcp' },
      plain: { transport: 'streamable-http', url: 'http://example.com/mcp' },
      rel: { transport: 'streamable-http', url: '/mcp' },
      query: { transport: 'streamable-http', url: 'https://example.com/mcp?token=sentinel-query' },
      fragment: { transport: 'streamable-http', url: 'https://example.com/mcp#sentinel-fragment' },
      userinfo: { transport: 'streamable-http', url: 'https://user:sentinel-pass@example.com/mcp' },
      long: { transport: 'streamable-http', url: 'https://example.com/' + 'a'.repeat(3000) },
      notstring: { transport: 'streamable-http', url: 42 },
    },
  });
  const catalog = await PluginCatalog.load([p.root]);
  expect(catalog.mcpDeclarations().map(d => d.id)).toEqual(['urls:okhttps', 'urls:okloop']);
  const inspect = await catalog.resolveInspect('urls');
  expect(inspect).toMatchObject({ code: 'plugin', data: { availability: 'partial' } });
  const errors = catalog.diagnostics.filter(d => d.code === 'invalid-mcp-server');
  expect(errors.map(d => d.detail).sort()).toEqual([
    'fragment:url', 'long:url', 'notstring:url', 'plain:url', 'query:url', 'rel:url', 'userinfo:url',
  ]);
  const text = JSON.stringify(inspect) + JSON.stringify(catalog.diagnostics);
  expect(text).not.toContain('sentinel-query');
  expect(text).not.toContain('sentinel-fragment');
  expect(text).not.toContain('sentinel-pass');
  expect(text).not.toContain('http://example.com');
});

it('skips unsupported transports and reports server name plus transport while keeping skills', async () => {
  const p = await skillFixture('transports', {
    mcpServers: {
      local: { transport: 'stdio', url: driveUrl },
      sse: { transport: 'sse', url: driveUrl },
      good: { transport: 'streamable-http', url: driveUrl },
      missing: { url: driveUrl },
    },
  });
  const catalog = await PluginCatalog.load([p.root]);
  expect(catalog.mcpDeclarations().map(d => d.id)).toEqual(['transports:good']);
  expect(catalog.diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'unsupported-mcp-transport', plugin: 'transports', detail: 'local:stdio' }),
    expect.objectContaining({ code: 'unsupported-mcp-transport', plugin: 'transports', detail: 'sse:sse' }),
    expect.objectContaining({ code: 'invalid-mcp-server', plugin: 'transports', detail: 'missing:transport' }),
  ]));
  const inspect = await catalog.resolveInspect('transports');
  expect(inspect).toMatchObject({ code: 'plugin', data: {
    availability: 'partial',
    skills: [{ name: 'sample', available: true }],
  } });
  expect(await catalog.resolveRead('transports:sample')).toMatchObject({ code: 'content', data: { content: 'Synthetic skill' } });
});

it('rejects unknown server fields and invalid auth declarations with field-level diagnostics', async () => {
  const p = await skillFixture('auths', {
    mcpServers: {
      extra: { transport: 'streamable-http', url: driveUrl, headers: { Authorization: 'sentinel' } },
      'bearer-extra': { transport: 'streamable-http', url: driveUrl, auth: { type: 'bearer', headerName: 'X-Token' } },
      'bearer-ok': { transport: 'streamable-http', url: driveUrl, auth: { type: 'bearer' } },
      'header-missing': { transport: 'streamable-http', url: driveUrl, auth: { type: 'header' } },
      'header-bad-token': { transport: 'streamable-http', url: driveUrl, auth: { type: 'header', headerName: 'Bad Header' } },
      'header-reserved': { transport: 'streamable-http', url: driveUrl, auth: { type: 'header', headerName: 'mcp-session-id' } },
      'header-reserved-proxy': { transport: 'streamable-http', url: driveUrl, auth: { type: 'header', headerName: 'Proxy-Authorization' } },
      'header-bad-prefix': { transport: 'streamable-http', url: driveUrl, auth: { type: 'header', headerName: 'Authorization', prefix: 'Bearer\n' } },
      'header-ok': { transport: 'streamable-http', url: driveUrl, auth: { type: 'header', headerName: 'Authorization', prefix: 'Bearer ' } },
      'auth-bad-type': { transport: 'streamable-http', url: driveUrl, auth: { type: 'basic' } },
      'auth-not-object': { transport: 'streamable-http', url: driveUrl, auth: 'sentinel-auth' },
      'not-object': 'sentinel-entry',
    },
  });
  const catalog = await PluginCatalog.load([p.root]);
  expect(catalog.mcpDeclarations().map(d => d.id)).toEqual(['auths:bearer-ok', 'auths:header-ok']);
  const byDetail = new Map(catalog.diagnostics.filter(d => d.code === 'invalid-mcp-server').map(d => [d.detail, d]));
  for (const detail of [
    'extra:headers', 'bearer-extra:auth', 'header-missing:auth.headerName', 'header-bad-token:auth.headerName',
    'header-reserved:auth.headerName', 'header-reserved-proxy:auth.headerName', 'header-bad-prefix:auth.prefix',
    'auth-bad-type:auth', 'auth-not-object:auth', 'not-object',
  ]) expect(byDetail.has(detail), detail).toBe(true);
  const text = JSON.stringify(await catalog.resolveInspect('auths')) + JSON.stringify(catalog.diagnostics);
  expect(text).not.toContain('sentinel');
  expect(text).not.toContain(driveUrl);
  expect(catalog.diagnostics).toContainEqual(expect.objectContaining({ code: 'invalid-mcp-server', plugin: 'auths' }));
  expect((await catalog.resolveInspect('auths') as any)?.data.availability).toBe('partial');
});

it('loads a skill-less plugin that only declares MCP servers and changes the content reference when mcpServers changes', async () => {
  const p = await mcpOnlyFixture('pure-mcp', {
    drive: { transport: 'streamable-http', url: driveUrl, auth: { type: 'bearer' } },
  });
  const catalog = await PluginCatalog.load([p.root]);
  expect(catalog.diagnostics).toEqual([]);
  expect(await catalog.list()).toEqual([{ id: 'pure-mcp', version: '1.0.0', description: 'MCP only fixture' }]);
  const inspect = await catalog.resolveInspect('pure-mcp');
  expect(inspect).toMatchObject({ code: 'plugin', data: {
    id: 'pure-mcp',
    availability: 'available',
    skills: [],
    mcpServers: [{ name: 'drive', transport: 'streamable-http', auth: 'bearer', diagnostics: [] }],
  } });
  expect(await catalog.resolveRead('pure-mcp')).toMatchObject({ code: 'plugin', data: { id: 'pure-mcp', mcpServers: [{ name: 'drive' }] } });
  const oldReference = (inspect.data as any).reference;
  const next = JSON.parse(await readFile(p.manifestPath, 'utf8'));
  next.mcpServers.drive.url = 'https://other.example.workers.dev/mcp';
  await writeFile(p.manifestPath, JSON.stringify(next));
  const changed = await PluginCatalog.load([p.root]);
  expect((await changed.resolveInspect('pure-mcp') as any).data.reference).not.toBe(oldReference);
});

it('still rejects manifests with neither skills nor mcpServers and rejects wrong mcpServers container shapes', async () => {
  for (const mcpServers of [null, [], 'https://example.com/mcp', 42]) {
    const root = await tempRoot();
    await mkdir(join(root, '.codex-plugin'));
    await writeFile(join(root, '.codex-plugin', 'plugin.json'), JSON.stringify({
      name: 'bad-container', version: '1.0.0', description: 'Bad container', mcpServers,
    }));
    const catalog = await PluginCatalog.load([root]);
    expect(await catalog.list()).toEqual([]);
    expect(catalog.diagnostics).toEqual([{ code: 'invalid-metadata', root }]);
  }
  const emptyNoSkills = await mcpOnlyFixture('empty-no-skills', {});
  const c1 = await PluginCatalog.load([emptyNoSkills.root]);
  expect(await c1.list()).toEqual([]);
  expect(c1.diagnostics).toEqual([{ code: 'invalid-metadata', root: emptyNoSkills.root }]);
  const emptyWithSkills = await skillFixture('empty-with-skills', { mcpServers: {} });
  const c2 = await PluginCatalog.load([emptyWithSkills.root]);
  expect(c2.diagnostics).toEqual([]);
  expect(c2.mcpDeclarations()).toEqual([]);
  expect(await c2.resolveInspect('empty-with-skills')).toMatchObject({ code: 'plugin', data: { availability: 'available' } });
});

it('keeps hooks/apps/agents unsupported while no longer diagnosing mcpServers as unsupported-content', async () => {
  const p = await skillFixture('mixed', {
    mcpServers: { drive: { transport: 'streamable-http', url: driveUrl } },
    hooks: './hooks/hooks.json',
    apps: './apps',
    agents: './agents',
  });
  const catalog = await PluginCatalog.load([p.root]);
  const unsupported = catalog.diagnostics.filter(d => d.code === 'unsupported-content').map(d => d.detail).sort();
  expect(unsupported).toEqual(['agents', 'apps', 'hooks']);
  expect(catalog.mcpDeclarations()).toHaveLength(1);
});

it('does not expose active MCP declarations from a conflicted plugin', async () => {
  const first = await mcpOnlyFixture('dupe', { drive: { transport: 'streamable-http', url: driveUrl } });
  const second = await mcpOnlyFixture('dupe', { drive: { transport: 'streamable-http', url: 'http://127.0.0.1:9000/mcp' } });
  const catalog = await PluginCatalog.load([first.root, second.root]);
  expect(catalog.diagnostics).toContainEqual(expect.objectContaining({ code: 'plugin-conflict', plugin: 'dupe' }));
  expect(catalog.mcpDeclarations()).toEqual([]);
});
