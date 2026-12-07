/* Worker for daveeexperiments.xyz
 *
 * Everything in public/ is a normal static file and is served by the assets
 * binding without this code running. The Worker only gets involved when no
 * asset matches, which is why /love works the way it does: there is no
 * love.html in public/, so every /love request lands here and has to get
 * past checkSession() before it sees anything.
 *
 * Secrets, set with `wrangler secret put`, never committed:
 *   LOVE_ADMIN_PASSWORD    logs in as ADMIN_NAME, role "admin"
 *   LOVE_PARTNER_PASSWORD  logs in as PARTNER_NAME, role "member"
 *   LOVE_SESSION_SECRET    signs the session cookie
 */

import loginHtml from "./login.html";
import loveHtml from "./love.html";

const COOKIE = "love_session";
const SESSION_DAYS = 30;

/* ---------- small helpers ---------- */

const enc = new TextEncoder();

function b64urlEncode(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const pad = str.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(pad + "=".repeat((4 - (pad.length % 4)) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

async function sign(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return b64urlEncode(new Uint8Array(sig));
}

// Compares without leaking length or position through timing.
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const html = (body, status = 200) =>
  new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Keep /love out of search results even if the URL leaks.
      "x-robots-tag": "noindex, nofollow, noarchive",
    },
  });

/* ---------- sessions ---------- */

async function makeToken(env, user) {
  const payload = b64urlEncode(
    enc.encode(JSON.stringify({
      name: user.name,
      role: user.role,
      exp: Date.now() + SESSION_DAYS * 86400_000,
    }))
  );
  return `${payload}.${await sign(env.LOVE_SESSION_SECRET, payload)}`;
}

async function readToken(env, token) {
  if (!token || !token.includes(".")) return null;
  const [payload, sig] = token.split(".", 2);
  if (!safeEqual(sig, await sign(env.LOVE_SESSION_SECRET, payload))) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
    if (!data.exp || data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function cookieValue(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}

const checkSession = (request, env) => readToken(env, cookieValue(request, COOKIE));

function setCookie(token) {
  const bits = [
    `${COOKIE}=${token}`,
    "Path=/love",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    `Max-Age=${SESSION_DAYS * 86400}`,
  ];
  return bits.join("; ");
}

/* ---------- API ---------- */

async function handleLogin(request, env) {
  const { password } = await request.json().catch(() => ({}));
  if (typeof password !== "string" || !password) {
    return json({ error: "Enter the password." }, 400);
  }

  let user = null;
  if (safeEqual(password, env.LOVE_ADMIN_PASSWORD)) {
    user = { name: env.ADMIN_NAME || "Admin", role: "admin" };
  } else if (safeEqual(password, env.LOVE_PARTNER_PASSWORD)) {
    user = { name: env.PARTNER_NAME || "Partner", role: "member" };
  }

  if (!user) {
    // Slows down anyone trying passwords in bulk.
    await new Promise(r => setTimeout(r, 1000));
    return json({ error: "That's not it." }, 401);
  }

  return new Response(JSON.stringify({ ok: true, user }), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "set-cookie": setCookie(await makeToken(env, user)),
    },
  });
}

async function listEntries(env, kind) {
  const { results } = await env.DB
    .prepare("SELECT id, kind, author, title, body, created_at, updated_at FROM entries WHERE kind = ? ORDER BY created_at DESC, id DESC")
    .bind(kind)
    .all();
  return results ?? [];
}

async function handleEntries(request, env, session, id) {
  const method = request.method;

  if (method === "GET") {
    const kind = new URL(request.url).searchParams.get("kind") || "diary";
    return json({ entries: await listEntries(env, kind) });
  }

  if (method === "POST") {
    const { title = "", body = "", kind = "diary" } = await request.json().catch(() => ({}));
    if (!String(body).trim()) return json({ error: "An entry needs some words in it." }, 400);
    const now = new Date().toISOString();
    await env.DB
      .prepare("INSERT INTO entries (kind, author, title, body, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(String(kind), session.name, String(title).slice(0, 200), String(body), now)
      .run();
    return json({ entries: await listEntries(env, String(kind)) });
  }

  if (method === "PATCH" || method === "DELETE") {
    if (!id) return json({ error: "Which entry?" }, 400);
    const row = await env.DB.prepare("SELECT author, kind FROM entries WHERE id = ?").bind(id).first();
    if (!row) return json({ error: "That entry is gone." }, 404);

    // Admin can touch anything. Everyone else, only their own.
    if (session.role !== "admin" && row.author !== session.name) {
      return json({ error: "That one isn't yours." }, 403);
    }

    if (method === "DELETE") {
      await env.DB.prepare("DELETE FROM entries WHERE id = ?").bind(id).run();
    } else {
      const { title, body } = await request.json().catch(() => ({}));
      if (!String(body ?? "").trim()) return json({ error: "An entry needs some words in it." }, 400);
      await env.DB
        .prepare("UPDATE entries SET title = ?, body = ?, updated_at = ? WHERE id = ?")
        .bind(String(title ?? "").slice(0, 200), String(body), new Date().toISOString(), id)
        .run();
    }
    return json({ entries: await listEntries(env, row.kind) });
  }

  return json({ error: "Not allowed." }, 405);
}

/* ---------- routing ---------- */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (!path.startsWith("/love")) {
      // Only reached for paths with no matching static file.
      return env.ASSETS.fetch(request);
    }

    if (!env.LOVE_SESSION_SECRET || !env.LOVE_ADMIN_PASSWORD) {
      return html("<h1>/love isn't set up yet</h1><p>The passwords haven't been configured on this Worker.</p>", 503);
    }

    if (path === "/love/api/login" && request.method === "POST") {
      return handleLogin(request, env);
    }

    if (path === "/love/api/logout") {
      return new Response(null, {
        status: 302,
        headers: { location: "/love", "set-cookie": `${COOKIE}=; Path=/love; HttpOnly; Secure; SameSite=Lax; Max-Age=0` },
      });
    }

    const session = await checkSession(request, env);

    // The page itself. No session means you get the door, not the room.
    if (path === "/love") {
      return html(session ? loveHtml : loginHtml);
    }

    if (!session) return json({ error: "Locked." }, 401);

    if (path === "/love/api/me") return json({ user: { name: session.name, role: session.role } });

    const entryMatch = path.match(/^\/love\/api\/entries(?:\/(\d+))?$/);
    if (entryMatch) return handleEntries(request, env, session, entryMatch[1]);

    return json({ error: "No such thing." }, 404);
  },
};
