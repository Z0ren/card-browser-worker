
const ALLOWED_HOSTS = new Set(['saucepan.ai', 'botbooru.com', 'www.botbooru.com', 'datacat.run', 'media.datacat.run', 'tools.theworkshop.team']);
const FORWARD_HEADERS = ['authorization', 'content-type', 'accept', 'x-api-key', 'x-session-token'];
const KEYED_TARGETS = { 'janitorai.com': { method: 'POST', paths: ['/generateAlpha'] } };
const HOST_REFERERS = [[/(^|\.)pximg\.net$/i, 'https://www.pixiv.net/'], [/(^|\.)(postimg\.cc|postimages\.org)$/i, 'https://postimg.cc/'], [/(^|\.)rule34\.xxx$/i, 'https://rule34.xxx/'], [/(^|\.)donmai\.us$/i, 'https://danbooru.donmai.us/']];

const CORS_HEADERS = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'Authorization, Content-Type, Accept, X-API-Key, X-Session-Token, X-CardBrowser-Key',
    'access-control-expose-headers': 'Allow, Content-Type',
    'access-control-max-age': '86400',
};

function corsJson(status, obj) {
    return new Response(JSON.stringify(obj), {
        status,
        headers: { 'content-type': 'application/json', ...CORS_HEADERS },
    });
}

function resolveTarget(requestUrl) {
    const u = new URL(requestUrl);
    const q = u.searchParams.get('url');
    if (q) return q;
    const rest = u.pathname.replace(/^\/+/, '');
    return rest ? decodeURIComponent(rest) : null;
}


function authCheck(request, env) {
    const secret = env.CAPTURE_SECRET || '';
    if (!secret) return true;
    const auth = (request.headers.get('authorization') || '').trim();
    const xkey = (request.headers.get('x-api-key') || '').trim();
    return auth === `Bearer ${secret}` || auth === secret || xkey === secret;
}

function findNonce(raw) {
    const m = String(raw).match(/cb-capture-[a-z0-9]+/i);
    return m ? m[0].toLowerCase() : null;
}

function findMessages(node, depth = 0) {
    if (!node || depth > 6) return null;
    if (Array.isArray(node)) {
        if (node.length && node.every(m => m && typeof m === 'object' && typeof m.role === 'string'
            && (typeof m.content === 'string' || Array.isArray(m.content)))) return node;
        for (const item of node) {
            const hit = findMessages(item, depth + 1);
            if (hit) return hit;
        }
        return null;
    }
    if (typeof node === 'object') {
        for (const value of Object.values(node)) {
            const hit = findMessages(value, depth + 1);
            if (hit) return hit;
        }
    }
    return null;
}

async function logEntry(env, entry) {
    try {
        const raw = await env.CAPTURE_KV.get('log:recent');
        const list = raw ? JSON.parse(raw) : [];
        list.unshift({ ts: Date.now(), ...entry });
        await env.CAPTURE_KV.put('log:recent', JSON.stringify(list.slice(0, 20)), { expirationTtl: 3600 });
    } catch {  }
}

function cannedCompletion(parsed) {
    const body = parsed && typeof parsed === 'object' ? parsed : {};
    const model = body.model || 'capture';
    const id = 'chatcmpl-capture-' + Date.now();
    const created = Math.floor(Date.now() / 1000);
    if (body.stream) {
        const chunk = (delta, finish) => 'data: ' + JSON.stringify({
            id, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta, finish_reason: finish }],
        }) + '\n\n';
        return new Response(
            chunk({ role: 'assistant', content: '(prompt captured)' }, null) +
            chunk({}, 'stop') +
            'data: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', ...CORS_HEADERS } },
        );
    }
    return new Response(JSON.stringify({
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message: { role: 'assistant', content: '(prompt captured)' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }), { status: 200, headers: { 'content-type': 'application/json', ...CORS_HEADERS } });
}


async function handleCapturePost(request, env, url) {
    const authOk = authCheck(request, env);
    const raw = await request.text();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {  }
    const nonce = findNonce(raw);
    const messages = findMessages(parsed);
    await logEntry(env, {
        kind: 'capture-post', path: url.pathname, authOk,
        nonceFound: !!nonce, bytes: raw.length,
        authHeader: (request.headers.get('authorization') || request.headers.get('x-api-key') || 'none').slice(0, 24),
        bodyKeys: (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? Object.keys(parsed).slice(0, 12) : [],
    });
    if (nonce) {
        if (!env.CAPTURE_KV || typeof env.CAPTURE_KV.put !== 'function') {
            return corsJson(500, { error: 'No KV namespace bound — add a KV namespace binding (Worker → Bindings → Add binding → KV namespace), any name' });
        }
        await env.CAPTURE_KV.put(
            'capture:' + nonce,
            JSON.stringify({ nonce, ts: Date.now(), path: url.pathname, raw, parsed, messages }),
            { expirationTtl: 3600 },
        );
    }
    if (env.OPENROUTER_API_KEY) {
        try {
            const up = await fetch('https://openrouter.ai/api/v1/chat/completions', {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${env.OPENROUTER_API_KEY}` },
                body: raw,
            });
            const headers = new Headers(up.headers);
            for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
            return new Response(up.body, { status: up.status, headers });
        } catch {  }
    }
    return cannedCompletion(parsed);
}

async function handleJanny(request, env, url) {
    if (env.CAPTURE_SECRET && (request.headers.get('x-cardbrowser-key') || '').trim() !== env.CAPTURE_SECRET) return corsJson(401, { error: 'Unauthorized — check the CAPTURE_SECRET' });
    const id = decodeURIComponent(url.pathname.slice('/janny/'.length));
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return corsJson(400, { error: 'Not a JanitorAI character id' });
    let r;
    try { r = await fetch('https://api.jannyai.com/api/v1/download', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ characterId: id }) }); }
    catch (err) { return corsJson(502, { error: 'JannyAI could not be reached', detail: String(err?.message || err) }); }
    const t = await r.text();
    let j = null; try { j = JSON.parse(t); } catch {  }
    if (!r.ok || j?.status !== 'ok' || !j?.downloadUrl) {
        return corsJson(502, { error: 'JannyAI refused', upstreamStatus: r.status, upstreamType: r.headers.get('content-type') || '', upstreamBody: t.slice(0, 2000) });
    }
    let target;
    try { target = new URL(j.downloadUrl); } catch { return corsJson(502, { error: 'JannyAI gave no usable download link' }); }
    if (target.protocol !== 'https:') return corsJson(502, { error: 'JannyAI gave no usable download link' });
    let f;
    try { f = await fetch(target); } catch (err) { return corsJson(502, { error: 'The card file could not be fetched', detail: String(err?.message || err) }); }
    if (!f.ok) return corsJson(502, { error: 'JannyAI refused the card file', upstreamStatus: f.status, upstreamType: f.headers.get('content-type') || '', upstreamBody: (await f.text()).slice(0, 2000) });
    return new Response(f.body, { status: 200, headers: { 'content-type': f.headers.get('content-type') || 'image/png', ...CORS_HEADERS } });
}

let dcToken = '';
async function dcIdentify() {
    const r = await fetch('https://datacat.run/api/liberator/identify', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ deviceToken: crypto.randomUUID() }) });
    const t = await r.text();
    let j = null; try { j = JSON.parse(t); } catch {  }
    if (!r.ok || !j?.sessionToken) return { refused: { upstreamStatus: r.status, upstreamType: r.headers.get('content-type') || '', upstreamBody: t.slice(0, 2000) } };
    dcToken = String(j.sessionToken);
    return {};
}
async function handleDatacat(request, env, url) {
    if (env.CAPTURE_SECRET && (request.headers.get('x-cardbrowser-key') || '').trim() !== env.CAPTURE_SECRET) return corsJson(401, { error: 'Unauthorized — check the CAPTURE_SECRET' });
    const id = decodeURIComponent(url.pathname.slice('/datacat/'.length));
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return corsJson(400, { error: 'Not a JanitorAI character id' });
    const ask = () => fetch(`https://datacat.run/api/characters/${id}?sourceKind=janitor`, { headers: { accept: 'application/json', 'x-session-token': dcToken } });
    let r;
    try {
        if (!dcToken) { const s = await dcIdentify(); if (s.refused) return corsJson(502, { error: 'DataCat refused', ...s.refused }); }
        r = await ask();
        if (r.status === 401 || r.status === 403) { const s = await dcIdentify(); if (s.refused) return corsJson(502, { error: 'DataCat refused', ...s.refused }); r = await ask(); }
    } catch (err) { return corsJson(502, { error: 'DataCat could not be reached', detail: String(err?.message || err) }); }
    const t = await r.text();
    if (!r.ok) return corsJson(502, { error: 'DataCat refused', upstreamStatus: r.status, upstreamType: r.headers.get('content-type') || '', upstreamBody: t.slice(0, 2000) });
    return new Response(t, { status: 200, headers: { 'content-type': 'application/json', ...CORS_HEADERS } });
}

const JA_AUTH = 'https://mcmzxtzommpnxkynddbo.supabase.co/auth/v1';
const JA_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1jbXp4dHpvbW1wbnhreW5kZGJvIiwicm9sZSI6ImFub24iLCJpYXQiOjE3MjgzNzA3NDAsImV4cCI6MjA0Mzk0Njc0MH0.UfRPni4ga9Lmin8j0JjV5ouuK9bXp8tsqPJ8pMTDDAI';
const JA_KV_KEY = 'ja:session';

function jaJwtClaims(jwt) {
    try {
        const b64 = String(jwt || '').split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const p = JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')));
        return { email: String(p?.email || ''), exp: (Number(p?.exp) || 0) * 1000 };
    } catch { return { email: '', exp: 0 }; }
}

function jaAuthOk(request, env) {
    if (!env.CAPTURE_SECRET) return true;
    return (request.headers.get('x-cardbrowser-key') || '').trim() === env.CAPTURE_SECRET || authCheck(request, env);
}

async function jaRefreshKv(env, { force = false } = {}) {
    let rec = null;
    try {
        const raw = await env.CAPTURE_KV.get(JA_KV_KEY);
        if (raw) rec = JSON.parse(raw);
    } catch { rec = null; }
    if (!rec || (!rec.token && !rec.refresh)) return { ok: false, status: 404, error: 'no session stored' };
    if (!force && rec.token && (Number(rec.exp) - Date.now() > 180000)) {
        return { ok: true, session: rec, refreshed: false };
    }
    if (!rec.refresh) {
        if (!force && rec.token && Number(rec.exp) > Date.now()) return { ok: true, session: rec, refreshed: false };
        if (force) await env.CAPTURE_KV.delete(JA_KV_KEY);
        return { ok: false, status: 401, dead: true, error: force ? 'session rejected (no refresh token)' : 'session expired (no refresh token)' };
    }
    let res;
    try {
        res = await fetch(`${JA_AUTH}/token?grant_type=refresh_token`, {
            method: 'POST',
            headers: { apikey: JA_ANON_KEY, Authorization: `Bearer ${JA_ANON_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ refresh_token: rec.refresh }),
        });
    } catch (err) {
        return { ok: false, status: 502, transient: true, error: String(err?.message || err) };
    }
    const j = await res.json().catch(() => ({}));
    if (res.ok && j?.access_token) {
        const claims = jaJwtClaims(j.access_token);
        const next = {
            token: String(j.access_token),
            refresh: String(j.refresh_token || rec.refresh),
            exp: claims.exp,
            email: claims.email || rec.email || '',
            updatedAt: Date.now(),
        };
        await env.CAPTURE_KV.put(JA_KV_KEY, JSON.stringify(next));
        return { ok: true, session: next, refreshed: true };
    }
    if (res.status === 400 || res.status === 401) {
        for (const wait of [0, 1500, 4000]) {
            if (wait) await new Promise(r => setTimeout(r, wait));
            try {
                const latestRaw = await env.CAPTURE_KV.get(JA_KV_KEY, { cacheTtl: 30 });
                const latest = latestRaw ? JSON.parse(latestRaw) : null;
                if (latest?.token && (latest.refresh !== rec.refresh || Number(latest.updatedAt) > Number(rec.updatedAt || 0))) {
                    return { ok: true, session: latest, refreshed: false };
                }
            } catch {  }
        }
        await env.CAPTURE_KV.delete(JA_KV_KEY);
        return {
            ok: false, status: 401, dead: true,
            error: j?.error_description || j?.msg || j?.error || `Supabase HTTP ${res.status}`,
            code: String(j?.error_code || ''),
        };
    }
    return {
        ok: false, status: 502, transient: true,
        error: j?.error_description || j?.msg || j?.error || `Supabase HTTP ${res.status}`,
    };
}

async function handleJaSession(request, env, url) {
    if (!jaAuthOk(request, env)) return corsJson(401, { error: 'Unauthorized — check the CAPTURE_SECRET' });
    if (!env.CAPTURE_KV) return corsJson(500, { error: 'No KV namespace bound' });

    if (request.method === 'DELETE') {
        await env.CAPTURE_KV.delete(JA_KV_KEY);
        return corsJson(200, { ok: true, cleared: true });
    }
    if (request.method === 'GET') {
        const r = await jaRefreshKv(env, { force: url.searchParams.get('force') === '1' });
        if (!r.ok) return corsJson(r.status, { ok: false, error: r.error, dead: !!r.dead, code: r.code || '' });
        const s = r.session;
        return corsJson(200, { ok: true, token: s.token, exp: s.exp, email: s.email, hasRefresh: !!s.refresh, updatedAt: s.updatedAt, refreshed: r.refreshed });
    }
    if (request.method === 'POST') {
        let body = null;
        try { body = await request.json(); } catch { return corsJson(400, { error: 'Invalid JSON body' }); }
        const token = String(body?.token || '').trim();
        const refresh = String(body?.refresh || '').trim();
        if (!token && !refresh) {
            await env.CAPTURE_KV.delete(JA_KV_KEY);
            return corsJson(200, { ok: true, cleared: true });
        }
        const claims = jaJwtClaims(token);
        const rec = { token, refresh, exp: claims.exp, email: claims.email, updatedAt: Date.now() };
        await env.CAPTURE_KV.put(JA_KV_KEY, JSON.stringify(rec));
        if (refresh && (!claims.exp || claims.exp - Date.now() < 180000)) {
            const r = await jaRefreshKv(env, { force: true });
            if (!r.ok) return corsJson(r.status, { ok: false, error: r.error, dead: !!r.dead, code: r.code || '' });
            const s = r.session;
            return corsJson(200, { ok: true, token: s.token, exp: s.exp, email: s.email, hasRefresh: !!s.refresh, updatedAt: s.updatedAt, refreshed: true });
        }
        return corsJson(200, { ok: true, token: rec.token, exp: rec.exp, email: rec.email, hasRefresh: !!rec.refresh, updatedAt: rec.updatedAt, refreshed: false });
    }
    return new Response(null, { status: 405, headers: { allow: 'GET, POST, DELETE, OPTIONS', ...CORS_HEADERS } });
}

async function handleCaptureGet(request, env, url) {
    if (!authCheck(request, env)) return corsJson(401, { error: 'Unauthorized — check the CAPTURE_SECRET' });
    if (!env.CAPTURE_KV) return corsJson(500, { error: 'No KV namespace bound' });
    const nonce = decodeURIComponent(url.pathname.split('/').pop() || '');
    const rec = await env.CAPTURE_KV.get('capture:' + nonce);
    if (!rec) return corsJson(404, { error: 'not captured yet' });
    return corsJson(200, JSON.parse(rec));
}

async function handleRecentGet(request, env) {
    if (!authCheck(request, env)) return corsJson(401, { error: 'Unauthorized — check the CAPTURE_SECRET' });
    if (!env.CAPTURE_KV) return corsJson(500, { error: 'No KV namespace bound' });
    const raw = await env.CAPTURE_KV.get('log:recent');
    return corsJson(200, { entries: raw ? (JSON.parse(raw) || []) : [] });
}

function looksLikeProxyPath(pathname) {
    const rest = pathname.replace(/^\/+/, '').toLowerCase();
    if (rest.startsWith('http://') || rest.startsWith('https://')
        || rest.startsWith('http%3a') || rest.startsWith('https%3a')) return true;
    return [...ALLOWED_HOSTS].some(h => rest === h || rest.startsWith(h + '/'));
}

const isKv = (v) => !!v && typeof v === 'object' && typeof v.get === 'function' && typeof v.put === 'function' && typeof v.delete === 'function' && typeof v.list === 'function';
function withKv(env) {
    if (isKv(env.CAPTURE_KV)) return env;
    const kv = Object.values(env).find(isKv);
    return kv ? Object.assign({}, env, { CAPTURE_KV: kv }) : env;
}

export default {
    async fetch(request, rawEnv) {
        const env = withKv(rawEnv);
        const url = new URL(request.url);
        const path = url.pathname.toLowerCase();

        if (request.method === 'OPTIONS') {
            const asked = request.headers.get('access-control-request-headers');
            return new Response(null, { status: 204, headers: asked ? { ...CORS_HEADERS, 'access-control-allow-headers': asked } : CORS_HEADERS });
        }

        if (request.method === 'GET' && path === '/health') {
            return corsJson(200, {
                ok: true, worker: 'card-browser capture worker v2.14',
                kvBound: !!(env.CAPTURE_KV && typeof env.CAPTURE_KV.put === 'function'),
                secretSet: !!env.CAPTURE_SECRET,
                jaSession: true,
            });
        }

        if (request.method === 'GET' && path.startsWith('/janny/')) return handleJanny(request, env, url);
        if (request.method === 'GET' && path.startsWith('/datacat/')) return handleDatacat(request, env, url);
        if (path === '/ja-session') return handleJaSession(request, env, url);

        if (request.method === 'GET' && path === '/captures/recent') return handleRecentGet(request, env);
        if (request.method === 'GET' && path.startsWith('/captures/')) return handleCaptureGet(request, env, url);

        if (request.method === 'POST') {
            if (!url.searchParams.get('url') && !looksLikeProxyPath(url.pathname)) {
                return handleCapturePost(request, env, url);
            }
        }

        if (request.method !== 'GET' && request.method !== 'POST' && request.method !== 'DELETE') {
            return new Response(null, { status: 405, headers: { allow: 'GET, POST, DELETE, OPTIONS', ...CORS_HEADERS } });
        }
        let target;
        try { target = new URL(resolveTarget(request.url)); }
        catch { return corsJson(400, { error: 'Invalid or missing target URL' }); }
        if (target.protocol !== 'https:') return corsJson(400, { error: 'Only https:// targets are allowed' });
        const keyed = KEYED_TARGETS[target.hostname];
        const hasValidKey = !!(env.CAPTURE_SECRET && (request.headers.get('x-cardbrowser-key') || '').trim() === env.CAPTURE_SECRET);
        if (keyed) {
            if (request.method !== keyed.method || !keyed.paths.includes(target.pathname)) return corsJson(403, { error: `Not allowed: ${request.method} ${target.hostname}${target.pathname}` });
            if (env.CAPTURE_SECRET && !hasValidKey) return corsJson(401, { error: 'Unauthorized — check the CAPTURE_SECRET' });
        } else if (!ALLOWED_HOSTS.has(target.hostname) && !(request.method === 'GET' && hasValidKey)) {
            return corsJson(403, { error: `Host not allowed: ${target.hostname}` });
        }

        if (request.method === 'POST') {
            await logEntry(env, { kind: 'proxy-post', path: target.pathname, authOk: true, nonceFound: false, bytes: 0 });
        }

        const headers = new Headers();
        for (const name of FORWARD_HEADERS) {
            const v = request.headers.get(name);
            if (v) headers.set(name, v);
        }
        const referer = HOST_REFERERS.find(([re]) => re.test(target.hostname))?.[1];
        if (referer) headers.set('referer', referer);
        const init = { method: request.method, headers };
        if (request.method === 'POST' || request.method === 'DELETE') init.body = await request.arrayBuffer();

        let upstream;
        try { upstream = await fetch(target, init); }
        catch (err) { return corsJson(502, { error: 'Upstream fetch failed', detail: String(err?.message || err) }); }

        const respHeaders = new Headers(upstream.headers);
        for (const [k, v] of Object.entries(CORS_HEADERS)) respHeaders.set(k, v);
        return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
    },
    async scheduled(_event, rawEnv, ctx) {
        const env = withKv(rawEnv);
        if (env.CAPTURE_KV) ctx.waitUntil(jaRefreshKv(env, { force: true }).catch(() => {}));
    },
};

