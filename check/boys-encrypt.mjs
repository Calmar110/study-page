// Writes one scrambled grades file per passcode page. a/ and g/ hold ONE child each, m/ holds both. This file is public: no names in it.
// m/ is optional: without a passcode for it, nothing is written there.
// No passcode ever reaches this script. A private setup page turns each passcode into a key pair in the owner's browser: the public half (used here)
// can only scramble; the private half is itself scrambled with the passcode and is passed along for the page to open.
// Usage: node boys-encrypt.mjs --snapshot <snapshot.json> --keys <setup document json> --out <site folder>
import {webcrypto as wc} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {gzipSync} from 'node:zlib';
import {pathToFileURL} from 'node:url';

export const REPO = 'Calmar110/study-page';
export const SLOTS = [{dir: 'a', nth: 0}, {dir: 'g', nth: 1}];
export const BOTH = {dir: 'm'};
const b64 = u => Buffer.from(u).toString('base64');

// Same sealing as the setup page: one-time P-256 key -> HKDF -> AES-GCM.
export async function seal(pub, text, use){
  const to = await wc.subtle.importKey('raw', Buffer.from(pub, 'base64'), {name: 'ECDH', namedCurve: 'P-256'}, false, []);
  const one = await wc.subtle.generateKey({name: 'ECDH', namedCurve: 'P-256'}, true, ['deriveBits']);
  const bits = await wc.subtle.deriveBits({name: 'ECDH', public: to}, one.privateKey, 256);
  const key = await wc.subtle.deriveKey({name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: new TextEncoder().encode('gradebook ' + use)}, await wc.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']), {name: 'AES-GCM', length: 256}, false, ['encrypt']);
  const iv = wc.getRandomValues(new Uint8Array(12));
  return {from: b64(await wc.subtle.exportKey('raw', one.publicKey)), iv: b64(iv), ct: b64(await wc.subtle.encrypt({name: 'AES-GCM', iv}, key, typeof text === 'string' ? new TextEncoder().encode(text) : text))};
}
// Children go by Schoology number, lowest first. With any other count than two, whose page is whose is not certain, so nothing is written.
export function inOrder(snap){
  if (snap.kids.length !== 2 || new Set(snap.kids.map(k => k.id)).size !== 2) throw new Error(`Expected exactly two children, found ${snap.kids.length}. Nothing was written.`);
  return [...snap.kids].sort((x, y) => String(x.id).localeCompare(String(y.id), 'en', {numeric: true}));
}
export function forOne(snap, slot){
  const kid = inOrder(snap)[slot.nth];
  return {updatedAt: snap.updatedAt, colour: slot.nth, kids: [kid], news: (snap.news || []).filter(n => n.kid === kid.id), history: snap.history?.[kid.id] ? {[kid.id]: snap.history[kid.id]} : {}};
}
export function forBoth(snap){ return {updatedAt: snap.updatedAt, kids: inOrder(snap), news: snap.news || [], history: snap.history || {}}; }
export async function build(snap, keys, out){
  for (const s of SLOTS) if (!keys?.[s.dir]?.pub || !keys[s.dir].priv?.ct) throw new Error('The setup page has no passcode saved for page ' + s.dir + '. Nothing was written.');
  const slots = keys.m?.pub && keys.m.priv?.ct ? [...SLOTS, BOTH] : SLOTS;
  if (new Set(slots.map(s => keys[s.dir].pub)).size !== slots.length) throw new Error('Two pages have the same key. Nothing was written.');
  const files = [];
  for (const s of slots) { const k = keys[s.dir]; files.push([s.dir, {v: 2, repo: REPO, pub: k.pub, priv: k.priv, refresh: k.refresh || null, names: k.names || null, z: 1, grades: await seal(k.pub, gzipSync(JSON.stringify(s === BOTH ? forBoth(snap) : forOne(snap, s))), 'grades')}]); }
  for (const [d, f] of files) { fs.mkdirSync(path.join(out, d), {recursive: true}); fs.writeFileSync(path.join(out, d, 'grades.json'), JSON.stringify(f)); }
  return files.length;
}
// The keys already on the pages: a public key, plus a private key and token that only the passcode opens. A normal check needs nothing else.
export function keysOnPages(repo){
  const keys = {};
  for (const {dir} of [...SLOTS, BOTH]) { const f = path.join(repo, dir, 'grades.json'); if (fs.existsSync(f)) { const {pub, priv, refresh, names} = JSON.parse(fs.readFileSync(f, 'utf8')); keys[dir] = {pub, priv, refresh, ...(names && {names})}; } }
  return keys;
}
// Teachers' names, scrambled for each page and carried along by every later check. names = {class id: name}; each boy's page gets only his classes.
export async function putNames(names, snap, repo){
  const kids = inOrder(snap), only = ks => Object.fromEntries(ks.flatMap(k => k.courses).filter(c => names[c.id]).map(c => [c.id, names[c.id]]));
  let n = 0;
  for (const s of [...SLOTS, BOTH]) {
    const f = path.join(repo, s.dir, 'grades.json'); if (!fs.existsSync(f)) continue;
    const page = JSON.parse(fs.readFileSync(f, 'utf8'));
    page.names = await seal(page.pub, JSON.stringify(only(s === BOTH ? kids : [kids[s.nth]])), 'names');
    fs.writeFileSync(f, JSON.stringify(page)); n++;
  }
  return n;
}
// Class pages (folders, links, directions, posts), scrambled into each page's classes.json. docs = {'class-<id>': …, 'school-<child>': …}; each boy's page gets only his own.
// A page is written only when every one of its classes has been read, so a half-finished read never hides what was there.
export async function putClasses(docs, snap, repo){
  const kids = inOrder(snap); let n = 0;
  for (const s of [...SLOTS, BOTH]) {
    const f = path.join(repo, s.dir, 'grades.json'); if (!fs.existsSync(f)) continue;
    const {pub} = JSON.parse(fs.readFileSync(f, 'utf8')), mine = s === BOTH ? kids : [kids[s.nth]], ids = mine.flatMap(k => k.courses.map(c => 'class-' + c.id));
    if (!ids.length || ids.some(i => !docs[i])) continue;
    const own = Object.fromEntries([...ids, ...mine.map(k => 'school-' + k.id)].filter(i => docs[i]).map(i => [i, docs[i]]));
    fs.writeFileSync(path.join(repo, s.dir, 'classes.json'), JSON.stringify({v: 1, pub, box: await seal(pub, gzipSync(JSON.stringify(own)), 'classes')})); n++;
  }
  return n;
}
// Accepts a plain JSON file or a saved db_get answer (one JSON object per line, the document in "data").
export function readDoc(f){
  const t = fs.readFileSync(f, 'utf8');
  try { const j = JSON.parse(t); return j.data ?? j; } catch {}
  for (const l of t.split('\n')) { try { const j = JSON.parse(l); if (j.data) return j.data; } catch {} }
  throw new Error('Could not read ' + path.basename(f));
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const arg = n => { const i = process.argv.indexOf('--' + n); return i < 0 ? null : process.argv[i + 1]; };
  try { console.log(JSON.stringify({ok: true, pages: await build(readDoc(arg('snapshot')), readDoc(arg('keys')), arg('out'))})); }
  catch (e) { console.log(JSON.stringify({ok: false, error: e.message})); process.exitCode = 1; }
}
