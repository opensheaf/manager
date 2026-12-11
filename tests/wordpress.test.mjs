// An archive on a WordPress site (wordpress.js): the site's address, the
// discovery of its REST API and of the plugin, the authorisation's address
// and its answer, the connection kept for the tab, the password's uuid and
// its revocation, and the archive read through the storage (load.js). The
// storage itself, and writing through the plugin, are tested in
// opensheaf-js (tests/wordpress.test.js) and against the plugin in
// opensheaf/wordpress.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as core from "../vendor/opensheaf-manager.js";
import { siteAddress, discover, authorizeUrl, fromReturn, keep, kept, introspect, revoke, client, APP_ID, SiteError }
  from "../wordpress.js";
import { readStorage } from "../load.js";

const SITE = "https://site.example/blog/";
const AUTHORIZE = "https://site.example/blog/wp-admin/authorize-application.php";

function index({ plugin = true, passwords = true } = {}) {
  return { namespaces: ["oembed/1.0", "wp/v2", ...(plugin ? ["opensheaf/v1"] : [])],
           authentication: passwords ? { "application-passwords": { endpoints: { authorization: AUTHORIZE } } } : [] };
}

// A site answering at /wp-json/ (pretty permalinks) or at ?rest_route=/ only.
function site({ pretty = true, ...o } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const u = new URL(url);
    const restRoot = pretty ? u.pathname === "/blog/wp-json/" : u.pathname === "/blog/" && u.searchParams.get("rest_route") === "/";
    if (restRoot) return new Response(JSON.stringify(index(o)), { status: 200 });
    const route = pretty ? u.pathname.replace("/blog/wp-json/", "") : (u.searchParams.get("rest_route") || "").slice(1);
    if (route === "wp/v2/users/me/application-passwords/introspect") {
      return init.headers && init.headers.Authorization === `Basic ${Buffer.from("manager:pw 1").toString("base64")}`
        ? new Response(JSON.stringify({ uuid: "11111111-2222-3333-4444-555555555555" }), { status: 200 })
        : new Response(JSON.stringify({ code: "rest_not_logged_in", message: "You are not currently logged in." }), { status: 401 });
    }
    if (route.startsWith("wp/v2/users/me/application-passwords/") && init.method === "DELETE") {
      return new Response(JSON.stringify({ deleted: true }), { status: 200 });
    }
    return new Response("<html>a theme's page</html>", { status: 404 });
  };
  return { fetchImpl, calls };
}

test("a site's address: https, its path kept, its REST API taken for the site", () => {
  assert.equal(siteAddress("site.example/blog"), SITE);
  assert.equal(siteAddress("https://site.example/blog//?x=1#y"), SITE);
  assert.equal(siteAddress("https://site.example/blog/wp-json/opensheaf/v1/"), SITE);
  assert.equal(siteAddress("https://site.example"), "https://site.example/");
  assert.throws(() => siteAddress("http://site.example/"), SiteError);
  assert.equal(siteAddress("http://127.0.0.1:9481"), "http://127.0.0.1:9481/");
  assert.throws(() => siteAddress("https://me:pw@site.example/"), SiteError);
  assert.throws(() => siteAddress("https://"), SiteError);
});

test("discovery: the REST API, with pretty permalinks or without; the plugin and application passwords needed", async () => {
  let s = site();
  let found = await discover("site.example/blog", { fetchImpl: s.fetchImpl });
  assert.deepEqual(found, { site: SITE, root: `${SITE}wp-json/`, api: `${SITE}wp-json/opensheaf/v1/`, authorize: AUTHORIZE });
  assert.equal(s.calls[0].init.credentials, "omit");
  s = site({ pretty: false });
  found = await discover(SITE, { fetchImpl: s.fetchImpl });
  assert.equal(found.api, `${SITE}?rest_route=/opensheaf/v1/`);
  assert.equal(core.wordpressRouteUrl(found.api, "file?path=a"), `${SITE}?rest_route=/opensheaf/v1/file&path=a`);
  await assert.rejects(discover(SITE, { fetchImpl: site({ plugin: false }).fetchImpl }), /plugin is not active/);
  await assert.rejects(discover(SITE, { fetchImpl: site({ passwords: false }).fetchImpl }), /application passwords/);
  await assert.rejects(discover(SITE, { fetchImpl: async () => new Response("no", { status: 404 }) }), /does not answer as a WordPress site/);
});

test("the authorisation: its address, and its answer taken out of this page's address", () => {
  const u = new URL(authorizeUrl({ authorize: AUTHORIZE, api: `${SITE}wp-json/opensheaf/v1/` }, "https://manager.opensheaf.org/"));
  assert.equal(u.origin + u.pathname, AUTHORIZE);
  assert.equal(u.searchParams.get("app_id"), APP_ID);
  assert.equal(u.searchParams.get("app_name"), "OpenSheaf Manager");
  // approved: through the plugin's route, which sends the answer on in the fragment
  assert.equal(u.searchParams.get("success_url"), `${SITE}wp-json/opensheaf/v1/connect?to=${encodeURIComponent("https://manager.opensheaf.org/")}`);
  assert.equal(u.searchParams.get("reject_url"), "https://manager.opensheaf.org/");
  const plain = new URL(authorizeUrl({ authorize: AUTHORIZE, api: `${SITE}?rest_route=/opensheaf/v1/` }, "https://manager.opensheaf.org/"));
  const relay = new URL(plain.searchParams.get("success_url"));
  assert.equal(relay.origin + relay.pathname, SITE);
  assert.equal(relay.searchParams.get("rest_route"), "/opensheaf/v1/connect");
  assert.equal(relay.searchParams.get("to"), "https://manager.opensheaf.org/");

  assert.equal(fromReturn("https://manager.opensheaf.org/#repo=a/b"), null);
  const back = fromReturn(`https://manager.opensheaf.org/?keep=1#site_url=${encodeURIComponent("https://site.example/blog")}` +
                          "&user_login=manager&password=abcd%20efgh");
  assert.deepEqual(back, { site: SITE, login: "manager", password: "abcd efgh", clean: "/?keep=1" });
  assert.deepEqual(fromReturn("https://manager.opensheaf.org/?success=false"), { rejected: true, clean: "/" });
  assert.deepEqual(fromReturn("https://manager.opensheaf.org/#site_url=x&user_login=manager"), { rejected: true, clean: "/" });
  // a password sent to this page's host, in the query string: not taken
  assert.deepEqual(fromReturn("https://manager.opensheaf.org/?site_url=x&user_login=manager&password=p#repo=a/b"),
                   { rejected: true, exposed: true, clean: "/#repo=a/b" });
});

test("the connection kept for the tab; the password's uuid; revoked at the end", async () => {
  const store = new Map();
  const session = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  const s = site();
  const conn = { site: SITE, api: `${SITE}wp-json/opensheaf/v1/`, login: "manager", password: "pw 1", uuid: null };
  conn.uuid = await introspect(conn, { fetchImpl: s.fetchImpl });
  assert.equal(conn.uuid, "11111111-2222-3333-4444-555555555555");
  await assert.rejects(introspect({ ...conn, password: "wrong" }, { fetchImpl: s.fetchImpl }), /refused the password/);
  keep(session, conn);
  assert.deepEqual(kept(session), conn);
  assert.equal(await revoke(conn, { fetchImpl: s.fetchImpl }), true);
  const del = s.calls.at(-1);
  assert.equal(del.url, `${SITE}wp-json/wp/v2/users/me/application-passwords/${conn.uuid}`);
  assert.equal(del.init.method, "DELETE");
  assert.equal(await revoke(conn, { fetchImpl: () => new Promise(() => {}), timeout: 10 }), false);
  assert.equal(await revoke({ ...conn, uuid: null }), false);
  keep(session, null);
  assert.equal(kept(session), null);
  assert.ok(client(conn) instanceof core.WordPress);
});

test("an archive read through a storage, as from a repository", async () => {
  // the two methods the reading uses, over a map of files
  const files = new Map();
  const m = {
    write: async (p, b) => files.set(p, b),
    read: async (p) => files.get(p) ?? null,
    list: async (p) => {
      const names = [...files.keys()].filter((k) => k.startsWith(`${p}/`)).map((k) => k.slice(p.length + 1).split("/")[0]);
      return names.length ? [...new Set(names)].sort().map((name) => ({ name })) : null;
    },
  };
  const empty = await readStorage(m);
  assert.equal(empty.empty, true);
  const OWNER = "b".repeat(51) + "q", DOC = "a".repeat(52);
  const put = (p, x) => m.write(p, new TextEncoder().encode(typeof x === "string" ? x : JSON.stringify(x)));
  await put("osheaf.json", { name: "Papers", baseUrl: SITE + "archive/", owner: OWNER });
  await put("opensheaf.json", { objects: [{ id: `sheaf:${DOC}:${OWNER}`, kind: "document", name: DOC, owner: OWNER,
                                            label: "kpz", status: "active" }] });
  const a = await readStorage(m);
  assert.equal(a.empty, false);
  assert.equal(a.settings.name, "Papers");
  assert.deepEqual(a.lines.map((x) => x.label), ["kpz"]);
  assert.equal(a.hasWorkflow, false);
});
