/**
 * The v4 service (staging until cutover): its own Express app and entry point
 * (src/v4/index.ts), next to the current service, sharing what works: the OAuth 2.1 flow and
 * its Firestore collections (src/oauth.ts), the Firebase ID token check, the Origin check,
 * the call log and the problems.dev outbox. The tool surface is new (src/v4/tools.ts) and
 * the data lives under the new root (src/v4/store.ts).
 *
 * Auth on /mcp, as in src/http.ts: a static token (AIMYEAR_TOKENS), a Firebase ID token, or
 * an OAuth access token; without one only the public JSON-RPC methods answer.
 */
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { getAuth } from 'firebase-admin/auth';
import { isPublicBody } from '../access.js';
import { instrument, logRefused, type CallContext } from '../calllog.js';
import { dropUnservedVersionHeader, looksLikeJwt, originAllowed, type VerifyIdToken } from '../http.js';
import { FirestoreOAuthProvider, SCOPE } from '../oauth.js';
import * as problems from '../problems.js';
import { pro } from '../pro.js';
import { initFirestore } from '../store.js';
import { VERSION } from '../version.js';
import { claudeReviewerFromEnv } from './gate/claude.js';
import { Gate } from './gate/gate.js';
import { jevFromEnv } from './gate/jev.js';
import { firestoreGateLog } from './gate/log.js';
import { rules } from './rules.js';
import { V4Service } from './service.js';
import { FirestoreV4Store, firestoreStyles, v4Root } from './store.js';
import { stylesEnabled } from './styles.js';
import { registerV4Tools, V4_INSTRUCTIONS, V4_TOOL_NAMES } from './tools.js';

export const V4_VERSION = `${VERSION}-v4.2`;

export function buildV4Server(svc: V4Service | null, who = ''): McpServer {
  const server = new McpServer({ name: 'aimyear', version: V4_VERSION }, { instructions: V4_INSTRUCTIONS });
  registerV4Tools(server, svc, who);
  return server;
}

/** The service for one person, wired to production: Firestore, JEV, Claude, the Pro check. */
export function productionServices() {
  const rb = rules();
  const root = v4Root();
  const gate = new Gate({ rules: rb, jev: jevFromEnv(), reviewer: claudeReviewerFromEnv(), log: firestoreGateLog(initFirestore, root) });
  const styles = stylesEnabled() ? firestoreStyles(initFirestore(), root) : null;
  return (uid: string) => new V4Service({
    store: new FirestoreV4Store(uid, initFirestore(), root), gate, isPro: u => pro().isPro(u),
    styles, stylesEnabled: stylesEnabled(), defaultTimezone: process.env.AIMYEAR_TZ,
  });
}

export interface V4AppOptions {
  tokens: Map<string, string>;
  baseUrl: URL;
  extraOrigins?: string[];
  provider?: FirestoreOAuthProvider;
  verifyIdToken?: VerifyIdToken;
  /** Tests pass services over an in-memory store; production uses productionServices(). */
  serviceFor?: (uid: string) => V4Service;
}

const realVerify: VerifyIdToken = t => { initFirestore(); return getAuth().verifyIdToken(t, true); };

export function createV4App({ tokens, baseUrl, extraOrigins = [], provider, verifyIdToken = realVerify, serviceFor }: V4AppOptions) {
  problems.knowTools(V4_TOOL_NAMES);
  const resourceUrl = new URL('/mcp', baseUrl);
  const oauth = provider ?? new FirestoreOAuthProvider(resourceUrl);
  const resourceMetadata = getOAuthProtectedResourceMetadataUrl(resourceUrl);
  let services: ((uid: string) => V4Service) | null = serviceFor ?? null;
  const svcFor = (uid: string) => (services ??= productionServices())(uid);

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.get('/health', (_req, res) => { res.json({ ok: true, version: V4_VERSION, rules: rules().version }); });

  app.post('/authorize/approve', express.json({ limit: '16kb' }), (req, res) => {
    oauth.approve(req, res).catch(e => { console.error('[approve]', e); if (!res.headersSent) res.status(500).json({ error: 'Something went wrong. Try again.' }); });
  });
  app.use(mcpAuthRouter({
    provider: oauth, issuerUrl: baseUrl, resourceServerUrl: resourceUrl, scopesSupported: [SCOPE],
    resourceName: 'AimYear', serviceDocumentationUrl: new URL('https://aimyear.com'),
  }));
  app.use(express.json({ limit: '1mb' }));

  if (problems.enabled()) problems.useOutbox(problems.firestoreOutbox(initFirestore));
  app.post('/tick/:token', async (req, res) => {
    if (!tokens.has(String(req.params.token))) { res.status(401).json({ error: 'unauthorized' }); return; }
    try {
      const sent = await problems.drain();
      if (sent) console.log(JSON.stringify({ severity: 'INFO', evt: 'problems_drain', ...sent }));
      res.json({ ok: true, problems: sent });
    } catch (e) { console.error('[tick] failed', (e as Error).message); res.status(500).json({ error: 'try again' }); }
  });

  const identify = async (token: string): Promise<{ uid: string; via: 'token' | 'firebase' | 'oauth'; client: string } | null | 'invalid'> => {
    if (!token) return null;
    const uid = tokens.get(token);
    if (uid) return { uid, via: 'token', client: `token:${token.slice(0, 6)}` };
    if (looksLikeJwt(token)) {
      try {
        const d = await verifyIdToken(token);
        if (!d?.uid || d.firebase?.sign_in_provider === 'anonymous') return 'invalid';
        return { uid: d.uid, via: 'firebase', client: 'app' };
      } catch { return 'invalid'; }
    }
    try {
      const info = await oauth.verifyAccessToken(token);
      return { uid: String(info.extra?.uid), via: 'oauth', client: `oauth:${info.clientId.slice(0, 8)}` };
    } catch { return 'invalid'; }
  };

  const handle = async (req: express.Request, res: express.Response) => {
    if (!originAllowed(req.header('origin'), baseUrl, extraOrigins)) { res.status(403).json({ error: 'origin not allowed' }); return; }
    const who = await identify((req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim());
    const signedIn = who && who !== 'invalid' ? who : null;
    const ctx: CallContext = { user: signedIn?.uid ?? '', client: String(req.header('user-agent') ?? '').slice(0, 80), req: String(req.header('x-cloud-trace-context') ?? '').split('/')[0], auth: signedIn?.via ?? 'none', app: 'v4' };
    if (!signedIn && !isPublicBody(req.body)) {
      logRefused(req.body, ctx, 401);
      res.status(401)
        .set('WWW-Authenticate', `Bearer resource_metadata="${resourceMetadata}"${who === 'invalid' ? ', error="invalid_token"' : ''}`)
        .json({ error: who === 'invalid' ? 'invalid or expired token' : 'sign in required', resource_metadata: resourceMetadata });
      return;
    }
    dropUnservedVersionHeader(req);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = buildV4Server(signedIn ? svcFor(signedIn.uid) : null, signedIn?.client ?? '');
    instrument(transport, req.body, ctx);
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
  const postOnly = (_req: express.Request, res: express.Response) => { res.status(405).set('Allow', 'POST').json({ error: 'stateless server: POST only' }); };
  app.get('/mcp', postOnly); app.delete('/mcp', postOnly);
  app.post('/mcp', (req, res) => handle(req, res).catch(e => { console.error(e); if (!res.headersSent) res.status(500).end(); }));
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.type === 'entity.parse.failed') { res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    next(err);
  });
  return app;
}
