/**
 * Protocol revision 2026-07-28 (the stateless one: no initialize, every request carries its
 * version in params._meta and the MCP-Protocol-Version header, server/discover) and the Skills
 * extension (SEP-2640, io.modelcontextprotocol/skills) that needs it. docs/skills.md in the
 * AimYear project holds the decision.
 *
 * Two SDKs on one endpoint, on purpose:
 *  - every 2025-era request (initialize, then calls without the per-request envelope: ChatGPT,
 *    Claude.ai connectors, the AimYear apps, older Claude Code) keeps going through the
 *    @modelcontextprotocol/sdk 1.x wiring in src/http.ts, byte for byte as before;
 *  - a request that carries the 2026-07-28 envelope is served by @modelcontextprotocol/server 2.x
 *    (`createMcpHandler`, legacy: 'reject'), which owns that revision: server/discover, the
 *    envelope and header checks, resultType, ttlMs / cacheScope, skills/list and skills/get.
 * `isLegacyRequest` is v2's own routing predicate, so the branch never disagrees with the
 * handler. Both legs sit behind the same Origin check and the same sign-in gate (src/access.ts).
 */
import { createMcpHandler, isLegacyRequest, McpServer as ModernMcpServer, type AuthInfo } from '@modelcontextprotocol/server';
import { SkillsExtension, memorySkillFiles, type SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { INSTRUCTIONS, SKILL } from './tools.js';
import { VERSION } from './version.js';

export const MODERN_VERSION = '2026-07-28';

/** The skill is the same for everyone and public in the repo: clients and shared caches may keep it 5 minutes. */
export const SKILL_CACHE = { ttlMs: 5 * 60_000, cacheScope: 'public' as const };

/**
 * The published skills: the /aim skill at skill://aim/SKILL.md. The bytes are SKILL, the same
 * string the aimyear://skill/aim resource and the `aim` prompt serve (skills/aim/SKILL.md, read
 * once at start), so there is no second copy to drift; the SDK computes the digest and size from
 * exactly these bytes and refuses to serve a file that no longer matches them. strict: a broken
 * frontmatter or a name that differs from the folder fails the start instead of hiding the skill.
 */
let catalog: Promise<SkillCatalog> | null = null;
export const skills = () => (catalog ??= SkillsExtension.load(memorySkillFiles({ 'aim/SKILL.md': SKILL }), { strict: true, cacheHint: SKILL_CACHE }));

/**
 * A 2026-07-28 server, as the 2025 one: same name, version and instructions. listChanged is
 * false because the lists never change while the server runs (a new list comes with a new
 * deploy), so no client needs to hold a subscriptions/listen stream open on Cloud Run.
 */
export const newModernServer = (instructions: string = INSTRUCTIONS) => new ModernMcpServer({ name: 'aimyear', version: VERSION }, {
  instructions,
  capabilities: { tools: { listChanged: false }, prompts: { listChanged: false }, resources: { listChanged: false } },
});

/** What the factory needs for one request, passed through the handler's authInfo (never read from headers). */
export type Build = () => ModernMcpServer;
const BUILD = 'aimyear/build';

/**
 * The modern leg. JSON responses only: the server sends no progress or log messages, and one
 * JSON body is what src/calllog.ts reads to log the call.
 */
export function modernHandler() {
  return createMcpHandler(async ctx => {
    const build = ctx.authInfo?.extra?.[BUILD] as Build | undefined;
    if (!build) throw new Error('modern request without a server builder');
    const server = build();
    (await skills()).attach(server);
    return server;
  }, { legacy: 'reject', responseMode: 'json', onerror: e => console.error('[mcp 2026-07-28]', e.message) });
}

/** authInfo for one request. token/clientId are labels for the SDK only; who the caller is was decided by the gate. */
export function requestAuth(build: Build, client: string): AuthInfo {
  return { token: '', clientId: client, scopes: [], extra: { [BUILD]: build } };
}

/** The web Request the v2 handler takes, rebuilt from Express (whose JSON parser already read the body). */
export function webRequest(url: string, headers: Record<string, string | string[] | undefined>, body: unknown): Request {
  const h = new Headers();
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || k === 'content-length' || k === 'host' || k === 'connection' || k === 'transfer-encoding') continue;
    h.set(k, Array.isArray(v) ? v.join(', ') : v);
  }
  return new Request(url, { method: 'POST', headers: h, body: JSON.stringify(body) });
}

/**
 * true when the body is 2026-07-28 traffic. Anything v2 would call legacy, and anything it cannot
 * classify, stays on the 2025 path, which is how the server answered it before.
 */
export async function isModern(request: Request, body: unknown): Promise<boolean> {
  if (body === undefined || body === null || typeof body !== 'object') return false;
  // No per-request envelope means a 2025 call, even when the header names 2026-07-28: Claude Code
  // 2.1.333 sent exactly that (2026-12-04), and v2 would refuse it for the missing _meta. The 1.x
  // leg serves it instead (src/http.ts drops the header the 1.x SDK does not know).
  if (!Array.isArray(body) && !hasEnvelope(body)) return false;
  try { return !(await isLegacyRequest(request, body)); } catch { return false; }
}

const hasEnvelope = (body: object): boolean => {
  const meta = (body as { params?: { _meta?: unknown } }).params?._meta;
  return !!meta && typeof meta === 'object' && 'io.modelcontextprotocol/protocolVersion' in meta;
};

