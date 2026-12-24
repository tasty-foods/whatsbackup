'use strict';
const accounts = {
  gmailTokensEnc: { title: 'Gmail', base: '/api/gmail' },
  googlePhotosTokensEnc: { title: 'Google Photos Picker', base: '/api/google-photos/picker' },
  googleDriveTokensEnc: { title: 'Google Drive', base: '/api/drives/googledrive' },
};

function createVault({settings,safeStorage,field='gmailTokensEnc'}) {
  if (!Object.hasOwn(accounts, field) && field !== 'dropboxTokensEnc') throw Error('Unsupported credential store.');
  const title = accounts[field]?.title || 'Dropbox';
  return async function handle(action,tokens) {
    if(action==='clear'){if(settings.read()[field])settings.write({[field]:''});return {ok:true};}
    if(action==='load') {
      const encrypted=settings.read()[field];
      if(!encrypted)return {ok:true,tokens:null};
      try{return {ok:true,tokens:JSON.parse(safeStorage.decryptString(Buffer.from(encrypted,'base64')))};}
      catch(_){return {ok:false,error:'Saved ' + title + ' credentials cannot be read on this Windows account. Connect ' + title + ' again.'};}
    }
    if(action!=='save'||!tokens||typeof tokens!=='object'||Array.isArray(tokens))return {ok:false,error:'Invalid credential request.'};
    if(!safeStorage.isEncryptionAvailable())return {ok:false,error:'Windows secure storage is unavailable. ' + title + ' credentials were not saved.'};
    // A late refresh from the previous client must not undo an app change.
    if (tokens.clientId && field !== 'dropboxTokensEnc' && tokens.clientId !== settings.read().gmailClientId) {
      return { ok: false, error: 'The Google client changed. Connect ' + title + ' again.' };
    }
    const text=JSON.stringify(tokens);
    if(text.length>65536)return {ok:false,error:'Invalid credential response.'};
    settings.write({[field]:safeStorage.encryptString(text).toString('base64')});
    return {ok:true};
  };
}

// The three Google grants are separate, but each belongs to the desktop client
// that issued it. Validate the whole change before touching any saved grant.
async function configureGoogle({ settings, safeStorage, get, post, sendAiKey }, options = {}) {
  const clientId = String(options.clientId || '').trim();
  const secret = typeof options.clientSecret === 'string' ? options.clientSecret.trim() : '';
  if (!/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId)) return { ok: false, error: 'Paste a valid Google Desktop OAuth client ID.' };
  const before = settings.read(), changed = clientId !== before.gmailClientId;
  const fields = Object.keys(accounts);
  const affected = changed ? fields.filter(key => before[key]) : [];
  if (affected.length && options.replace !== true) {
    return { ok: false, confirm: affected.map(key => accounts[key].title) };
  }
  const patch = { gmailClientId: clientId };
  if (changed) {
    patch.gmailClientSecretEnc = '';
    for (const key of fields) patch[key] = '';
  }
  if (secret) {
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'Windows secure storage is unavailable.' };
    if (secret.length > 16384) return { ok: false, error: 'Check the Google client secret.' };
    patch.gmailClientSecretEnc = safeStorage.encryptString(secret).toString('base64');
  }
  if (changed && (before.gmailClientId || affected.length)) {
    const checks = fields.map(key => accounts[key].base + '/state');
    if (before.googlePhotosTokensEnc) checks.push('/api/google-photos/state');
    const states = await Promise.all(checks.map(route => get(route)));
    if (states.some(s => !s || typeof s.busy !== 'boolean')) return { ok: false, error: 'Could not check active Google imports. Try again when the app is ready.' };
    if (states.some(s => (s.busy && !s.folder) || s.session)) return { ok: false, error: 'Finish the current Google import, selection or sign-in before changing the shared client.' };
    const current = settings.read();
    if (current.gmailClientId !== before.gmailClientId || fields.some(key => current[key] !== before[key])) {
      return { ok: false, error: 'A Google connection changed. Check your accounts and try again.' };
    }
  }
  // One durable write. If storage fails, all three old connections remain.
  settings.write(patch);
  sendAiKey();
  const cleared = await Promise.allSettled(affected.map(key => post(accounts[key].base + (key === 'googleDriveTokensEnc' ? '/reset-account' : '/disconnect'), {})));
  if (cleared.some(result => !result.value?.ok)) return { ok: true, warning: 'Google client saved. Restart WhatsBackUp before signing in with the new client.' };
  return { ok: true, changed };
}
module.exports={createVault,configureGoogle};
