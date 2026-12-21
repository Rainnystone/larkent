import { createHash } from 'node:crypto';

export const MAX_EXPOSED_TOOL_NAME_LENGTH = 64;

export interface ExposedNameRequest {
  serverId: string;
  plugin: string;
  serverName: string;
  upstreamName: string;
}

export type NamedExposedTool<T extends ExposedNameRequest> = T & { exposedName: string };

export function sanitizeToolNameSegment(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
}

function fitPrefix(value: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

/**
 * Deterministically maps upstream tools to exposed names matching
 * ^[a-z0-9_-]{1,64}$. Names are derived from <plugin>__<server>__<tool> and
 * collision-resolved with a stable sha256 suffix over the server/tool identity.
 * Previously assigned identity->name pairs are retained and remain reserved,
 * so refreshes never rebind a published name to another upstream tool.
 */
export function allocateExposedNames<T extends ExposedNameRequest>(
  requests: readonly T[],
  existing?: ReadonlyMap<string, string>,
): Array<NamedExposedTool<T>> {
  const prepared = requests.map(request => {
    const identity = request.serverId + '\0' + request.upstreamName;
    const base = sanitizeToolNameSegment(request.plugin)
      + '__' + sanitizeToolNameSegment(request.serverName)
      + '__' + sanitizeToolNameSegment(request.upstreamName);
    return { request, identity, base };
  }).sort((a, b) => (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));

  const used = new Set<string>(existing?.values() ?? []);
  const result: Array<NamedExposedTool<T>> = [];

  for (const item of prepared) {
    let exposedName = existing?.get(item.identity);
    if (exposedName === undefined) {
      let candidate: string | undefined = item.base;
      if (candidate.length === 0 || candidate.length > MAX_EXPOSED_TOOL_NAME_LENGTH || used.has(candidate)) {
        candidate = undefined;
      }
      let attempt = 0;
      while (candidate === undefined) {
        const hashInput = attempt === 0 ? item.identity : item.identity + '\0' + attempt;
        const hash = createHash('sha256').update(hashInput).digest('hex');
        for (let hashLength = 8; hashLength <= 60; hashLength += 4) {
          const suffix = '_' + hash.slice(0, hashLength);
          const prefix = fitPrefix(item.base.length > 0 ? item.base : 'tool', MAX_EXPOSED_TOOL_NAME_LENGTH - suffix.length);
          const name = prefix + suffix;
          if (!used.has(name)) {
            candidate = name;
            break;
          }
        }
        attempt += 1;
      }
      exposedName = candidate;
    }
    used.add(exposedName);
    result.push({ ...item.request, exposedName });
  }

  return result;
}
