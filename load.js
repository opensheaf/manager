// Reading an archive's repository, as plain functions over the GitHub API
// (no DOM), so that the tests can check them with a fake GitHub: the
// settings, the lines of the discovery document, the collections and their
// members; and waiting for the answer to a request, after which the archive
// is read again at the commit that carried it out.

import * as gh from "./github.js";
import { lines, objectPath, originatorOf, shortForms } from "./archive.js";

// What the reading needs of where the archive is: JSON(path) and TEXT(path)
// (null for no file), LIST(path) (the entries of a folder, [{ name }], [] for
// none). Over a repository, with the reading options of github.js (ref,
// fresh, fetchImpl); or over a storage of opensheaf-js (an archive on a
// WordPress site, wordpress.js).
export function repoReader(t, repo, o = {}) {
  return { json: (p) => gh.readJSON(t, repo, p, o), text: (p) => gh.readText(t, repo, p, o),
           list: (p) => gh.listDir(t, repo, p, o) };
}

export function storageReader(storage) {
  const text = async (p) => {
    const b = await storage.read(p);
    return b === null ? null : new TextDecoder().decode(b);
  };
  return { text, json: async (p) => { const x = await text(p); return x === null ? null : JSON.parse(x); },
           list: async (p) => (await storage.list(p)) || [] };
}

// Several files of the head version of a line (an entry of the discovery
// document), its inventory read once.
export async function headFiles(t, repo, line, layout, names, o = {}) {
  return headFilesWith(repoReader(t, repo, o), line, layout, names);
}

export async function headFilesWith(r, line, layout, names) {
  const dir = await objectPath(line, layout);
  const inv = await r.json(`${dir}/inventory.json`);
  if (!inv) return names.map(() => null);
  const st = inv.versions[inv.head].state;
  return Promise.all(names.map((name) => {
    const digest = Object.keys(st).find((d) => st[d].includes(name));
    return digest ? r.json(`${dir}/${inv.manifest[digest][0]}`) : null;
  }));
}

// The discovery document with its entries of objects: an archive of many
// objects lists them in pages (section 3.1), `objectPages` naming page files
// below the document in place of `objects`, each with its `objects`. The
// pages are read here, so that what follows reads `objects` as for an
// archive without pages (as opensheaf-py's listed_objects); a page that
// cannot be read, or whose path is not below the document, is left out.
export async function withPages(t, repo, disc, o = {}) {
  return withPagesWith(repoReader(t, repo, o), disc);
}

async function withPagesWith(r, disc) {
  if (!disc || typeof disc !== "object" || !Object.prototype.hasOwnProperty.call(disc, "objectPages")) return disc;
  const below = (p) => typeof p === "string" && p.endsWith(".json") && !p.startsWith("/") && !p.includes("\\") &&
    !p.split("/")[0].includes(":") && p.split("/").every((x) => x !== "" && x !== "." && x !== "..");
  const paths = Array.isArray(disc.objectPages) ? disc.objectPages.filter(below) : [];
  const pages = await Promise.all(paths.map((p) => r.json(p).catch(() => null)));
  return { ...disc, objects: pages.flatMap((p) => (p && Array.isArray(p.objects) ? p.objects : [])) };
}

// What the page shows of an archive. `o.ref`: read at that commit (after a
// request, the head that carried it out), past the browser's cache.
export async function readArchive(t, repo, o = {}) {
  const out = { meta: null, empty: false, hasWorkflow: false, settings: null, lines: [], layout: "",
                collections: [], catalogues: [], originators: new Map(), secret: null, keyLog: false,
                base: null, short: shortForms({}) };
  // an empty repository (no commit yet) is not an archive, and GitHub cannot
  // add commits to it through its API: it must be made from the template
  out.meta = await gh.api(t, `/repos/${repo}`, { fetchImpl: o.fetchImpl, fresh: o.fresh || Boolean(o.ref) });
  if (!(await gh.listDir(t, repo, "", o)).length) {
    out.empty = true;
    return out;
  }
  out.hasWorkflow = (await gh.readText(t, repo, ".github/workflows/from-request.yml", o)) !== null;
  out.secret = await gh.secretExists(t, repo, "OPENSHEAF_SIGNING_KEY", o.fetchImpl);
  await readLines(repoReader(t, repo, o), out);
  if (!out.settings) {
    out.keyLog = (await gh.readText(t, repo, "key-log/inventory.json", o)) !== null;
    out.base = await baseUrl(t, repo, o.fetchImpl);
  }
  return out;
}

// An archive read through a storage (an archive on a WordPress site): what
// readArchive gives, without what belongs to a repository (its workflows,
// secrets, Pages). An archive with no osheaf.json is `empty`.
export async function readStorage(storage) {
  const out = { meta: null, empty: false, hasWorkflow: false, settings: null, lines: [], layout: "",
                collections: [], catalogues: [], originators: new Map(), secret: null, keyLog: false,
                base: null, short: shortForms({}) };
  await readLines(storageReader(storage), out);
  if (!out.settings) out.empty = true;
  return out;
}

// The settings, the lines, the collections and the owner catalogues.
async function readLines(r, out) {
  out.settings = await r.json("osheaf.json");
  if (out.settings) {
    const disc = await withPagesWith(r, await r.json("opensheaf.json"));
    out.lines = lines(disc);
    out.short = shortForms(disc);
    out.layout = (disc && disc.storageLayout) || "";
    const labels = (await r.list("collections"))
      .filter((f) => f.name.endsWith(".yaml")).map((f) => f.name.replace(/\.yaml$/, ""));
    out.collections = (await Promise.all(labels.map(async (label) => {
      const line = out.lines.find((x) => x.label === label);
      if (!line) return null;      // a list not synced yet
      const [members, dc, genesis] = await headFilesWith(r, line, out.layout,
        ["members.json", "datacite.json", "genesis.json"]);
      const originator = originatorOf(genesis, line);
      if (originator) out.originators.set(`${line.name}:${line.owner}`, originator);
      return { label, name: line.name, owner: line.owner, originator,
               title: dc && dc.titles ? dc.titles[0].title : label,
               type: members ? members.type : "", members: (members && members.members) || [] };
    }))).filter(Boolean);
    // the owner catalogues (section 8.1), named in `owners` of the discovery
    // document, in its order; kept by the tools, not by collections/*.yaml
    const entries = disc && Array.isArray(disc.owners) ? disc.owners : [];
    out.catalogues = (await Promise.all(entries.map(async (e) => {
      const m = /^sheaf:([^:]+):([^:/]+)$/.exec((e && e.catalogue) || "");
      const line = m && out.lines.find((x) => x.name === m[1] && x.owner === m[2]);
      if (!line) return null;
      const [members, dc] = await headFilesWith(r, line, out.layout, ["members.json", "datacite.json"]);
      return { label: line.label || "", name: line.name, owner: line.owner, catalogue: true,
               title: dc && dc.titles ? dc.titles[0].title : (line.label || line.name),
               type: "owner catalogue", members: (members && members.members) || [] };
    }))).filter(Boolean);
  }
}

// Where GitHub Pages will serve the site of a repository not set up, as the
// template's setup finds it (osheaf_issue.py, default_base_url): { url, rule }.
// (a) The address of the repository's Pages site, if on; (b) if the owner's
// site OWNER.github.io has a domain of its own (its Pages' cname, or its
// file CNAME), https://DOMAIN/REPOSITORY/; (c) https://OWNER.github.io/REPOSITORY/.
// Reads this sign-in may not make are skipped.
export async function baseUrl(t, repo, fetchImpl) {
  const [owner, name] = repo.split("/");
  const user = owner.toLowerCase();
  const get = (path) => gh.api(t, path, { fetchImpl }).catch(() => null);
  const own = await get(`/repos/${repo}/pages`);
  if (own && typeof own.html_url === "string" && /^https?:\/\//.test(own.html_url)) {
    const url = own.html_url.replace(/^http:/, "https:");
    return { url: url.endsWith("/") ? url : `${url}/`, rule: "the address of the repository's GitHub Pages site" };
  }
  const path = name.toLowerCase() === `${user}.github.io` ? "" : `${name}/`;
  const site = `${owner}/${owner}.github.io`;
  let domain = ((await get(`/repos/${site}/pages`)) || {}).cname || "";
  if (!domain) {
    const file = await gh.readText(t, site, "CNAME", fetchImpl).catch(() => null);
    domain = typeof file === "string" ? file.trim().split(/\s+/)[0] || "" : "";
  }
  domain = domain.toLowerCase();
  if (/^[a-z0-9.-]+$/.test(domain) && !domain.endsWith(".github.io"))
    return { url: `https://${domain}/${path}`,
             rule: `the domain of the owner's GitHub Pages (${owner}.github.io is served at ${domain})` };
  return { url: `https://${user}.github.io/${path}`, rule: "the GitHub Pages address of the owner (no domain of its own found)" };
}

// Waits for the answer to request ID (requests/results/ID.json), read past
// the browser's cache. Once it is there, the archive is read again at the
// head of the default branch, which holds the answer and so the change it
// reports: GitHub may serve the branch's files from before the push for a
// while, never a commit's. Returns { result, archive, ref } (archive null if
// it could not be read), or null after `timeout` ms or once `stop()` says
// so. `token` is a function giving the token, renewed while waiting.
export async function awaitRequest(token, repo, id, { fetchImpl, interval = 8000, timeout = 15 * 60_000,
                                                     stop = () => false, sleep = defaultSleep, now = Date.now } = {}) {
  const started = now();
  const path = `requests/results/${id}.json`;
  while (now() - started < timeout && !stop()) {
    await sleep(interval);
    if (stop()) return null;
    let result = null;
    try { result = await gh.readJSON(await token(), repo, path, { fetchImpl, fresh: true }); }
    catch (_) { /* try again */ }
    if (!result) continue;
    const t = await token();
    let ref = "";
    try {
      const meta = await gh.api(t, `/repos/${repo}`, { fetchImpl, fresh: true });
      ref = await gh.headSha(t, repo, meta.default_branch || "main", { fetchImpl });
      // the head read may lag behind the answer just read: then wait for it
      for (let k = 0; k < 5 && !(await gh.readText(t, repo, path, { fetchImpl, ref })); k++) {
        await sleep(Math.min(interval, 2000));
        ref = await gh.headSha(t, repo, meta.default_branch || "main", { fetchImpl });
      }
    } catch (_) { ref = ""; }
    if (stop()) return null;
    let archive = null;
    try { archive = await readArchive(t, repo, ref ? { fetchImpl, ref } : { fetchImpl, fresh: true }); }
    catch (_) { /* the caller reads it again as it can */ }
    return { result, archive, ref };
  }
  return null;
}

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
