/**
 * Cloudflare Email Routing + API proxy + FAST auth
 *
 * Variables:
 *   GAS_WEBAPP_URL   = Apps Script /exec
 *   ALLOWED_ORIGIN   = https://clientdomain.com
 *   FORWARD_TO       = optional Gmail (verified destination)
 *   UNLOCK_PASSWORD  = bootstrap unlock (e.g. grashiex123)
 *   OWNER_PIN        = bootstrap owner PIN (e.g. grashiex-owner)
 *
 * Optional KV binding name: AUTH_KV (best persistence)
 * Without KV, auth hashes use Cache API (still fast).
 */

const AUTH_CACHE = "https://webmail-auth.internal";

export default {
  async email(message, env) {
    const gasUrl = env.GAS_WEBAPP_URL;
    if (!gasUrl) {
      message.setReject("GAS_WEBAPP_URL not configured");
      return;
    }

    const forwardTo = String(env.FORWARD_TO || "").trim();
    if (forwardTo) {
      try {
        await message.forward(forwardTo);
      } catch (err) {
        console.log("FORWARD_TO failed:", String(err));
      }
    }

    const text = await new Response(message.raw).text();
    const from = message.from || "";
    const to = message.to || "";
    const subject = message.headers.get("subject") || "(no subject)";
    const date = message.headers.get("date") || new Date().toISOString();

    const payload = {
      action: "ingest",
      id: crypto.randomUUID(),
      to,
      from,
      subject,
      date: new Date(date).toISOString(),
      bodyText: extractText_(text),
      bodyHtml: extractHtml_(text),
    };

    const res = await fetch(gasUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      message.setReject("Upstream ingest failed: " + res.status);
    }
  },

  async fetch(request, env) {
    const cors = corsHeaders_(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const gasUrl = env.GAS_WEBAPP_URL;
    if (!gasUrl) {
      return json_({ ok: false, error: "Not configured" }, 500, cors);
    }

    try {
      if (request.method === "GET") {
        const incoming = new URL(request.url);
        const action = (incoming.searchParams.get("action") || "list").toLowerCase();

        if (action === "ping" || action === "version") {
          return json_(
            {
              ok: true,
              worker: true,
              auth: "worker-fast",
              codeVersion: "worker-auth-v1",
            },
            200,
            cors
          );
        }

        // Fast auth via GET too (optional)
        if (action === "auth") {
          const result = await authUnlock_(env, {
            password: incoming.searchParams.get("password") || "",
            bootstrap:
              incoming.searchParams.get("bootstrap") ||
              env.UNLOCK_PASSWORD ||
              "",
          });
          return json_(result, result.ok ? 200 : 401, cors);
        }

        const target = new URL(gasUrl);
        incoming.searchParams.forEach((v, k) => target.searchParams.set(k, v));
        if (!target.searchParams.has("action")) {
          target.searchParams.set("action", "list");
        }

        const res = await fetch(target.toString(), {
          method: "GET",
          signal: AbortSignal.timeout(55000),
        });
        const text = await res.text();
        let payload = text;
        try {
          const parsed = JSON.parse(text);
          parsed.sessionEpoch = await getEpoch_(env);
          payload = JSON.stringify(parsed);
        } catch (_) {
          /* keep raw */
        }
        return new Response(payload, {
          status: res.status,
          headers: {
            ...cors,
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }

      if (request.method === "POST") {
        const body = await request.text();
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch (_) {
          parsed = {};
        }
        const action = String(parsed.action || "").toLowerCase();

        // Fast path — never wait for Apps Script
        if (action === "auth" || action === "login" || action === "verify") {
          const result = await authUnlock_(env, parsed);
          return json_(result, result.ok ? 200 : 401, cors);
        }
        if (action === "setpassword" || action === "changepassword") {
          const result = await setUnlockPassword_(env, parsed);
          return json_(result, result.ok ? 200 : 400, cors);
        }

        const target = new URL(gasUrl);
        if (parsed.action) target.searchParams.set("action", String(parsed.action));
        const res = await fetch(target.toString(), {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body,
          signal: AbortSignal.timeout(55000),
        });
        const text = await res.text();
        return new Response(text, {
          status: res.status,
          headers: {
            ...cors,
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }

      return json_({ ok: false, error: "Method not allowed" }, 405, cors);
    } catch (err) {
      const msg = String(err);
      const timedOut = /abort|timeout/i.test(msg);
      return json_(
        {
          ok: false,
          error: timedOut
            ? "Server timeout — try again"
            : msg,
        },
        502,
        cors
      );
    }
  },
};

// ─── Fast auth (Worker) ───────────────────────────────────

async function sha256Hex_(text) {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(String(text || ""))
  );
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function storageGet_(env, key) {
  if (env.AUTH_KV) {
    return env.AUTH_KV.get(key);
  }
  const hit = await caches.default.match(new Request(`${AUTH_CACHE}/${key}`));
  return hit ? hit.text() : null;
}

async function storagePut_(env, key, value) {
  if (env.AUTH_KV) {
    await env.AUTH_KV.put(key, value);
    return;
  }
  await caches.default.put(
    new Request(`${AUTH_CACHE}/${key}`),
    new Response(value, {
      headers: { "Cache-Control": "public, max-age=31536000" },
    })
  );
}

async function getEpoch_(env) {
  return (await storageGet_(env, "session_epoch")) || "0";
}

async function bumpEpoch_(env) {
  const v = String(Date.now());
  await storagePut_(env, "session_epoch", v);
  return v;
}

async function gasPost_(env, payload) {
  const gasUrl = env.GAS_WEBAPP_URL;
  if (!gasUrl) return null;
  try {
    const res = await fetch(gasUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    return await res.json();
  } catch (err) {
    console.log("GAS auth sync failed:", String(err));
    return null;
  }
}

async function authUnlock_(env, p) {
  const typed = String(p.password || "");
  const password = typed.trim();
  const envPassword = String(env.UNLOCK_PASSWORD || "").trim();
  const bootstrap = String(p.bootstrap || "").trim();
  if (!password) return { ok: false, error: "Missing password" };

  const stored = String((await storageGet_(env, "unlock_hash")) || "").trim();
  const typedHash = await sha256Hex_(password);
  const rawHash = typed === password ? typedHash : await sha256Hex_(typed);

  if (stored && (typedHash === stored || rawHash === stored)) {
    return { ok: true, auth: "worker", sessionEpoch: await getEpoch_(env) };
  }

  // Worker variable is the recovery password. Trim so a pasted newline still matches.
  if (envPassword && (password === envPassword || typed.trim() === envPassword)) {
    await storagePut_(env, "unlock_hash", typedHash);
    const epoch = stored ? await getEpoch_(env) : await bumpEpoch_(env);
    return { ok: true, auth: "worker", sessionEpoch: epoch };
  }

  if (!stored && bootstrap && password === bootstrap) {
    await storagePut_(env, "unlock_hash", typedHash);
    const epoch = await bumpEpoch_(env);
    return { ok: true, auth: "worker", initialized: true, sessionEpoch: epoch };
  }

  // Cache API is per-location. A password saved in Apps Script still counts.
  const gas = await gasPost_(env, {
    action: "auth",
    password,
    bootstrap: bootstrap || envPassword,
  });
  if (gas && gas.ok) {
    await storagePut_(env, "unlock_hash", typedHash);
    if (gas.sessionEpoch != null) {
      await storagePut_(env, "session_epoch", String(gas.sessionEpoch));
    }
    return {
      ok: true,
      auth: "worker",
      sessionEpoch: gas.sessionEpoch || (await getEpoch_(env)),
    };
  }

  return { ok: false, error: "Invalid password" };
}

async function ownerPinOk_(env, p) {
  const pin = String(p.ownerPin || "").trim();
  const fromConfig = String(p.ownerBootstrap || "").trim();
  const fromEnv = String(env.OWNER_PIN || "").trim();
  if (!pin) return { ok: false, error: "Owner PIN required" };

  if ((fromEnv && pin === fromEnv) || (fromConfig && pin === fromConfig)) {
    await storagePut_(env, "owner_hash", await sha256Hex_(pin));
    return { ok: true };
  }

  const ownerHash = String((await storageGet_(env, "owner_hash")) || "").trim();
  if (ownerHash && (await sha256Hex_(pin)) === ownerHash) return { ok: true };
  return { ok: false, error: "Owner PIN incorrect" };
}

async function setUnlockPassword_(env, p) {
  const next = String(p.newPassword || "").trim();
  if (next.length < 4) {
    return { ok: false, error: "Password must be at least 4 characters" };
  }

  const pinCheck = await ownerPinOk_(env, p);
  if (!pinCheck.ok) return pinCheck;

  await storagePut_(env, "unlock_hash", await sha256Hex_(next));
  await storagePut_(env, "unlock_hint_updated", new Date().toISOString());
  const epoch = await bumpEpoch_(env);

  await gasPost_(env, {
    action: "setPassword",
    ownerPin: String(p.ownerPin || "").trim(),
    ownerBootstrap: String(p.ownerBootstrap || env.OWNER_PIN || "").trim(),
    newPassword: next,
  });

  return { ok: true, auth: "worker", sessionEpoch: epoch };
}

function corsHeaders_(request, env) {
  const reqOrigin = request.headers.get("Origin") || "";
  const allowed = String(env.ALLOWED_ORIGIN || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  let origin = "*";
  if (allowed.length) {
    origin = allowed.includes(reqOrigin) ? reqOrigin : allowed[0];
  } else if (reqOrigin) {
    origin = reqOrigin;
  }

  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json_(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {
      ...cors,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function looksQuotedPrintable_(s) {
  const text = String(s || "");
  if (/=\r?\n/.test(text)) return true;
  if ((text.match(/=3D/gi) || []).length >= 2) return true;
  if ((text.match(/=20/gi) || []).length >= 4) return true;
  return (text.match(/=[0-9A-Fa-f]{2}/g) || []).length >= 8;
}

function decodeQuoted_(s) {
  const unfolded = String(s || "")
    .replace(/=\r\n/g, "")
    .replace(/=\n/g, "")
    .replace(/=\r/g, "");
  const bytes = [];
  for (let i = 0; i < unfolded.length; ) {
    if (
      unfolded[i] === "=" &&
      /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))
    ) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 3;
    } else {
      const code = unfolded.charCodeAt(i);
      if (code < 128) bytes.push(code);
      else {
        const utf8 = new TextEncoder().encode(unfolded[i]);
        for (let b = 0; b < utf8.length; b++) bytes.push(utf8[b]);
      }
      i += 1;
    }
  }
  try {
    return new TextDecoder("utf-8").decode(Uint8Array.from(bytes));
  } catch {
    return unfolded;
  }
}

function decodeBase64_(s) {
  const clean = String(s || "").replace(/\s+/g, "");
  if (!clean) return "";
  const bin = atob(clean);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder("utf-8").decode(bytes);
}

function headerValue_(headers, name) {
  const re = new RegExp("^" + name + ":\\s*([\\s\\S]*?)(?=\\r?\\n\\S|$)", "im");
  const m = String(headers || "").match(re);
  if (!m) return "";
  return m[1].replace(/\r?\n[ \t]+/g, " ").trim();
}

function splitHeadersBody_(raw) {
  const m = String(raw || "").match(/^([\s\S]*?)\r?\n\r?\n([\s\S]*)$/);
  if (!m) return { headers: "", body: String(raw || "") };
  return { headers: m[1], body: m[2] };
}

function decodeTransfer_(body, encoding) {
  const enc = String(encoding || "").toLowerCase();
  if (enc.includes("base64")) {
    try {
      return decodeBase64_(body);
    } catch {
      return String(body || "");
    }
  }
  if (enc.includes("quoted-printable") || looksQuotedPrintable_(body)) {
    return decodeQuoted_(body);
  }
  return String(body || "");
}

function collectMime_(raw, out) {
  const { headers, body } = splitHeadersBody_(raw);
  const type = headerValue_(headers, "Content-Type");
  const encoding = headerValue_(headers, "Content-Transfer-Encoding");
  const boundaryMatch = type.match(/boundary\s*=\s*"?([^";]+)"?/i);
  if (boundaryMatch) {
    const boundary = boundaryMatch[1].trim();
    const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const parts = body.split(new RegExp("--" + escaped));
    for (const part of parts) {
      const chunk = part.replace(/^\r?\n/, "").replace(/\r?\n?--\s*$/, "");
      if (!chunk.trim() || chunk.trim() === "--") continue;
      collectMime_(chunk, out);
    }
    return;
  }
  const decoded = decodeTransfer_(body, encoding).trim();
  if (/text\/html/i.test(type)) {
    if (!out.html) out.html = decoded;
  } else if (/text\/plain/i.test(type)) {
    if (!out.text) out.text = decoded;
  } else if (!type && !out.text) {
    out.text = decoded.slice(0, 50000);
  }
}

function extractText_(raw) {
  const out = {};
  collectMime_(raw, out);
  if (out.text) return out.text.slice(0, 50000);
  const { body } = splitHeadersBody_(raw);
  return decodeTransfer_(body, "").slice(0, 50000);
}

function extractHtml_(raw) {
  const out = {};
  collectMime_(raw, out);
  return (out.html || "").slice(0, 50000);
}
