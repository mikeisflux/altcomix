/**
 * Agent API for NSFWComix.
 *
 * Exposes the platform's own data to an authenticated agent (the NAS MCP server
 * / Claude) as read tools, a read-only run_sql escape hatch, and a few guarded
 * writes. Shape mirrors the IndieCrowdfund / ImpositionPDF Agent API so one
 * generic MCP connector registers every site the same way:
 *   GET  /api/agent/v1             identity + scopes
 *   GET  /api/agent/v1/tools       catalog (JSON Schema per tool)
 *   POST /api/agent/v1/tools/:name run a tool (body = args)
 *
 * This is an ordinary Fastify route plugin (auto-loaded from src/routes), but it
 * authenticates on its OWN env key/secret (AGENT_API_KEY / AGENT_API_SECRET),
 * independent of the user-session auth the rest of the API uses. Set
 * AGENT_API_WRITE=false for a read-only key. Queries go through parameterized
 * pg ($1,$2,…); the one exception is run_sql, which runs the caller's own
 * read-only statement verbatim.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { q } from '../db.ts';

const AGENT_VERSION = '1.0';

// ── Auth ─────────────────────────────────────────────────────────────────────

interface AgentAuth { ok: boolean; scopes: string[]; keyName: string; status: number; message?: string }

function safeEq(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function authenticate(req: FastifyRequest): AgentAuth {
  const envKey = process.env.AGENT_API_KEY || '';
  const envSecret = process.env.AGENT_API_SECRET || '';
  if (!envKey || !envSecret) return { ok: false, scopes: [], keyName: '', status: 503, message: 'Agent API is not configured (AGENT_API_KEY / AGENT_API_SECRET unset).' };
  const hdr = (n: string): string => { const v = req.headers[n]; return (Array.isArray(v) ? v[0] : v ?? '').trim(); };
  let key = hdr('x-api-key');
  let secret = hdr('x-api-secret');
  if (!key || !secret) {
    const m = /^Bearer\s+([^:]+):(.+)$/i.exec(hdr('authorization'));
    if (m) { key = m[1]; secret = m[2]; }
  }
  if (!key || !secret || !safeEq(key, envKey) || !safeEq(secret, envSecret)) {
    return { ok: false, scopes: [], keyName: '', status: 401, message: 'Provide X-API-Key and X-API-Secret headers, or Authorization: Bearer <key>:<secret>.' };
  }
  const writeOn = (process.env.AGENT_API_WRITE ?? 'true').toLowerCase() !== 'false';
  return { ok: true, scopes: writeOn ? ['agent:read', 'agent:write'] : ['agent:read'], keyName: process.env.AGENT_API_KEY_NAME || 'agent key', status: 200 };
}

// ── Tool framework ───────────────────────────────────────────────────────────

class AgentError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

type Args = Record<string, unknown>;
interface Tool {
  name: string;
  description: string;
  scope: 'agent:read' | 'agent:write';
  mutating: boolean;
  inputSchema: Record<string, unknown>;
  run: (args: Args) => Promise<unknown>;
}

const str = (a: Args, k: string): string | undefined => (typeof a[k] === 'string' ? (a[k] as string) : undefined);
const int = (a: Args, k: string, d: number): number => (Number.isFinite(Number(a[k])) ? Math.trunc(Number(a[k])) : d);
const bool = (a: Args, k: string): boolean | undefined => (typeof a[k] === 'boolean' ? (a[k] as boolean) : undefined);
function requireConfirm(a: Args): void {
  if (a.confirm !== true) throw new AgentError('confirmation_required', 'This action changes data. Re-call with confirm: true after the user approves the exact change.');
}
/** Returns ["email = $1", [value]] or ["id = $1", [value]] selecting one user. */
function userSel(a: Args): { clause: string; params: unknown[] } {
  const id = str(a, 'id');
  if (id) return { clause: 'id = $1', params: [id] };
  const email = str(a, 'email');
  if (email) return { clause: 'lower(email) = lower($1)', params: [email] };
  throw new AgentError('invalid_arguments', 'Provide email or id.');
}

const READONLY_SQL = /^\s*(select|with|explain)\b/i;
const FORBIDDEN_SQL = /\b(insert|update|delete|drop|alter|create|replace|truncate|grant|revoke|copy|vacuum|comment|call|do)\b/i;

// ── Tools ────────────────────────────────────────────────────────────────────

const TOOLS: Tool[] = [
  {
    name: 'overview',
    description: 'Platform snapshot: users, publishers/creators, public series, published releases, paid-order revenue, active subscriptions, unresolved errors, and new users in the last 30 days.',
    scope: 'agent:read', mutating: false,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      const [r] = await q(`select
        (select count(*)::int from users where deleted_at is null) as "users",
        (select count(*)::int from users where created_at >= now() - interval '30 days') as "newUsers30d",
        (select count(*)::int from users where banned_at is not null) as "bannedUsers",
        (select count(*)::int from publishers where deleted_at is null) as "publishers",
        (select count(*)::int from series where visibility = 'public' and deleted_at is null) as "publicSeries",
        (select count(*)::int from releases where status = 'published' and deleted_at is null) as "publishedReleases",
        (select count(*)::int from orders where status = 'paid') as "paidOrders",
        (select coalesce(sum(total_cents),0)::int from orders where status = 'paid') as "paidRevenueCents",
        (select count(*)::int from subscriptions where status = 'active') as "activeSubscriptions",
        (select count(*)::int from error_groups where status = 'unresolved') as "unresolvedErrors"`);
      return r ?? {};
    },
  },
  {
    name: 'list_users',
    description: 'List accounts, newest first. Filter by role, banned flag, or an email/username/display-name search.',
    scope: 'agent:read', mutating: false,
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Match on email, username or display name.' },
        role: { type: 'string', enum: ['user', 'admin', 'super_admin'] },
        banned: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    run: async (a) => {
      const conds: string[] = ['deleted_at is null']; const p: unknown[] = [];
      const s = str(a, 'search'); if (s) { p.push(`%${s}%`); conds.push(`(email ilike $${p.length} or username ilike $${p.length} or display_name ilike $${p.length})`); }
      const role = str(a, 'role'); if (role) { p.push(role); conds.push(`role = $${p.length}`); }
      const banned = bool(a, 'banned'); if (banned === true) conds.push('banned_at is not null'); if (banned === false) conds.push('banned_at is null');
      const where = `where ${conds.join(' and ')}`;
      const take = Math.min(200, int(a, 'limit', 50)); const skip = Math.max(0, int(a, 'offset', 0));
      const [users, countRow] = await Promise.all([
        q(`select id, email, username, display_name as "displayName", role, email_verified_at as "emailVerifiedAt", banned_at as "bannedAt", last_login_at as "lastLoginAt", created_at as "createdAt" from users ${where} order by created_at desc limit ${take} offset ${skip}`, p),
        q<{ n: number }>(`select count(*)::int as n from users ${where}`, p),
      ]);
      return { total: countRow[0]?.n ?? 0, users };
    },
  },
  {
    name: 'get_user',
    description: 'Full detail for one account by email or id: profile, recent orders, and current subscription.',
    scope: 'agent:read', mutating: false,
    inputSchema: { type: 'object', properties: { email: { type: 'string' }, id: { type: 'string' } }, additionalProperties: false },
    run: async (a) => {
      const sel = userSel(a);
      const [user] = await q(`select id, email, username, display_name as "displayName", role, bio, marketing_opt_in as "marketingOptIn", email_verified_at as "emailVerifiedAt", banned_at as "bannedAt", ban_reason as "banReason", last_login_at as "lastLoginAt", created_at as "createdAt" from users where ${sel.clause}`, sel.params);
      if (!user) throw new AgentError('not_found', 'No user matches that email/id.');
      const uid = (user as { id: string }).id;
      const [orders, subscription] = await Promise.all([
        q(`select id, status, total_cents as "totalCents", provider, created_at as "createdAt", paid_at as "paidAt" from orders where user_id = $1 order by created_at desc limit 20`, [uid]),
        q(`select id, plan, status, price_cents as "priceCents", current_period_end as "currentPeriodEnd", cancel_at_period_end as "cancelAtPeriodEnd" from subscriptions where user_id = $1 order by created_at desc limit 5`, [uid]),
      ]);
      return { user, orders, subscriptions: subscription };
    },
  },
  {
    name: 'list_publishers',
    description: 'List publishers / creators, newest first. Filter by kind, verified/suspended, or a name/slug search.',
    scope: 'agent:read', mutating: false,
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Match on name or slug.' },
        kind: { type: 'string', enum: ['creator', 'publisher'] },
        verified: { type: 'boolean' },
        suspended: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      },
      additionalProperties: false,
    },
    run: async (a) => {
      const conds: string[] = ['deleted_at is null']; const p: unknown[] = [];
      const s = str(a, 'search'); if (s) { p.push(`%${s}%`); conds.push(`(name ilike $${p.length} or slug ilike $${p.length})`); }
      const kind = str(a, 'kind'); if (kind) { p.push(kind); conds.push(`kind = $${p.length}`); }
      const verified = bool(a, 'verified'); if (verified === true) conds.push('verified_at is not null'); if (verified === false) conds.push('verified_at is null');
      const suspended = bool(a, 'suspended'); if (suspended === true) conds.push('suspended_at is not null'); if (suspended === false) conds.push('suspended_at is null');
      const take = Math.min(200, int(a, 'limit', 50));
      const publishers = await q(`select id, slug, name, kind, country, verified_at as "verifiedAt", suspended_at as "suspendedAt", created_at as "createdAt" from publishers where ${conds.join(' and ')} order by created_at desc limit ${take}`, p);
      return { total: publishers.length, publishers };
    },
  },
  {
    name: 'list_series',
    description: 'List comic series, newest first. Filter by publisher, visibility, access model, or a title/slug search.',
    scope: 'agent:read', mutating: false,
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Match on title or slug.' },
        publisherId: { type: 'string' },
        visibility: { type: 'string', enum: ['draft', 'public', 'unlisted'] },
        accessModel: { type: 'string', enum: ['blocked', 'free', 'premium'] },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    run: async (a) => {
      const conds: string[] = ['deleted_at is null']; const p: unknown[] = [];
      const s = str(a, 'search'); if (s) { p.push(`%${s}%`); conds.push(`(title ilike $${p.length} or slug ilike $${p.length})`); }
      const pid = str(a, 'publisherId'); if (pid) { p.push(pid); conds.push(`publisher_id = $${p.length}`); }
      const vis = str(a, 'visibility'); if (vis) { p.push(vis); conds.push(`visibility = $${p.length}`); }
      const am = str(a, 'accessModel'); if (am) { p.push(am); conds.push(`access_model = $${p.length}`); }
      const where = `where ${conds.join(' and ')}`;
      const take = Math.min(200, int(a, 'limit', 50)); const skip = Math.max(0, int(a, 'offset', 0));
      const [series, countRow] = await Promise.all([
        q(`select id, slug, title, publisher_id as "publisherId", type, status, visibility, access_model as "accessModel", mature, follower_count as "followerCount", read_count as "readCount", created_at as "createdAt" from series ${where} order by created_at desc limit ${take} offset ${skip}`, p),
        q<{ n: number }>(`select count(*)::int as n from series ${where}`, p),
      ]);
      return { total: countRow[0]?.n ?? 0, series };
    },
  },
  {
    name: 'list_orders',
    description: 'List orders, newest first, with the buyer email. Filter by status.',
    scope: 'agent:read', mutating: false,
    inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['pending', 'paid', 'failed', 'refunded'] }, limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 } }, additionalProperties: false },
    run: async (a) => {
      const conds: string[] = []; const p: unknown[] = [];
      const status = str(a, 'status'); if (status) { p.push(status); conds.push(`o.status = $${p.length}`); }
      const where = conds.length ? `where ${conds.join(' and ')}` : '';
      const take = Math.min(200, int(a, 'limit', 50));
      const orders = await q(`select o.id, u.email, o.status, o.total_cents as "totalCents", o.fee_cents as "feeCents", o.provider, o.created_at as "createdAt", o.paid_at as "paidAt" from orders o join users u on u.id = o.user_id ${where} order by o.created_at desc limit ${take}`, p);
      return { total: orders.length, orders };
    },
  },
  {
    name: 'list_subscriptions',
    description: 'List platform subscriptions with the subscriber email. Filter by status.',
    scope: 'agent:read', mutating: false,
    inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['active', 'past_due', 'canceled', 'expired'] }, limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 } }, additionalProperties: false },
    run: async (a) => {
      const conds: string[] = []; const p: unknown[] = [];
      const status = str(a, 'status'); if (status) { p.push(status); conds.push(`s.status = $${p.length}`); }
      const where = conds.length ? `where ${conds.join(' and ')}` : '';
      const take = Math.min(200, int(a, 'limit', 50));
      const subscriptions = await q(`select s.id, u.email, s.plan, s.status, s.price_cents as "priceCents", s.current_period_end as "currentPeriodEnd", s.cancel_at_period_end as "cancelAtPeriodEnd", s.created_at as "createdAt" from subscriptions s join users u on u.id = s.user_id ${where} order by s.created_at desc limit ${take}`, p);
      return { total: subscriptions.length, subscriptions };
    },
  },
  {
    name: 'list_errors',
    description: 'Error groups from the platform error tracker, most-recent occurrence first. Filter by status (default unresolved).',
    scope: 'agent:read', mutating: false,
    inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['unresolved', 'resolved', 'ignored'] }, limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 } }, additionalProperties: false },
    run: async (a) => {
      const status = str(a, 'status') ?? 'unresolved';
      const take = Math.min(200, int(a, 'limit', 50));
      const errors = await q(`select id, fingerprint, title, source, endpoint, level, status, event_count as "eventCount", last_message as "lastMessage", first_seen as "firstSeen", last_seen as "lastSeen" from error_groups where status = $1 order by last_seen desc limit ${take}`, [status]);
      return { total: errors.length, errors };
    },
  },
  {
    name: 'get_settings',
    description: 'List setting KEYS and their last-updated time. Values are shown for non-secret settings and redacted ("[secret]") for secret ones.',
    scope: 'agent:read', mutating: false,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      const rows = await q(`select key, value, is_secret as "isSecret", updated_at as "updatedAt" from settings order by key`);
      return { settings: rows.map((r) => ({ key: r.key, value: r.isSecret ? '[secret]' : r.value, isSecret: r.isSecret, updatedAt: r.updatedAt })) };
    },
  },
  {
    name: 'run_sql',
    description: "Run one read-only SQL query (SELECT / WITH / EXPLAIN) against the PostgreSQL database and get rows back. One statement, up to 500 rows; write keywords are refused. Tables are snake_case, e.g. SELECT * FROM orders LIMIT 5.",
    scope: 'agent:read', mutating: false,
    inputSchema: { type: 'object', properties: { sql: { type: 'string', minLength: 6, maxLength: 4000 }, maxRows: { type: 'integer', minimum: 1, maximum: 500, default: 200 } }, required: ['sql'], additionalProperties: false },
    run: async (a) => {
      const sql = (str(a, 'sql') || '').trim();
      const maxRows = Math.min(500, int(a, 'maxRows', 200));
      if (!READONLY_SQL.test(sql)) throw new AgentError('invalid_arguments', 'Only SELECT / WITH / EXPLAIN queries are allowed.');
      if (/;/.test(sql.replace(/;\s*$/, ''))) throw new AgentError('invalid_arguments', 'Only a single statement is allowed.');
      if (FORBIDDEN_SQL.test(sql)) throw new AgentError('invalid_arguments', 'Write keywords are not allowed.');
      let rows: unknown[];
      try { rows = await q(sql); }
      catch (e) { throw new AgentError('query_error', e instanceof Error ? e.message : String(e)); }
      return { rowCount: rows.length, rows: rows.slice(0, maxRows), truncated: rows.length > maxRows };
    },
  },

  // ── Guarded writes (agent:write + confirm:true) ──────────────────────────────
  {
    name: 'set_user_banned',
    description: 'Ban or unban an account by email or id. Banning records the reason and the time.',
    scope: 'agent:write', mutating: true,
    inputSchema: { type: 'object', properties: { email: { type: 'string' }, id: { type: 'string' }, banned: { type: 'boolean' }, reason: { type: 'string' }, confirm: { type: 'boolean', description: 'Must be true.' } }, required: ['banned', 'confirm'], additionalProperties: false },
    run: async (a) => {
      requireConfirm(a);
      const banned = bool(a, 'banned');
      if (banned === undefined) throw new AgentError('invalid_arguments', 'banned must be a boolean.');
      const sel = userSel(a);
      const reason = str(a, 'reason') ?? null;
      const set = banned ? `banned_at = now(), ban_reason = $${sel.params.length + 1}` : 'banned_at = null, ban_reason = null';
      const params = banned ? [...sel.params, reason] : sel.params;
      const rows = await q(`update users set ${set} where ${sel.clause} returning id, email, banned_at as "bannedAt", ban_reason as "banReason"`, params);
      if (!rows.length) throw new AgentError('not_found', 'No user matched.');
      return { user: rows[0] };
    },
  },
  {
    name: 'set_user_role',
    description: 'Set an account role (user | admin | super_admin) by email or id.',
    scope: 'agent:write', mutating: true,
    inputSchema: { type: 'object', properties: { email: { type: 'string' }, id: { type: 'string' }, role: { type: 'string', enum: ['user', 'admin', 'super_admin'] }, confirm: { type: 'boolean' } }, required: ['role', 'confirm'], additionalProperties: false },
    run: async (a) => {
      requireConfirm(a);
      const role = str(a, 'role'); if (!role) throw new AgentError('invalid_arguments', 'role is required.');
      const sel = userSel(a);
      const rows = await q(`update users set role = $${sel.params.length + 1} where ${sel.clause} returning id, email, role`, [...sel.params, role]);
      if (!rows.length) throw new AgentError('not_found', 'No user matched.');
      return { user: rows[0] };
    },
  },
  {
    name: 'set_series_visibility',
    description: 'Set a series visibility (draft | public | unlisted) by id.',
    scope: 'agent:write', mutating: true,
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, visibility: { type: 'string', enum: ['draft', 'public', 'unlisted'] }, confirm: { type: 'boolean' } }, required: ['id', 'visibility', 'confirm'], additionalProperties: false },
    run: async (a) => {
      requireConfirm(a);
      const id = str(a, 'id'); const visibility = str(a, 'visibility');
      if (!id || !visibility) throw new AgentError('invalid_arguments', 'id and visibility are required.');
      const rows = await q(`update series set visibility = $2 where id = $1 returning id, slug, title, visibility`, [id, visibility]);
      if (!rows.length) throw new AgentError('not_found', 'No series with that id.');
      return { series: rows[0] };
    },
  },
  {
    name: 'resolve_error',
    description: 'Set an error group status (unresolved | resolved | ignored) by id.',
    scope: 'agent:write', mutating: true,
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string', enum: ['unresolved', 'resolved', 'ignored'], default: 'resolved' }, confirm: { type: 'boolean' } }, required: ['id', 'confirm'], additionalProperties: false },
    run: async (a) => {
      requireConfirm(a);
      const id = str(a, 'id'); if (!id) throw new AgentError('invalid_arguments', 'id is required.');
      const status = str(a, 'status') ?? 'resolved';
      const rows = await q(`update error_groups set status = $2 where id = $1 returning id, title, status`, [id, status]);
      if (!rows.length) throw new AgentError('not_found', 'No error group with that id.');
      return { error: rows[0] };
    },
  },
  {
    name: 'set_setting',
    description: 'Create or update a non-secret setting (key + JSON value). Refuses to overwrite a setting marked secret.',
    scope: 'agent:write', mutating: true,
    inputSchema: { type: 'object', properties: { key: { type: 'string', minLength: 1 }, value: {}, confirm: { type: 'boolean' } }, required: ['key', 'value', 'confirm'], additionalProperties: false },
    run: async (a) => {
      requireConfirm(a);
      const key = str(a, 'key'); if (!key) throw new AgentError('invalid_arguments', 'key is required.');
      if (!('value' in a)) throw new AgentError('invalid_arguments', 'value is required.');
      const existing = await q<{ is_secret: boolean }>(`select is_secret from settings where key = $1`, [key]);
      if (existing[0]?.is_secret) throw new AgentError('confirmation_required', 'That setting is marked secret and cannot be set through the agent API.');
      const json = JSON.stringify(a.value);
      const rows = await q(`insert into settings (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value, updated_at = now() returning key, value, updated_at as "updatedAt"`, [key, json]);
      return { setting: rows[0] };
    },
  },
];

// ── Plugin ───────────────────────────────────────────────────────────────────

function codeStatus(code: string): number {
  switch (code) {
    case 'unknown_tool': case 'not_found': return 404;
    case 'insufficient_scope': return 403;
    case 'confirmation_required': return 409;
    case 'unauthorized': return 401;
    case 'unconfigured': return 503;
    default: return 400;
  }
}

export default async function agentRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/agent/v1', async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = authenticate(req);
    if (!auth.ok) return reply.code(auth.status).send({ ok: false, error: { code: auth.status === 503 ? 'unconfigured' : 'unauthorized', message: auth.message } });
    return reply.send({ ok: true, service: 'nsfwcomix', version: AGENT_VERSION, key: { name: auth.keyName, scopes: auth.scopes }, tools: TOOLS.length, catalog: '/api/agent/v1/tools' });
  });

  app.get('/api/agent/v1/tools', async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = authenticate(req);
    if (!auth.ok) return reply.code(auth.status).send({ ok: false, error: { code: auth.status === 503 ? 'unconfigured' : 'unauthorized', message: auth.message } });
    return reply.send({ version: AGENT_VERSION, scopes: auth.scopes, tools: TOOLS.map((t) => ({ name: t.name, description: t.description, scope: t.scope, mutating: t.mutating, inputSchema: t.inputSchema })) });
  });

  app.post('/api/agent/v1/tools/:name', async (req: FastifyRequest<{ Params: { name: string } }>, reply: FastifyReply) => {
    const auth = authenticate(req);
    if (!auth.ok) return reply.code(auth.status).send({ ok: false, error: { code: auth.status === 503 ? 'unconfigured' : 'unauthorized', message: auth.message } });
    const name = req.params.name;
    try {
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) throw new AgentError('unknown_tool', `No tool named "${name}".`);
      if (tool.scope === 'agent:write' && !auth.scopes.includes('agent:write')) throw new AgentError('insufficient_scope', 'This tool needs agent:write; this key is read-only.');
      const body = req.body;
      const args = (body && typeof body === 'object' && !Array.isArray(body)) ? (body as Args) : {};
      const result = await tool.run(args);
      return reply.send({ ok: true, tool: name, result });
    } catch (e) {
      if (e instanceof AgentError) return reply.code(codeStatus(e.code)).send({ ok: false, tool: name, error: { code: e.code, message: e.message } });
      return reply.code(500).send({ ok: false, tool: name, error: { code: 'tool_error', message: e instanceof Error ? e.message : String(e) } });
    }
  });
}
