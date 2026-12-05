import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gitAuthor } from "./identity.js";
import { FeedbackStore, IMAGES } from "./store.js";

const CLIENT = join(dirname(fileURLToPath(import.meta.url)), "../client/agent-feedback-pins.js");
export const DEFAULT_DIR = ".agent-feedback-pins";
export const DEFAULT_BASE = "/__afp";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const hostnameOf = (value) => {
  try {
    return new URL(value.includes("://") ? value : `http://${value}`).hostname;
  } catch {
    return "";
  }
};
/** Whether a page at this origin may call the API cross-origin, per the `cors` option. */
function corsAllows(cors, origin) {
  if (!cors || !origin) return false;
  if (typeof cors === "function") {
    // A check that throws (e.g. parsing "Origin: null") means "not allowed",
    // never a crashed server.
    try {
      return !!cors(origin);
    } catch {
      return false;
    }
  }
  if (Array.isArray(cors)) return cors.includes(origin);
  return LOOPBACK.has(hostnameOf(origin));
}

/**
 * A Connect-style middleware, (req, res, next), that serves the client and the feedback API
 * under `base`. Works with plain node:http, Connect, Express and Vite; anything else can call
 * it with raw Node request and response objects (it returns true when it handled the request).
 *
 * Options:
 *   dir     where feedback.jsonl, COMMENTS.md and settings.json live (default .agent-feedback-pins)
 *   shownDir  that folder as people should see it, where it differs from `dir` (a collector in a
 *           container, say). Default: `dir` as an absolute path, with ~ for the home folder.
 *   base    URL prefix (default /__afp)
 *   author  (req) => {name, email} | undefined, for apps with their own logins.
 *           Default: the git identity of whoever runs the server.
 *   cors    allow cross-origin calls (the standalone server uses this): true for pages on
 *           localhost, 127.0.0.1 or [::1] (any port), an array of exact origins, or
 *           (origin) => boolean. Never every origin: any site you visit could then read and
 *           write comments.
 *   hosts   the Host names to answer to (array), against DNS rebinding; default any. The
 *           standalone server sets loopback plus its --host.
 *
 * Writes must be sent as application/json, which a page on another origin can only do after
 * a CORS preflight, so an unrelated site can't post comments (they reach an agent as text).
 */
export function createHandler(options = {}) {
  const dir = resolve(options.dir ?? DEFAULT_DIR);
  const base = (options.base ?? DEFAULT_BASE).replace(/\/$/, "");
  const store = new FeedbackStore(dir);
  const home = homedir();
  const shownDir = options.shownDir ?? (dir === home || dir.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir);
  const shown = `${shownDir.replace(/\/$/, "")}/COMMENTS.md`;
  // The app's signed-in person, else the git identity (renamed if they set a name in settings).
  const appAuthor = async (req) => (options.author ? await options.author(req) : undefined);
  const localAuthor = () => {
    const name = store.getSettings().name;
    return name ? { ...gitAuthor(), name } : gitAuthor();
  };
  const authorOf = async (req) => (await appAuthor(req)) ?? localAuthor();

  async function handle(req, res, next) {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
      if (next) next();
      return false;
    }
    const path = url.pathname.slice(base.length);
    const send = (status, body, type = "application/json; charset=utf-8") => {
      res.statusCode = status;
      res.setHeader("content-type", type);
      res.setHeader("cache-control", "no-store");
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (options.hosts && !options.hosts.includes(hostnameOf(req.headers.host ?? ""))) {
      return send(403, { error: "unexpected Host header" }), true;
    }
    if (options.cors) {
      res.setHeader("vary", "Origin");
      if (corsAllows(options.cors, req.headers.origin)) {
        res.setHeader("access-control-allow-origin", req.headers.origin);
        res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        res.setHeader("access-control-allow-headers", "content-type, authorization");
      }
      if (req.method === "OPTIONS") return send(204, ""), true;
    }
    // A cross-site page can send text/plain without asking first; JSON needs a preflight.
    if (["POST", "PUT", "PATCH"].includes(req.method) && !/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
      return send(415, { error: "send JSON, with content-type: application/json" }), true;
    }
    try {
      if (path === "/client.js" && req.method === "GET") {
        send(200, readFileSync(CLIENT, "utf8"), "text/javascript; charset=utf-8");
      } else if (path === "/api/me" && req.method === "GET") {
        const fromApp = await appAuthor(req);
        // nameable: the name comes from git, so the settings modal may override it.
        // images: this collector stores pasted or attached images, so the client offers them.
        send(200, { author: fromApp ?? localAuthor(), file: shown, nameable: !fromApp, gitName: gitAuthor().name, images: IMAGES });
      } else if (path === "/api/settings" && req.method === "GET") {
        send(200, store.getSettings());
      } else if (path === "/api/settings" && req.method === "PUT") {
        send(200, store.setSettings(await readJson(req)));
      } else if (path === "/api/items" && req.method === "GET") {
        send(200, store.list());
      } else if (path.startsWith("/api/images/") && req.method === "GET") {
        const file = store.imagePath(decodeURIComponent(path.slice("/api/images/".length)));
        if (!file) return send(404, { error: "not found" }), true;
        const type = { ".png": "image/png", ".jpg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" }[extname(file)];
        res.statusCode = 200;
        res.setHeader("content-type", type);
        res.setHeader("x-content-type-options", "nosniff");
        res.setHeader("cache-control", "private, max-age=3600");
        res.end(readFileSync(file));
      } else if (path === "/api/items" && req.method === "POST") {
        // Room for the images too: base64 makes each about a third bigger.
        const body = await readJson(req, Math.ceil(IMAGES.max * IMAGES.maxBytes * 1.4) + 256 * 1024);
        send(200, store.add({ ...body, author: await authorOf(req) }));
      } else if (path.startsWith("/api/items/") && (req.method === "PATCH" || req.method === "DELETE")) {
        const id = decodeURIComponent(path.slice("/api/items/".length));
        const who = await authorOf(req);
        if (req.method === "PATCH") {
          const item = store.update(id, await readJson(req), who);
          item ? send(200, item) : send(404, { error: "not found" });
        } else {
          store.remove(id, who.email) ? send(200, { ok: true }) : send(404, { error: "not found" });
        }
      } else {
        send(404, { error: "not found" });
      }
    } catch (e) {
      send(e.status ?? 500, { error: e.message });
    }
    return true;
  }

  return Object.assign(handle, { store, base, dir });
}

async function readJson(req, limit = 256 * 1024) {
  if (req.body !== undefined && typeof req.body === "object") return req.body; // already parsed
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw Object.assign(new Error("invalid JSON"), { status: 400 });
  }
}

const escapeAttr = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/**
 * The <script> tag that loads the client. Options: base or src, mountBefore, mount, dockOnly, and
 * head (raw HTML to put before it, e.g. a <style> mapping --afp-* colors to the app's theme).
 */
export function scriptTag(options = {}) {
  const src = options.src ?? `${(options.base ?? DEFAULT_BASE).replace(/\/$/, "")}/client.js`;
  const attrs = [
    `src="${escapeAttr(src)}"`,
    options.mountBefore && `data-mount-before="${escapeAttr(options.mountBefore)}"`,
    options.mount && `data-mount="${escapeAttr(options.mount)}"`,
    options.dockOnly && "data-dock-only",
    "data-agent-feedback-pins",
    "defer",
  ].filter(Boolean);
  return `${options.head ?? ""}<script ${attrs.join(" ")}></script>`;
}

/** Add the client to an HTML document (before </head>, else </body>, else at the end). */
export function injectHtml(html, options = {}) {
  const tag = scriptTag(options);
  if (html.includes("data-agent-feedback-pins")) return html;
  for (const close of ["</head>", "</body>"]) {
    const i = html.lastIndexOf(close);
    if (i !== -1) return html.slice(0, i) + tag + html.slice(i);
  }
  return html + tag;
}
