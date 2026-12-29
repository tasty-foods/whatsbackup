'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { email } = require('../public/contact-list');
const { normalize, safeName } = require('../public/phone-directory');

const origin = 'https://app.controlgridos.com';
const directory = '/master-data/contacts';
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const fail = display => Object.assign(new Error(display), { display });
const values = list => Array.isArray(list) ? list.map(v => v?.value) : [];
const unique = list => [...new Set(list.filter(Boolean))];

// Project only the team directory. Private cards, notes, recipients, commercial
// data and sign-in details never enter the WhatsBackUp contact model.
function project(body) {
  const user = body?.currentUser;
  if (!uuid.test(user?.id) || !email(user?.email) || !Array.isArray(body?.contacts))
    throw fail('ControlGrid OS did not return a contact directory. Check your office access.');
  const cards = [];
  for (const row of body.contacts) {
    if (row?.visibility !== 'team' || !uuid.test(row.id)) continue;
    const name = safeName(row.displayName);
    const numbers = unique([row.phone, row.whatsapp, ...values(row.additionalPhones)]
      .filter(v => typeof v === 'string').map(n => normalize(n)));
    const emails = unique([row.email, ...values(row.additionalEmails)].map(email));
    if (name || numbers.length || emails.length) cards.push({ id:row.id, accountId:'controlgrid', name, numbers, emails });
  }
  return { id:user.id, email:email(user.email), cards, truncated:body.truncated === true };
}

// This is a view overlay. An office match is never an input to a Google
// preview, a phone transfer, SMS addressing or a local merge decision.
function compareOffice(people, cards) {
  const index = new Map(), shared = new Map(), separate = [];
  for (const p of people) {
    if (p.other) continue;
    for (const value of [...p.numbers,...p.emails]) {
      if (!index.has(value)) index.set(value, new Set());
      index.get(value).add(p);
    }
  }
  for (const card of cards) {
    const matches = new Set();
    for (const value of [...card.numbers,...card.emails]) {
      const found = index.get(value);
      if (found) for (const p of found) { matches.add(p); if (matches.size > 1) break; }
      if (matches.size > 1) break;
    }
    if (matches.size === 1) {
      const [p] = matches;
      if (!shared.has(p)) shared.set(p, []);
      shared.get(p).push(card);
    } else {
      separate.push({ key:'office-' + card.id, officeOnly:true, ambiguous:matches.size > 1, other:false,
        name:card.name, names:card.name ? [card.name] : [], numbers:card.numbers, emails:card.emails,
        accounts:['controlgrid'], cards:[card] });
    }
  }
  return people.map(p => shared.has(p) ? {...p, office:shared.get(p)} : p).concat(separate)
    .sort((a,b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
}

function createOffice({home, safeStorage, session, BrowserWindow, parent, now = Date.now}) {
  const marker = path.join(home, 'contact-office.bin');
  let partition, cancel, cache, revision = 0;
  const profile = () => {
    if (!partition) {
      partition = session.fromPartition('persist:whatsbackup-office', {cache:false});
      partition.setPermissionRequestHandler((_w,_p,done) => done(false));
      partition.setPermissionCheckHandler(() => false);
      partition.on('will-download', event => event.preventDefault());
    }
    return partition;
  };
  async function fetchBook() {
    const response = await profile().fetch(origin + '/api/contacts', {
      method:'GET', credentials:'include', cache:'no-store', redirect:'error',
      headers:{Accept:'application/json'}, signal:AbortSignal.timeout(45000),
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json'))
      throw fail('Sign in to ControlGrid OS again and check Contacts access.');
    return { ...project(await response.json()), at:now() };
  }
  async function read(refresh = false) {
    if (!fs.existsSync(marker)) return {connected:false};
    const ticket = revision;
    try {
      const user = safeStorage.decryptString(fs.readFileSync(marker));
      if (refresh || !cache || now() - cache.at > 5 * 60000) {
        const next = await fetchBook();
        if (ticket !== revision) return {connected:false};
        cache = next;
      }
      if (cache.id !== user) throw fail('The ControlGrid OS account changed. Reconnect to use this account.');
      const {id, ...book} = cache;
      return {connected:true, ...book};
    } catch (e) {
      if (ticket !== revision) return {connected:false};
      cache = null;
      return {connected:true, error:e.display || 'Could not read ControlGrid OS. Refresh or reconnect.'};
    }
  }
  async function disconnect() {
    revision++;
    cancel?.();
    cache = null;
    fs.rmSync(marker, {force:true});
    await profile().clearStorageData();
    await profile().clearCache();
    return {connected:false};
  }
  async function connect() {
    if (cancel) throw fail('Finish signing in to ControlGrid OS first.');
    if (!safeStorage.isEncryptionAvailable()) throw fail('Windows secure storage is unavailable.');
    await disconnect();
    const w = new BrowserWindow({ parent:parent(), width:920, height:780, autoHideMenuBar:true,
      title:'Sign in to ControlGrid OS', webPreferences:{session:profile(), sandbox:true,
        contextIsolation:true, nodeIntegration:false, devTools:false} });
    const web = w.webContents;
    web.setWindowOpenHandler(() => ({action:'deny'}));
    const restrict = (event, url) => {
      try { if (new URL(url).origin === origin) return; } catch {}
      event.preventDefault();
    };
    web.on('will-navigate', restrict);
    web.on('will-redirect', restrict);
    return new Promise((resolve, reject) => {
      let done = false, checking = false;
      const finish = (result, error) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        cancel = null;
        if (!w.isDestroyed()) w.destroy();
        if (error || result?.cancelled) {
          profile().clearStorageData().then(() => error ? reject(error) : resolve(result),
            () => reject(fail('Close WhatsBackUp and reconnect to clear the office sign-in.')));
        } else resolve(result);
      };
      cancel = () => finish({cancelled:true});
      const timeout = setTimeout(cancel, 5 * 60000);
      w.once('closed', cancel);
      const check = async () => {
        if (checking || done || w.isDestroyed()) return;
        const url = new URL(web.getURL());
        if (url.origin !== origin || url.pathname !== directory) return;
        checking = true;
        try {
          const book = await fetchBook();
          if (done) return;
          fs.writeFileSync(marker + '.tmp', safeStorage.encryptString(book.id), { mode:0o600, flush:true });
          fs.renameSync(marker + '.tmp', marker);
          cache = book;
          finish({connected:true});
        } catch (e) {
          finish(null, e.display ? e : fail('Could not load the ControlGrid OS directory. Check your connection and sign in again.'));
        }
      };
      web.on('did-finish-load', check);
      web.on('did-navigate-in-page', check);
      w.loadURL(origin + '/login?next=' + encodeURIComponent(directory)).catch(e => {
        if (e.code !== 'ERR_ABORTED') finish(null, fail('Could not open ControlGrid OS sign-in.'));
      });
    });
  }
  return { connect, disconnect, read, cancel:() => cancel?.() };
}
module.exports = { createOffice, project, compareOffice };
