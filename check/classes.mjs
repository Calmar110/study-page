// Reads every class's folders, files, links, directions and posts, at most once in 20 hours, and scrambles them into a/ g/ m/ classes.json.
// Read-only, like the grades check. This repository and its logs are public: never print names, ids or page text.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {AuthError, appReader, curlClient, reader, signIn} from './check.mjs';
import {putClasses} from './boys-encrypt.mjs';
import {lock, safe, unlock} from './run.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), EVERY = 20 * 36e5;
export async function readAll({net, repo, email, password, secret, budget = 16 * 6e4, rest = 250, pause = 15000, now = Date.now()}){
  const at = f => path.join(repo, 'check', f), open = f => { try { return unlock(secret, fs.readFileSync(at(f))); } catch { return null; } };
  const kids = open('last.bin')?.kids;
  if (!kids?.length || kids.some(k => k.courses.some(c => !c.id))) return 'No list of classes yet.';
  const docs = open('classes.bin') || {}, until = now + budget;
  const app0 = appReader(fs.readFileSync(path.join(here, 'reader.txt'), 'utf8'), null);
  const due = (c, d = docs['class-' + c.id]) => !d || d.v !== app0.CLASS_VER || d.left || now - d.at > EVERY;
  // A page whose passcode changed needs its file scrambled again.
  const stale = ['a', 'g', 'm'].some(d => { try { const pub = f => JSON.parse(fs.readFileSync(path.join(repo, d, f), 'utf8')).pub; return pub('classes.json') !== pub('grades.json'); } catch { return fs.existsSync(path.join(repo, d, 'grades.json')); } });
  const jobs = kids.map(k => [k, k.courses.filter(c => due(c))]).filter(j => j[1].length);
  let failed = 0;
  if (jobs.length) {
    signIn(net, email, password, at('state.json'));
    const get = reader(net), app = appReader(fs.readFileSync(path.join(here, 'reader.txt'), 'utf8'), get), stop = () => Date.now() > until;
    try {
      for (const [k, list] of jobs) {
        await get('/parent/home?format=json&child_uid=' + encodeURIComponent(k.id));
        docs['school-' + k.id] = {v: app.CLASS_VER, at: Date.now(), posts: await app.readHomeFeed(k)};
        for (const c of list) {
          try { docs['class-' + c.id] = await app.readClass(k, c, docs['class-' + c.id], {stop, rest, pause}); }
          catch (e) { if (e instanceof AuthError || e instanceof app.ReadStopped) throw e; failed++; }
        }
      }
    } catch (e) { if (!(e instanceof app.ReadStopped)) throw e; }
    finally {
      const keep = new Set(kids.flatMap(k => ['school-' + k.id, ...k.courses.map(c => 'class-' + c.id)]));
      for (const id in docs) if (!keep.has(id)) delete docs[id];
      fs.writeFileSync(at('classes.bin'), lock(secret, docs));
    }
  } else if (!stale) return 'Class pages are recent.';
  const pages = await putClasses(docs, {kids}, repo);
  return failed ? `Pages written: ${pages}. Classes that could not be read: ${failed}.` : `Pages written: ${pages}.`;
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c-')), {SCHOOLOGY_EMAIL: email, SCHOOLOGY_PASSWORD: password, REFRESH_KEY: secret} = process.env;
  try { console.log(await readAll({net: curlClient(path.join(dir, 'cookies')), repo: path.join(here, '..'), email, password, secret})); }
  catch (e) { console.log(safe(e)); process.exitCode = 1; }
  finally { fs.rmSync(dir, {recursive: true, force: true}); }
}
