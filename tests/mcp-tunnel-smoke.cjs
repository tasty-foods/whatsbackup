'use strict';

// Run with "node tests/mcp-tunnel-smoke.cjs" after npm run fetch-tunnel on
// Windows. This launches the real pinned runtime. Its only peers are this
// fixture's loopback control plane, MCP server and mock dashboard.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { test } = require('node:test');
const sharp = require('sharp');

const executable = path.resolve(__dirname, '../build/mcp-runtime/tunnel-client-runtime.exe');
const tunnelId = 'tunnel_' + '0'.repeat(32);
const route = '/v1/tunnels/' + tunnelId;
const protocolVersion = '2025-11-25';
const send = (res, body) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));

test('Windows tunnel reads a full-size photo and crop with approval and respects local refusal', async t => {
  assert.ok(fs.existsSync(executable), 'Run npm run fetch-tunnel first.');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-tunnel-test-'));
  process.env.WB_HOME = home;
  delete process.env.WA_CLOUD_DIR;
  const apiKey = 'fake-' + randomBytes(16).toString('hex');
  const dashboard = http.createServer((req, res) => {
    if (req.url === '/api/state') return send(res, { version: 'smoke', counts: { images: 1 }, qr: 'fixture-private-qr' });
    if (req.url === '/api/health') return send(res, { link: { status: 'ready' } });
    res.writeHead(404).end();
  });
  const plane = http.createServer();
  let child, server, timeout, index = 0, pending = false;
  const approvals = [];
  const width = 1920, height = 1280;
  const crop = { left: 25, top: 50, width: 25, height: 50 };
  const call = (name, args = {}) => ({ method: 'tools/call', params: { name, arguments: args } });
  const commands = [
    { method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } },
    { method: 'notifications/initialized' },
    { method: 'tools/list', params: {} },
    call('app_overview'),
    call('search', { query: 'apricots' }),
    call('fetch', { id: 'media:kp_smoke' }),
    call('inspect_photo', { id: 'media:kp_smoke' }),
    call('inspect_photo', { id: 'kp_smoke', crop }),
    call('set_favorites', { ids: ['kp_smoke'], favorite: true }),
  ];

  try {
    const store = require('../src/store');
    store.ensureDirs();
    // Noise forces a multi-megabyte transfer. The green rectangle lets us
    // distinguish a correctly positioned crop from a resized whole image.
    const photo = await sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } })
      .composite([{ input: { create: { width: 480, height: 640, channels: 3, background: '#19cf37' } }, left: 480, top: 640 }])
      .jpeg({ quality: 95 }).toBuffer();
    fs.writeFileSync(path.join(require('../src/config').IMAGES_DIR, 'apricots.jpg'), photo);
    store.addRecord({ id: 'kp_smoke', kind: 'image', source: 'keyphone', filename: 'apricots.jpg',
      size: photo.length, caption: 'Apricots 🍑', ts: Date.now(), chat: 'Keyphone', dir: 'in' });
    dashboard.listen(0, '127.0.0.1');
    await once(dashboard, 'listening');
    server = await require('../src/mcp/server').listen({
      port: dashboard.address().port, write: true, phone: true,
      approve: async ({ name }) => { approvals.push(name); return name === 'inspect_photo'; },
    });
    const done = Promise.withResolvers();
    plane.on('request', async (req, res) => {
      try {
        assert.ok(req.headers.authorization === 'Bearer ' + apiKey, 'Expected fixture authentication');
        assert.ok(!req.headers['x-whatsbackup-session'], 'Session header must stay local');
        const url = new URL(req.url, 'http://127.0.0.1');
        if (req.method === 'GET' && url.pathname === route) {
          return send(res, { id: tunnelId, name: 'Fixture', description: 'Local smoke test' });
        }
        const next = commands[index];
        if (req.method === 'GET' && url.pathname === route + '/poll') {
          assert.deepEqual(url.searchParams.getAll('channel'), ['main']);
          if (!next || pending) return setTimeout(() => res.writeHead(204).end(), 50);
          pending = true;
          const jsonrpc = { jsonrpc: '2.0', ...next };
          if (next.method !== 'notifications/initialized') jsonrpc.id = index;
          return send(res, { commands: [{
            request_id: 'cmd_' + index, shard_token: 'fixture-' + index, command_type: 'jsonrpc', channel: 'main',
            created_at: new Date().toISOString(), response_timeout: '10s',
            headers: index ? { 'Mcp-Protocol-Version': [protocolVersion] } : {}, jsonrpc,
          }] });
        }
        assert.equal(url.pathname, route + '/response');
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['x-tunnel-shard-token'], 'fixture-' + index);
        const chunks = [];
        for await (const data of req) chunks.push(data);
        const text = Buffer.concat(chunks).toString('utf8');
        assert.ok(![apiKey, server.secret, 'fixture-private-qr'].some(value => text.includes(value)), 'Private field escaped');
        const reply = JSON.parse(text);
        assert.equal(reply.request_id, 'cmd_' + index);
        assert.ok(reply.resp_code >= 200 && reply.resp_code < 300, 'Unexpected status ' + reply.resp_code + ' at command ' + index);
        if (next.method === 'notifications/initialized') {
          assert.equal(reply.resp_type, 'notify_ack');
        } else {
          assert.equal(reply.resp_json?.id, index);
          const result = reply.resp_json.result;
          assert.ok(result, 'Missing RPC result at command ' + index);
          if (next.method === 'initialize') {
            assert.equal(result.serverInfo.name, 'whatsbackup');
            assert.equal(result.protocolVersion, protocolVersion);
          } else if (next.method === 'tools/list') {
            assert.equal(result.tools.length, server.count);
            const names = new Map(result.tools.map(tool => [tool.name, tool.annotations]));
            assert.equal(names.get('search')?.readOnlyHint, true);
            assert.equal(names.get('set_favorites')?.readOnlyHint, false);
            assert.ok(names.has('inspect_photo'));
            assert.ok(names.has('keyphone_status'));
          } else if (next.params.name === 'set_favorites') {
            assert.equal(result.isError, true);
            assert.match(result.content[0].text, /declined/i);
          } else {
            assert.ok(!result.isError, 'Read failed at command ' + index);
            const value = JSON.parse(result.content[0].text);
            if (next.params.name === 'app_overview') assert.equal(value.version, 'smoke');
            if (next.params.name === 'search') assert.equal(value.results[0].id, 'media:kp_smoke');
            if (next.params.name === 'fetch') assert.match(value.text, /Apricots 🍑/);
            if (next.params.name === 'inspect_photo') {
              assert.deepEqual(result.content.map(block => block.type), ['text', 'image']);
              const image = result.content[1];
              const bytes = Buffer.from(image.data, 'base64');
              const decoded = await sharp(bytes).metadata();
              const cropped = !!next.params.arguments.crop;
              const expected = cropped ? [480, 640] : [width, height];
              assert.deepEqual([value.originalWidth, value.originalHeight], [width, height]);
              assert.deepEqual([value.width, value.height], expected);
              assert.deepEqual([decoded.width, decoded.height], expected);
              assert.equal(image.mimeType, 'image/' + decoded.format);
              assert.ok(bytes.length <= 3 * 1024 * 1024);
              if (cropped) {
                const [r, g, b] = await sharp(bytes).resize(1, 1).raw().toBuffer();
                assert.ok(r < 40 && g > 190 && b < 70, 'Expected the green crop');
              } else {
                assert.equal(decoded.format, 'jpeg');
                assert.ok(bytes.length > 1024 * 1024, 'Expected more than 1 MiB of JPEG data');
                t.diagnostic('Full-size JPEG received over the tunnel: ' + bytes.length + ' bytes');
              }
            }
          }
        }
        send(res, { status: 'ok' });
        pending = false;
        if (++index === commands.length) done.resolve();
      } catch (error) {
        res.writeHead(400).end();
        done.reject(error);
      }
    });
    plane.listen(0, '127.0.0.1');
    await once(plane, 'listening');
    // Start with a minimal environment, including no inherited credentials,
    // proxy settings or configuration paths. Ignore the runtime's raw logs.
    child = spawn(executable, ['run'], { cwd: home, windowsHide: true, stdio: 'ignore', env: {
      SystemRoot: process.env.SystemRoot, CONTROL_PLANE_BASE_URL: 'http://127.0.0.1:' + plane.address().port,
      CONTROL_PLANE_API_KEY: apiKey, CONTROL_PLANE_TUNNEL_ID: tunnelId, CONTROL_PLANE_POLL_CHANNELS: 'main',
      MCP_EXTRA_HEADERS: 'X-WhatsBackUp-Session: env:WB_MCP_SESSION', WB_MCP_SESSION: server.secret,
      MCP_SERVER_URL: server.url, MCP_OAUTH_DISCOVERY: 'disabled',
      HEALTH_LISTEN_ADDR: '127.0.0.1:0', HEALTH_URL_FILE: path.join(home, 'health.txt'),
    } });
    child.once('error', done.reject);
    child.once('exit', code => done.reject(new Error('Tunnel runtime exited with code ' + code)));
    timeout = setTimeout(() => done.reject(new Error('No tunnel response at command ' + index)), 20000);
    await done.promise;
    assert.deepEqual(approvals, ['inspect_photo', 'inspect_photo', 'set_favorites']);
    assert.deepEqual(require('../src/library').read().favorites, []);
    assert.equal(await require('../electron/mcp-connection').health(path.join(home, 'health.txt')), 'ready');
    t.diagnostic(server.count + ' tools discovered, ' + index + ' commands checked over loopback');
  } finally {
    clearTimeout(timeout);
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    server?.close();
    for (const s of [plane, dashboard]) { s.close(); s.closeAllConnections(); }
    require('../src/content/search').invalidate();
    require('../src/messages').close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
