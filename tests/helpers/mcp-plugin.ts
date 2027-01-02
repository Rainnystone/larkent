import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Synthetic MCP-only plugin package; never contains secrets or local commands. */
export async function writeMcpPlugin(
  root: string,
  servers: Record<string, unknown>,
  options: { name?: string; description?: string } = {},
): Promise<string> {
  await mkdir(join(root, '.codex-plugin'), { recursive: true });
  await writeFile(join(root, '.codex-plugin/plugin.json'), JSON.stringify({
    name: options.name ?? 'fixture-mcp',
    version: '1.0.0',
    description: options.description ?? 'Synthetic MCP fixture',
    mcpServers: servers,
  }));
  return root;
}
