// Gradebook cloud checker: signs in to Schoology once, reads both sons' pages, writes new snapshot files.
// READ-ONLY: every request is a GET, except the single sign-in form post in signIn().
// It never prints grades, names or credentials. The email and password come from the Gradebook cloud
// environment's variables (SCHOOLOGY_EMAIL, SCHOOLOGY_PASSWORD) and go to curl on stdin, never on a command line.
//
// Usage: node check.mjs --app <index.html> --state <state.json> --snapshot <in.json> --seen <in.json> --out <dir>
//        node check.mjs --probe     (loads the sign-in page only; no credentials involved)
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {JSDOM} from 'jsdom';

process.env.TZ = 'America/New_York'; // Schoology prints local school times with no zone
export const HOST = 'app.schoology.com';
const DAY = 864e5;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const sleep = ms => new Promise(r => setTimeout(r, ms));
export class AuthError extends Error {}

const {DOMParser} = new JSDOM('').window;
const html = s => new DOMParser().parseFromString(s, 'text/html');
const isLoginPage = r => /\/login(\?|$)/.test(r.url) || /id=["']s-user-login-form["']/.test(r.body);

/* ---------- network ---------- */
export function curlClient(jar){
  const run = (url, extra = []) => {
    const q = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"';
    const cfg = [`url = ${q(url)}`, `cookie-jar = ${q(jar)}`, `cookie = ${q(jar)}`, `user-agent = ${q(UA)}`, 'location',
      'proto-redir = "=https"', ...extra.map(d => `data-urlencode = ${q(d)}`), 'silent', 'show-error', 'compressed', 'max-time = 45',
      'write-out = "\\n%{http_code} %{url_effective}"'].join('\n') + '\n';
    const r = spawnSync('curl', ['--config', '-'], {input: cfg, encoding: 'utf8', maxBuffer: 64e6});
    if (r.status !== 0) throw new Error('Could not reach Schoology (curl exit ' + r.status + ').');
    const nl = r.stdout.lastIndexOf('\n'), [status, u] = r.stdout.slice(nl + 1).split(' ');
    return {status: +status, url: u, body: r.stdout.slice(0, nl)};
  };
  return {get: p => run('https://' + HOST + p), postLogin: fields => run('https://' + HOST + '/login?destination=parent%2Fhome', fields)};
}

function inputValue(src, name){
  const tag = src.match(new RegExp(`<input[^>]*name=["']${name}["'][^>]*>`, 'i'))?.[0];
  return tag?.match(/value=["']([^"']*)["']/i)?.[1] ?? null;
}

/* ---------- one-try sign-in with a brake ---------- */
export const readState = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw new Error('The state file is unreadable, so sign-in is off until it is checked.'); } };
const writeState = (f, s) => fs.writeFileSync(f, JSON.stringify(s, null, 2) + '\n');

export function signIn(net, email, password, stateFile){
  const st = readState(stateFile);
  if (st.paused) throw new AuthError('Paused: ' + st.paused);
  const page = net.get('/login');
  const fb = inputValue(page.body, 'form_build_id');
  if (page.status !== 200 || !fb) throw new Error(`The sign-in page was not as expected (HTTP ${page.status}). No sign-in was tried.`);
  // The brake goes on BEFORE the attempt and comes off only after success, so a crash can't lead to repeated tries.
  writeState(stateFile, {...st, paused: 'a sign-in was tried and did not finish', attemptAt: new Date().toISOString()});
  const r = net.postLogin(['mail=' + email, 'pass=' + password, 'school=', 'school_nid=', 'form_build_id=' + fb, 'form_id=s_user_login_form', 'op=Log in']);
  if (r.status !== 200 || isLoginPage(r)) {
    writeState(stateFile, {...st, paused: `Schoology did not accept the sign-in (HTTP ${r.status})`, attemptAt: new Date().toISOString()});
    throw new AuthError('Schoology did not accept the sign-in. Checks are paused; do not retry.');
  }
  writeState(stateFile, {lastSignInAt: new Date().toISOString()});
}

export function reader(net){
  return async function get(p, tries = 0){
    const r = net.get(p);
    if (isLoginPage(r)) throw new AuthError('Schoology ended the session during the check.');
    if ((r.status === 429 || r.status >= 500) && tries < 2) { await sleep(2000 * (tries + 1)); return get(p, tries + 1); }
    if (r.status < 200 || r.status >= 300) throw new Error(`Schoology answered ${r.status} for ${p.split('?')[0]}.`);
    await sleep(150);
    return r.body;
  };
}

/* ---------- page reading: the app's own code, so the two can't drift apart ---------- */
export function appReader(appSource, get){
  const cut = (a, b) => { const i = appSource.indexOf(a), j = appSource.indexOf(b, i); if (i < 0 || j < 0) throw new Error('Gradebook\'s page-reading code moved: ' + a); return appSource.slice(i, j); };
  const code = cut('/* ---------- read both sons\' pages ---------- */', '/* ---------- compare with the last check');
  const label = cut('function dayLabel(', '\n}\n') + '\n}\n';
  return new Function('get', 'html', 'host', 'AuthError', 'DAY', `const sod = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };\n${label}\n${code}\nreturn {fetchAll, dayLabel, readClass, readHomeFeed, CLASS_VER, ReadStopped};`)(get, html, HOST, AuthError, DAY);
}

/* ---------- compare with the last check (same rules as the app) ---------- */
export function merge(kidsRaw, prevSnap, prevSeen, dayLabel, now = Date.now()){
  const seen = {}, fresh = [];
  for (const k of kidsRaw) {
    const p = prevSeen?.[k.id];
    seen[k.id] = {a: k._assign.map(a => a.id), g: Object.fromEntries(Object.entries(k._grades).map(([id, v]) => [id, v.g]))};
    if (p) {
      const known = new Set(p.a || []);
      for (const a of k._assign) if (!known.has(a.id)) fresh.push({id: 'a' + a.id + now, kid: k.id, first: k.first, kind: 'assignment', title: a.title, course: a.course, detail: a.due ? 'Due ' + dayLabel(a.due) : '', at: now});
      for (const [id, v] of Object.entries(k._grades)) if ((p.g || {})[id] !== v.g) fresh.push({id: 'g' + id + now, kid: k.id, first: k.first, kind: 'grade', title: v.title, course: v.course, detail: v.max && !isNaN(+v.g) ? `${+(+v.g).toFixed(2)}/${v.max}` : v.g, at: now});
    }
    delete k._assign; delete k._grades;
  }
  const news = (prevSnap?.news || []).filter(n => n.at > now - 14 * DAY);
  return {snapshot: {updatedAt: now, kids: kidsRaw, news: [...fresh, ...news].slice(0, 150)}, seen, fresh: fresh.length};
}

/* Refuse to replace good data with a suspiciously empty read. */
export function sane(kids, prevSnap){
  if (!kids.length) throw new Error('No children were found, so nothing was saved.');
  for (const old of prevSnap?.kids || []) {
    const k = kids.find(x => x.id === old.id);
    if (!k) throw new Error('One child was missing from this read, so nothing was saved.');
    if ((old.courses || []).length && !k.courses.length) throw new Error('A child\'s classes came back empty, so nothing was saved.');
  }
}

export async function check({net, appSource, email, password, stateFile, prevSnap, prevSeen}){
  signIn(net, email, password, stateFile);
  const app = appReader(appSource, reader(net));
  const kids = await app.fetchAll(() => {});
  sane(kids, prevSnap);
  return merge(kids, prevSnap, prevSeen, app.dayLabel);
}

/* ---------- command line ---------- */
async function main(){
  const a = process.argv.slice(2), arg = n => { const i = a.indexOf('--' + n); return i < 0 ? null : a[i + 1]; };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-'));
  const net = curlClient(path.join(dir, 'cookies'));
  try {
    if (a.includes('--probe')) {
      const r = net.get('/login');
      const names = [...html(r.body).querySelectorAll('#s-user-login-form input')].map(i => i.name + ':' + i.type);
      console.log(JSON.stringify({status: r.status, url: r.url, hasForm: !!inputValue(r.body, 'form_build_id'), fields: names, captcha: /captcha/i.test(r.body), bytes: r.body.length}, null, 1));
      return;
    }
    const email = process.env.SCHOOLOGY_EMAIL, password = process.env.SCHOOLOGY_PASSWORD;
    if (!email || !password) throw new Error(`${email ? 'SCHOOLOGY_PASSWORD' : 'SCHOOLOGY_EMAIL'} is not set in the cloud environment. No sign-in was tried.`);
    const load = f => { if (!f || !fs.existsSync(f)) return null; const j = JSON.parse(fs.readFileSync(f, 'utf8')); return j.data ?? j; };
    const out = await check({net, email, password, appSource: fs.readFileSync(arg('app'), 'utf8'), stateFile: arg('state'), prevSnap: load(arg('snapshot')), prevSeen: load(arg('seen'))});
    fs.mkdirSync(arg('out'), {recursive: true});
    fs.writeFileSync(path.join(arg('out'), 'snapshot.json'), JSON.stringify(out.snapshot));
    fs.writeFileSync(path.join(arg('out'), 'seen.json'), JSON.stringify(out.seen));
    console.log(JSON.stringify({ok: true, children: out.snapshot.kids.length, classes: out.snapshot.kids.map(k => k.courses.length), newItems: out.fresh}));
  } catch (e) {
    console.log(JSON.stringify({ok: false, signInProblem: e instanceof AuthError, error: e.message}));
    process.exitCode = 1;
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await main();
