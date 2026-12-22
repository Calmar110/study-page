// One read-only Schoology check, run by .github/workflows. Reads the pages, scrambles the result into a/ g/ m/ and remembers what it saw, scrambled too.
// This repository and its logs are public: never print names, grades, ids or page text.
import {createCipheriv, createDecipheriv, hkdfSync, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {gunzipSync, gzipSync} from 'node:zlib';
import {AuthError, check, curlClient, readState} from './check.mjs';
import {build, keysOnPages} from './boys-encrypt.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const keyFrom = secret => Buffer.from(hkdfSync('sha256', secret, 'study-page', 'last check', 32));
export function lock(secret, value){
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  return Buffer.concat([iv, c.update(gzipSync(JSON.stringify(value))), c.final(), c.getAuthTag()]);
}
export function unlock(secret, buf){
  const d = createDecipheriv('aes-256-gcm', keyFrom(secret), buf.subarray(0, 12)); d.setAuthTag(buf.subarray(-16));
  return JSON.parse(gunzipSync(Buffer.concat([d.update(buf.subarray(12, -16)), d.final()])));
}
// Only this project's own messages are safe to print. Others, such as JSON errors, can quote page text.
export const safe = e => e instanceof AuthError || e?.constructor === Error ? e.message.replace(/\d{5,}/g, '#') : 'Unexpected ' + (e?.name || 'error');

// One automatic check a day: a spare start does nothing when a check worked in the last 3 hours.
export const recent = (state, now = Date.now()) => now - Date.parse(state.lastSignInAt || 0) < 3 * 36e5;

// One class grade per class per day, for the trend arrows. Same shape as the app's own history.
export function remember(old, snap){
  const h = structuredClone(old || {}), day = t => new Date(t).toDateString();
  for (const k of snap.kids) for (const c of k.courses) {
    const g = c.grade == null || c.grade === '' ? NaN : Number(c.grade); if (Number.isNaN(g)) continue;
    const arr = (h[k.id] ||= {})[c.id] ||= [], pt = {t: snap.updatedAt, g: +g.toFixed(2), p: c.period || ''};
    if (arr.length && day(arr.at(-1).t) === day(pt.t)) arr[arr.length - 1] = pt; else arr.push(pt);
    arr.splice(0, arr.length - 180);
  }
  return h;
}

export async function run({net, repo, email, password, secret}){
  const stateFile = path.join(repo, 'check', 'state.json'), lastFile = path.join(repo, 'check', 'last.bin');
  const keys = keysOnPages(repo);
  let last = null;
  // A changed secret only means that nothing is marked as new this once.
  if (fs.existsSync(lastFile)) { try { last = unlock(secret, fs.readFileSync(lastFile)); } catch {} }
  const out = await check({net, email, password, stateFile, appSource: fs.readFileSync(path.join(here, 'reader.txt'), 'utf8'), prevSnap: last && {news: last.news, kids: last.kids}, prevSeen: last?.seen});
  const history = remember(last?.history, out.snapshot);
  await build({...out.snapshot, history}, keys, repo);
  fs.writeFileSync(lastFile, lock(secret, {news: out.snapshot.news, seen: out.seen, history, kids: out.snapshot.kids.map(k => ({id: k.id, courses: k.courses.map(c => ({id: c.id, title: c.title}))}))}));
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c-')), {SCHOOLOGY_EMAIL: email, SCHOOLOGY_PASSWORD: password, REFRESH_KEY: secret} = process.env;
  try {
    for (const [n, v] of Object.entries({SCHOOLOGY_EMAIL: email, SCHOOLOGY_PASSWORD: password, REFRESH_KEY: secret})) if (!v) throw new Error(`The secret ${n} is not set. No sign-in was tried.`);
    if (process.env.EVENT === 'schedule' && recent(readState(path.join(here, 'state.json')))) console.log('Already checked.');
    else await run({net: curlClient(path.join(dir, 'cookies')), repo: path.join(here, '..'), email, password, secret});
    console.log('Finished.');
  } catch (e) { console.log(safe(e)); process.exitCode = 1; }
  finally { fs.rmSync(dir, {recursive: true, force: true}); }
}
