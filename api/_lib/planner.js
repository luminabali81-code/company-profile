// The content planner's server: login, posts, notices, images and AI drafts.
// It talks to Postgres through `query(text, params) -> rows`, so tests can pass their own database.
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const COOKIE = 'planner_session';
const SESSION_DAYS = 30;
const COLLECTIONS = ['posts', 'notices'];
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const MAX_IMAGE = 4 * 1024 * 1024;
const MAX_JSON = 4 * 1024 * 1024;
const LOGIN_TRIES = 10; // per address, every 15 minutes

const SCHEMA = [
  `create table if not exists planner_docs (
     collection text not null, id text not null, data jsonb not null,
     updated_at timestamptz not null default now(), primary key (collection, id))`,
  `create table if not exists planner_meta (id int primary key, rev bigint not null)`,
  `insert into planner_meta (id, rev) values (1, 1) on conflict (id) do nothing`,
  `create table if not exists planner_images (
     id text primary key, content_type text not null, body bytea not null,
     created_at timestamptz not null default now())`,
  `create table if not exists planner_logins (ip text not null, at timestamptz not null default now())`,
];

class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return `${salt}:${scryptSync(password, salt, 32).toString('hex')}`;
}

function passwordMatches(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const want = Buffer.from(hash, 'hex');
  const got = scryptSync(password, salt, 32);
  return want.length === got.length && timingSafeEqual(want, got);
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const validId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const personId = (name) => 'n_' + name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');

export function createPlanner({ query, env, generate }) {
  let ready;
  const setup = () => (ready ||= (async () => {
    for (const statement of SCHEMA) await query(statement);
  })().catch((error) => { ready = undefined; throw error; }));

  // The session signature covers the password too, so changing the password signs everyone out.
  const sign = (payload) =>
    createHmac('sha256', `${env.PLANNER_SESSION_SECRET}|${env.PLANNER_PASSWORD_HASH}`).update(payload).digest('base64url');

  const cookie = (value, maxAge) =>
    `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

  function readSession(request) {
    const match = (request.headers.get('cookie') || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
    if (!match) return null;
    const [payload, signature] = match[1].split('.');
    if (!payload || !signature) return null;
    const want = Buffer.from(sign(payload));
    const got = Buffer.from(signature);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return session.exp > Date.now() ? session : null;
  }

  function requireSession(request) {
    const session = readSession(request);
    if (!session) throw new HttpError(401, 'signed_out');
    return session;
  }

  async function readBody(request, limit) {
    const body = Buffer.from(await request.arrayBuffer());
    if (body.length > limit) throw new HttpError(413, 'too_large');
    return body;
  }

  async function readJson(request) {
    if (!(request.headers.get('content-type') || '').includes('application/json')) throw new HttpError(415, 'json_only');
    try {
      const value = JSON.parse((await readBody(request, MAX_JSON)).toString('utf8'));
      if (isObject(value)) return value;
    } catch (error) {
      if (error instanceof HttpError) throw error;
    }
    throw new HttpError(400, 'bad_json');
  }

  async function login(request) {
    const body = await readJson(request);
    const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!/[\p{L}\p{N}]/u.test(name)) throw new HttpError(400, 'name_needed');
    const ip = request.headers.get('x-real-ip') || 'unknown';
    await query(`delete from planner_logins where at < now() - interval '15 minutes'`);
    const [{ tries }] = await query(
      `with added as (insert into planner_logins (ip) values ($1))
       select count(*)::int as tries from planner_logins where ip = $1`, [ip]);
    if (tries >= LOGIN_TRIES) throw new HttpError(429, 'too_many_tries');
    if (!passwordMatches(String(body.password || ''), env.PLANNER_PASSWORD_HASH)) throw new HttpError(401, 'wrong_password');
    await query('delete from planner_logins where ip = $1', [ip]);
    const payload = Buffer.from(JSON.stringify({
      id: personId(name), name, exp: Date.now() + SESSION_DAYS * 86400000,
    })).toString('base64url');
    return json({ ok: true }, 200, { 'Set-Cookie': cookie(`${payload}.${sign(payload)}`, SESSION_DAYS * 86400) });
  }

  async function currentRev() {
    const [{ rev }] = await query('select rev::text as rev from planner_meta where id = 1');
    return rev;
  }

  async function state(url) {
    // The revision is read first: a change that lands in between is simply sent again next time.
    const rev = await currentRev();
    if (url.searchParams.get('rev') === rev) return json({ rev, unchanged: true });
    const rows = await query('select collection, id, data from planner_docs');
    const out = { rev, posts: [], notices: [] };
    for (const row of rows) out[row.collection]?.push({ id: row.id, data: row.data });
    return json(out);
  }

  // Every write raises the revision in the same statement, which is what tells other people's pages to refresh.
  const bump = 'bumped as (update planner_meta set rev = rev + 1 where id = 1)';

  async function write(request) {
    const { op, collection, id, data } = await readJson(request);
    if (!COLLECTIONS.includes(collection) || !validId(id)) throw new HttpError(400, 'bad_target');
    if (op === 'delete') {
      await query(`with ${bump} delete from planner_docs where collection = $1 and id = $2`, [collection, id]);
      return json({ ok: true });
    }
    if (!isObject(data)) throw new HttpError(400, 'bad_data');
    if (op === 'set') {
      await query(
        `with ${bump} insert into planner_docs (collection, id, data) values ($1, $2, $3::jsonb)
         on conflict (collection, id) do update set data = excluded.data, updated_at = now()`,
        [collection, id, JSON.stringify(data)]);
      return json({ ok: true });
    }
    if (op === 'update') {
      const rows = await query(
        `with ${bump} update planner_docs set data = data || $3::jsonb, updated_at = now()
         where collection = $1 and id = $2 returning id`,
        [collection, id, JSON.stringify(data)]);
      if (!rows.length) throw new HttpError(404, 'not_found');
      return json({ ok: true });
    }
    throw new HttpError(400, 'bad_op');
  }

  async function saveImage(request, url) {
    const type = (request.headers.get('content-type') || '').split(';')[0];
    if (!IMAGE_TYPES.includes(type)) throw new HttpError(415, 'unsupported_type');
    const asked = url.searchParams.get('id');
    if (asked && !/^[0-9a-f]{32}$/.test(asked)) throw new HttpError(400, 'bad_target');
    const id = asked || randomBytes(16).toString('hex');
    const body = await readBody(request, MAX_IMAGE);
    if (!body.length) throw new HttpError(400, 'empty');
    await query(
      `insert into planner_images (id, content_type, body) values ($1, $2, decode($3, 'base64')) on conflict (id) do nothing`,
      [id, type, body.toString('base64')]);
    return json({ id });
  }

  async function readImage(url) {
    const [row] = await query(
      `select content_type, encode(body, 'base64') as body from planner_images where id = $1`,
      [url.searchParams.get('id') || '']);
    if (!row) throw new HttpError(404, 'not_found');
    return new Response(Buffer.from(row.body, 'base64'), {
      headers: {
        'Content-Type': row.content_type,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=31536000, immutable',
      },
    });
  }

  // First-time import. It only runs on an empty planner, so it can never overwrite the team's work.
  async function importDocs(request) {
    const { docs } = await readJson(request);
    if (!Array.isArray(docs) || !docs.length ||
        !docs.every((d) => isObject(d) && COLLECTIONS.includes(d.collection) && validId(d.id) && isObject(d.data))) {
      throw new HttpError(400, 'bad_data');
    }
    const rows = await query(
      `with ${bump} insert into planner_docs (collection, id, data)
       select d->>'collection', d->>'id', d->'data' from jsonb_array_elements($1::jsonb) d
       where not exists (select 1 from planner_docs) returning id`, [JSON.stringify(docs)]);
    if (!rows.length) throw new HttpError(409, 'not_empty');
    return json({ imported: rows.length });
  }

  async function draft(request) {
    const { prompt } = await readJson(request);
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 60000) throw new HttpError(400, 'bad_data');
    if (!generate) throw new HttpError(503, 'not_granted');
    return json(await generate(prompt, request));
  }

  function session(request) {
    const { id, name } = requireSession(request);
    let phones = {};
    try { phones = JSON.parse(env.PLANNER_PHONES || '{}'); } catch { /* the WhatsApp buttons stay hidden */ }
    return json({ id, name, phones, ai: !!generate });
  }

  async function route(request) {
    const url = new URL(request.url);
    const action = `${request.method} ${url.searchParams.get('action')}`;
    if (!env.PLANNER_PASSWORD_HASH || !env.PLANNER_SESSION_SECRET) throw new HttpError(503, 'not_configured');
    if (request.method === 'POST') {
      const origin = request.headers.get('origin');
      if (origin && new URL(origin).host !== (request.headers.get('host') || url.host)) throw new HttpError(403, 'wrong_origin');
    }
    if (action === 'POST login') { await setup(); return login(request); }
    if (action === 'POST logout') return json({ ok: true }, 200, { 'Set-Cookie': cookie('', 0) });
    if (action === 'GET session') return session(request);
    requireSession(request);
    await setup();
    switch (action) {
      case 'GET state': return state(url);
      case 'GET image': return readImage(url);
      case 'POST write': return write(request);
      case 'POST image': return saveImage(request, url);
      case 'POST import': return importDocs(request);
      case 'POST draft': return draft(request);
      default: throw new HttpError(404, 'not_found');
    }
  }

  return async function handle(request) {
    try {
      return await route(request);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.code }, error.status);
      console.error('planner', error);
      return json({ error: 'server_error' }, 500);
    }
  };
}
