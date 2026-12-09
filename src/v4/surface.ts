/**
 * v4's MCP surface fingerprint, by the shared format mcp-surface/1
 * (github.com/SidneyBissoli/mcp-br-commons/blob/main/packages/mcp-surface/SPEC.md, §2–§3): the
 * initialize result without serverInfo.version, plus tools/list, resources/list,
 * resources/templates/list and prompts/list, each list sorted, keys sorted by UTF-16 code units,
 * hashed with SHA-256. surface-v4.lock.json holds it with V4_VERSION; test/surface-v4.test.ts
 * fails when the surface changes and the version does not. The same hash goes into the MCP
 * Registry entry's mcp-surface/1 block at cutover (docs/v4-cutover.md).
 */
import { createHash } from 'node:crypto';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { buildV4Server } from './http.js';

/** The protocol version the checkup (worklore "Check your MCP server") asks for. */
export const SURFACE_PROTOCOL = '2025-06-18';

/** §2: canonical JSON (keys by UTF-16 code units, no spaces, integers without a fraction). */
export function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  // Keys whose value is undefined are left out, as JSON on the wire leaves them out.
  if (v && typeof v === 'object') return `{${Object.keys(v).filter(k => (v as Record<string, unknown>)[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

export const sha256 = (o: unknown) => createHash('sha256').update(canon(o), 'utf8').digest('hex');

type Obj = Record<string, any>;
/** §3: the document that is hashed. A list the server does not offer stays null. */
export function surfaceDoc(init: Obj | null, tools: Obj[] | null, resources: Obj[] | null, templates: Obj[] | null, prompts: Obj[] | null) {
  const { version: _v, ...serverInfo } = (init?.serverInfo ?? {}) as Obj;
  const by = (key: string) => (l: Obj[] | null) => l === null ? null : [...l].sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0));
  return {
    initialize: { protocolVersion: init?.protocolVersion ?? null, capabilities: init?.capabilities ?? null, instructions: init?.instructions ?? null, serverInfo },
    tools: by('name')(tools), resources: by('uri')(resources), resourceTemplates: by('uriTemplate')(templates), prompts: by('name')(prompts),
  };
}

/** The anonymous surface of the v4 server, as a client sees it before signing in. */
export async function surfaceV4() {
  const { init, doc } = await surfaceDocV4();
  return { form: 'mcp-surface/1', version: String(init.serverInfo?.version ?? ''), sha256: sha256(doc), tools: doc.tools?.length ?? 0, prompts: doc.prompts?.length ?? 0, resources: doc.resources?.length ?? 0 };
}

/** What a client receives on connecting: the initialize result and the lists (scripts/gate-map.ts shows them too). */
export async function surfaceDocV4() {
  const server = buildV4Server(null);
  const [client, srv] = InMemoryTransport.createLinkedPair();
  await server.connect(srv);
  const waiting = new Map<number, (m: Obj) => void>();
  client.onmessage = (m: JSONRPCMessage) => { const r = m as Obj; if (typeof r.id === 'number') waiting.get(r.id)?.(r); };
  await client.start();
  let n = 0;
  const call = (method: string, params: Obj = {}) => new Promise<Obj>(res => {
    const id = ++n; waiting.set(id, res);
    void client.send({ jsonrpc: '2.0', id, method, params } as JSONRPCMessage);
  });
  const init = (await call('initialize', { protocolVersion: SURFACE_PROTOCOL, capabilities: {}, clientInfo: { name: 'surface', version: '1' } })).result as Obj;
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' } as JSONRPCMessage);
  const list = async (method: string, key: string) => { const r = await call(method); return r.error ? null : (r.result[key] as Obj[]); };
  const doc = surfaceDoc(init, await list('tools/list', 'tools'), await list('resources/list', 'resources'), await list('resources/templates/list', 'resourceTemplates'), await list('prompts/list', 'prompts'));
  await client.close(); await server.close();
  return { init, doc };
}
