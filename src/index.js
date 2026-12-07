/* Worker for daveeexperiments.xyz
 *
 * Everything in public/ is a normal static file and is served by the assets
 * binding without this code running. The Worker only gets involved when no
 * asset matches, which is why /love works the way it does: there is no
 * love.html in public/, so every /love request lands here and has to get
 * past checkSession() before it sees anything.
 *
 * There is no database. Nothing in /love is written down anywhere: the games
 * run in the browser and vanish when the tab closes.
 *
 * Secrets, set in the Cloudflare dashboard or with `wrangler secret put`,
 * never committed:
 *   LOVE_ADMIN_PASSWORD    logs in as ADMIN_NAME, role "admin"
 *   LOVE_PARTNER_PASSWORD  logs in as PARTNER_NAME, role "member"
 *   LOVE_SESSION_SECRET    signs the session cookie
 */

import loginHtml from "./login.html";
import loveHtml from "./love.html";

export { Room } from "./room.js";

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
  return [
    `${COOKIE}=${token}`,
    "Path=/love",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    `Max-Age=${SESSION_DAYS * 86400}`,
  ].join("; ");
}

/* ---------- login ---------- */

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
        headers: {
          location: "/love",
          "set-cookie": `${COOKIE}=; Path=/love; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
        },
      });
    }

    const session = await checkSession(request, env);

    // The page itself. No session means you get the door, not the room.
    if (path === "/love") {
      return html(session ? loveHtml : loginHtml);
    }

    if (!session) return json({ error: "Locked." }, 401);

    if (path === "/love/api/me") {
      return json({ user: { name: session.name, role: session.role } });
    }

    // Live game socket. Both players land in the same room, so they see
    // the same board. Only reachable with a valid session.
    if (path === "/love/ws") {
      if (request.headers.get("upgrade") !== "websocket") {
        return json({ error: "Expected a websocket." }, 426);
      }
      const id = env.ROOM.idFromName("us");
      const room = env.ROOM.get(id);
      const target = new URL(request.url);
      target.searchParams.set("name", session.name);
      return room.fetch(new Request(target, request));
    }

    return json({ error: "No such thing." }, 404);
  },
};
