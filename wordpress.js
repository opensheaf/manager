// An archive on a WordPress site, kept by the OpenSheaf plugin
// (https://github.com/opensheaf/wordpress; the design is drafts/wordpress.md
// of the specification's repository). The site keeps the archive's files
// and serves them; this page carries every change out and signs it, as for
// an archive on GitHub, and writes it through the plugin's routes. The keys
// never reach the site.
//
// Connecting a site:
//
// 1. discover(): the site's REST API (its root, /wp-json/ or
//    /?rest_route=/), whether the plugin is active there (the namespace
//    opensheaf/v1), and the page where WordPress authorises applications.
// 2. authorizeUrl(): the person is sent to that page, logged in to the
//    site as the user made for the manager (the role "OpenSheaf Manager"),
//    and approves; WordPress makes an application password for this page,
//    named for it (APP_ID, which the plugin knows, keeps it to its routes),
//    and sends the login and the password to the plugin's route connect,
//    which sends them on here in the fragment of the address: never in a
//    request to this page's host, whose logs could keep them.
// 3. fromReturn(): this page takes them out of its address at once
//    (history.replaceState), so that they stay in no history and no
//    bookmark, and keeps them in this tab only (sessionStorage), as the
//    GitHub token: never in the browser's lasting storage. A password in
//    the query string (sent to this page's host) is not taken.
// 4. introspect(): the password's uuid, to revoke it at the end.
// 5. disconnect(): the password revoked at the site (application passwords
//    never expire), and forgotten here.
//
// Reading and writing go through opensheaf-js's WordPressStorage (its
// chapter 51), the mirror being the archive's own address.

import * as core from "./vendor/opensheaf-manager.js";

// The app_id the plugin keeps to its own routes (Opensheaf_Auth::MANAGER_APP_ID).
export const APP_ID = "5d1c3f8a-0b7e-4c52-9a61-0f3e2b8d4c17";
export const APP_NAME = "OpenSheaf Manager";
export const NAMESPACE = "opensheaf/v1";
const KEPT = "opensheaf-manager-wordpress";

export class SiteError extends Error {}

// A site's address as the person typed it: https only (application
// passwords need it, and the page connects over https only), no query, no
// fragment; the path kept (WordPress in a subfolder), with a final slash; an
// address of its REST API (/wp-json/...) taken for its site.
export function siteAddress(typed) {
  let s = String(typed || "").trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch (_) { throw new SiteError(`${typed} is not the address of a site`); }
  // http only on this computer, for a site tried locally (WordPress gives
  // application passwords over http only in a "local" environment)
  const local = u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  if (u.protocol !== "https:" && !local) {
    throw new SiteError("the site must be served over https (WordPress gives application passwords only there)");
  }
  if (u.username || u.password) throw new SiteError("the address of the site holds no login");
  // the address of the REST API (as the plugin's settings page gives it) names its site
  const path = u.pathname.replace(/\/wp-json(\/.*)?$/, "/").replace(/\/*$/, "/");
  return `${u.origin}${path}`;
}

// The REST API's root: /wp-json/ with pretty permalinks, else ?rest_route=/.
// Each is asked for its index, which names the namespaces and, under
// authentication, the page that authorises applications.
export async function discover(typed, { fetchImpl = globalThis.fetch && globalThis.fetch.bind(globalThis) } = {}) {
  const site = siteAddress(typed);
  let index = null, root = null;
  for (const candidate of [`${site}wp-json/`, `${site}?rest_route=/`]) {
    try {
      const r = await fetchImpl(candidate, { credentials: "omit", cache: "no-store" });
      if (!r.ok) continue;
      const data = await r.json();
      if (data && Array.isArray(data.namespaces)) { index = data; root = candidate; break; }
    } catch (_) { /* the next form, or none */ }
  }
  if (!index) throw new SiteError(`${site} does not answer as a WordPress site (its REST API cannot be read)`);
  if (!index.namespaces.includes(NAMESPACE)) {
    throw new SiteError(`the OpenSheaf plugin is not active on ${site}: install and activate it there first`);
  }
  const authorize = index.authentication && index.authentication["application-passwords"] &&
    index.authentication["application-passwords"].endpoints && index.authentication["application-passwords"].endpoints.authorization;
  if (typeof authorize !== "string" || !(authorize.startsWith("https://") || authorize.startsWith(site.slice(0, site.indexOf("/", 8))))) {
    throw new SiteError(`${site} does not offer application passwords (they need https, and some security plugins turn them off)`);
  }
  return { site, root, api: `${root}${NAMESPACE}/`, authorize };
}

// The page that authorises this page. Approved, WordPress goes to the
// plugin's route connect, which comes back to RETURNTO with the answer in
// the fragment; refused, it comes back to RETURNTO itself (nothing secret).
export function authorizeUrl(found, returnTo) {
  const relay = new URL(core.wordpressRouteUrl(found.api, "connect"));
  relay.searchParams.set("to", returnTo);
  const u = new URL(found.authorize);
  u.searchParams.set("app_name", APP_NAME);
  u.searchParams.set("app_id", APP_ID);
  u.searchParams.set("success_url", relay.toString());
  u.searchParams.set("reject_url", returnTo);
  return u.toString();
}

// The answer of the authorisation, in this page's address: { site, login,
// password } (approved, from the fragment), { rejected: true } (refused, or
// a password in the query string, which went to this page's host and is
// not taken: exposed is then true), or null (not an answer). CLEAN is the
// address without the answer.
export function fromReturn(href) {
  const u = new URL(href);
  const p = u.searchParams;
  const h = new URLSearchParams(u.hash.slice(1));
  const names = ["site_url", "user_login", "password", "success"];
  const inQuery = names.some((n) => p.has(n)), inHash = ["user_login", "password"].some((n) => h.has(n));
  if (!inQuery && !inHash) return null;
  const exposed = p.has("password");
  for (const n of names) p.delete(n);
  const clean = u.pathname + (p.toString() ? `?${p}` : "") + (inHash ? "" : u.hash);
  const site = h.get("site_url"), login = h.get("user_login"), password = h.get("password");
  if (exposed) return { rejected: true, exposed: true, clean };
  if (!inHash || !password || !login) return { rejected: true, clean };
  return { site: site ? siteAddress(site) : null, login, password, clean };
}

// The connection kept in this tab: { site, api, login, password, uuid }.
export function keep(store, conn) {
  try {
    if (conn) store.setItem(KEPT, JSON.stringify(conn)); else store.removeItem(KEPT);
  } catch (_) { /* the page works without storage, for this page's life */ }
}

export function kept(store) {
  try { return JSON.parse(store.getItem(KEPT) || "null"); } catch (_) { return null; }
}

// The plugin's routes for the opensheaf-js core.
export function client(conn, fetchImpl = globalThis.fetch && globalThis.fetch.bind(globalThis)) {
  return new core.WordPress({ api: conn.api, login: conn.login, password: conn.password, fetch: fetchImpl });
}

// A route of WordPress's own (the users' application passwords), relative to the REST root.
function wpRoute(conn, route) {
  const root = conn.api.slice(0, conn.api.length - `${NAMESPACE}/`.length);
  return core.wordpressRouteUrl(root, route);
}

function basic(conn) {
  const bytes = new TextEncoder().encode(`${conn.login}:${conn.password}`);
  return { Authorization: `Basic ${btoa(String.fromCharCode(...bytes))}` };
}

// The uuid of the password this page holds, and the user's roles: the
// plugin's routes answer that user, and the archive (GET archive) whether it
// can be read.
export async function introspect(conn, { fetchImpl = globalThis.fetch && globalThis.fetch.bind(globalThis) } = {}) {
  const r = await fetchImpl(wpRoute(conn, "wp/v2/users/me/application-passwords/introspect"),
                            { headers: basic(conn), credentials: "omit", cache: "no-store" });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new SiteError(`the site refused the password (${(data && data.message) || r.status})`);
  return data.uuid;
}

// Revoked at the site, then forgotten whatever the site answers: a site that
// does not answer leaves a password the person removes in their profile there.
export async function revoke(conn, { fetchImpl = globalThis.fetch && globalThis.fetch.bind(globalThis), timeout = 4000 } = {}) {
  if (!conn || !conn.uuid) return false;
  const done = fetchImpl(wpRoute(conn, `wp/v2/users/me/application-passwords/${conn.uuid}`),
                         { method: "DELETE", headers: basic(conn), credentials: "omit", cache: "no-store" })
    .then((r) => r.ok).catch(() => false);
  return Promise.race([done, new Promise((resolve) => setTimeout(() => resolve(false), timeout))]);
}

// The archive's settings and discovery document, read through the storage,
// as load.js reads them from a repository.
export async function open(conn, { cache = new Map(), fetchImpl } = {}) {
  return core.WordPressStorage.open(client(conn, fetchImpl), { cache });
}
