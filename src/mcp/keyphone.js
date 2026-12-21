'use strict';
// The phone service remains pipe-only. These tools are absent unless the
// desktop owner opted into Phone separately. Every search needs approval.
const input = (properties = {}, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const page = input({
  query: { type: 'string', maxLength: 256, description: 'Words, phone number or file name. Empty for recent backups.' },
  offset: { type: 'integer', minimum: 0, maximum: 10000000 },
  limit: { type: 'integer', minimum: 1, maximum: 40 },
});
const time = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.+Z-]+$/.test(value) ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
function summary(s) {
  return {
    paired: s.paired === true, smsCount: count(s.messages), fileCount: count(s.files),
    smsBackupRunning: !!s.working, lastSmsBackup: time(s.lastSync), lastSmsFailed: !!s.failed,
    automatic: !!s.automatic, receiving: !!s.receiving, usbBackupEnabled: !!s.usb,
    usbStatus: /^[a-z]{1,20}$/.test(s.usbStatus?.status || '') ? s.usbStatus.status : 'unknown',
    lastUsbBackup: time(s.usbStatus?.lastSync), usbFilesChecked: count(s.usbStatus?.lastCount),
  };
}
function search(action) {
  return async ({ query = '', offset = 0, limit = 20 }, ctx) => {
    const items = await ctx.keyphone(action, { query, offset });
    if (!Array.isArray(items)) throw ctx.fail('Reopen Phone in WhatsBackUp to check the backup.');
    const rows = items.slice(0, limit).map(item => action === 'messages' ? {
      direction: item.Direction === 'sent' ? 'sent' : 'received',
      address: String(item.Address || '').slice(0, 128), time: time(item.Time),
      text: String(item.Body || '').slice(0, 3000), truncated: String(item.Body || '').length > 3000,
    } : {
      name: String(item.name || '').split(/[/\\]/).pop().slice(0, 255),
      source: /^USB\b/i.test(item.folder) ? 'USB' : 'Bluetooth', bytes: count(item.size), time: time(item.time),
    });
    return { items: rows, nextOffset: items.length > limit && offset + limit <= 10000000 ? offset + limit : null };
  };
}
module.exports = [
  {
    name: 'keyphone_status', phone: true, inputSchema: input(),
    description: 'Check local phone pairing, USB and SMS backup progress and counts. Imported Library photos are separate.',
    run: async (_, ctx) => summary(await ctx.keyphone('state', {})),
  },
  {
    name: 'keyphone_sms', phone: true, approval: true, inputSchema: page,
    description: 'Search saved phone texts by number or words. Each page needs approval on the Windows PC. Never send messages.',
    run: search('messages'),
  },
  {
    name: 'keyphone_files', phone: true, approval: true, inputSchema: page,
    description: 'Find phone USB and Bluetooth backup file names, sizes and dates after Windows approval. No file contents.',
    run: search('files'),
  },
  {
    name: 'keyphone_backup', phone: true, write: true, openWorld: true,
    inputSchema: input({ action: { type: 'string', enum: ['back_up_sms', 'scan_usb', 'cancel_sms'] } }, ['action']),
    description: 'Start or cancel an SMS backup for the paired phone or rescan enabled USB backup. Does not enable sharing, import or pairing.',
    async run({ action }, ctx) {
      const s = await ctx.keyphone('state', {});
      if (action === 'scan_usb' && !s.usb) throw ctx.fail('Enable USB backup on the PC first.');
      if (action === 'back_up_sms' && (!s.paired || s.working)) throw ctx.fail('Pair the phone on the PC and wait for any current backup.');
      if (action === 'cancel_sms' && !s.working) throw ctx.fail('No SMS backup is running.');
      const command = { back_up_sms: 'sync', scan_usb: 'usbscan', cancel_sms: 'cancel' }[action];
      return summary(await ctx.keyphone(command, {}));
    },
  },
];
