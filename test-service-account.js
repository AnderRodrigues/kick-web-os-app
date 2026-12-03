'use strict';
// ES5 intentionally: run this file directly on the TV's Node.js 0.12.2 runtime.
// Exercises service/account.js against loopback stand-ins for kick.com and websockets.kick.com.
var assert = require('assert');
var crypto = require('crypto');
var http = require('http');
var net = require('net');
var createAccount = require('./service/account.js');
var TOKEN = '123456789|AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';

function bytes(text) { return typeof Buffer.from === 'function' && Buffer.from !== Uint8Array.from ? Buffer.from(text, 'utf8') : new Buffer(text, 'utf8'); }
function wait(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
function until(check, label) {
  var started = Date.now();
  return new Promise(function (resolve, reject) {
    (function poll() {
      if (check()) { resolve(); return; }
      if (Date.now() - started > 5000) { reject(new Error('Timed out waiting for ' + label)); return; }
      setTimeout(poll, 10);
    }());
  });
}

// --- Token parsing -----------------------------------------------------------------------------
var normalize = createAccount.normalizeToken;
assert.strictEqual(normalize(TOKEN), TOKEN);
assert.strictEqual(normalize('  ' + encodeURIComponent(TOKEN) + '\n'), TOKEN, 'URL-encoded cookie values are decoded');
assert.strictEqual(normalize('foo=1; session_token=' + encodeURIComponent(TOKEN) + '; bar=2'), TOKEN, 'A pasted cookie line is accepted');
assert.strictEqual(normalize('"' + TOKEN + '"'), TOKEN, 'Quotes copied from DevTools are dropped');
['', 'short', '%E0%A4%A', TOKEN + '<script>', new Array(600).join('a'), null, 42].forEach(function (value) {
  assert.strictEqual(normalize(value), '', 'Rejects ' + String(value).slice(0, 20));
});
assert.strictEqual(createAccount.positiveId(77), 77);
assert.strictEqual(createAccount.positiveId('77'), 77);
[0, -1, 1.5, 'x', null, Infinity].forEach(function (value) { assert.strictEqual(createAccount.positiveId(value), null); });

// --- Loopback Kick API and viewer WebSocket ---------------------------------------------------
var api = { user: 200, viewer: 200, viewerRequests: 0, headers: [] };
var apiServer = http.createServer(function (req, res) {
  api.headers.push(req.headers);
  if (req.url === '/kick.com/api/v1/user') {
    res.writeHead(api.user, { 'Content-Type': 'application/json' });
    res.end(api.user === 200 ? JSON.stringify({ id: 5, username: 'viewer_one' }) : '{}');
  } else if (req.url === '/websockets.kick.com/viewer/v1/token') {
    api.viewerRequests++;
    res.writeHead(api.viewer, { 'Content-Type': 'application/json' });
    res.end(api.viewer === 200 ? JSON.stringify({ data: { token: 'viewer token/' + api.viewerRequests } }) : '{}');
  } else { res.writeHead(404); res.end(); }
});
var fakeHTTPS = { request: function (options, callback) {
  assert.notStrictEqual(options.rejectUnauthorized, false);
  assert.ok(options.hostname === 'kick.com' || options.hostname === 'websockets.kick.com', 'Fixed Kick hosts only');
  return http.request({ hostname: '127.0.0.1', port: apiServer.address().port, method: options.method,
    path: '/' + options.hostname + options.path, headers: options.headers, agent: false }, callback);
} };

var ws = { connections: [], messages: [], pongs: 0, paths: [], origins: [] };
var wsServer = net.createServer(function (socket) {
  var buffered = bytes(''), open = false;
  ws.connections.push(socket);
  socket.on('error', function () {});
  socket.on('data', function (chunk) {
    buffered = Buffer.concat([buffered, chunk]);
    if (!open) {
      var text = buffered.toString('binary'), end = text.indexOf('\r\n\r\n');
      if (end < 0) return;
      var key = (text.match(/Sec-WebSocket-Key: (\S+)/) || [])[1];
      ws.paths.push(text.split(' ')[1]);
      ws.origins.push((text.match(/Origin: (\S+)/) || [])[1]);
      var accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      buffered = buffered.slice(end + 4); open = true;
    }
    while (buffered.length >= 6) {
      var opcode = buffered[0] & 0x0f, length = buffered[1] & 0x7f, offset = 2;
      assert.ok(buffered[1] & 0x80, 'Client frames are masked');
      if (length === 126) { length = buffered.readUInt16BE(2); offset = 4; }
      if (buffered.length < offset + 4 + length) return;
      var mask = buffered.slice(offset, offset + 4), payload = buffered.slice(offset + 4, offset + 4 + length);
      for (var i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      buffered = buffered.slice(offset + 4 + length);
      if (opcode === 0x1) ws.messages.push(JSON.parse(payload.toString('utf8')));
      if (opcode === 0xA) { ws.pongs++; assert.strictEqual(payload.toString(), 'hi'); }
    }
  });
});

function account(extra) {
  var deps = { https: fakeHTTPS, connect: function (host, port) {
    assert.strictEqual(host, 'websockets.kick.com'); assert.strictEqual(port, 443);
    return net.connect(wsServer.address().port, '127.0.0.1');
  }, timing: { handshake: 40, watch: 100, silence: 5000, backoff: 30, backoffMax: 60, pairing: 5000 } };
  Object.keys(extra || {}).forEach(function (key) { deps[key] = extra[key]; });
  return createAccount(deps);
}

function testWatch() {
  var events = [], kick = account();
  var stop = kick.watch({ token: TOKEN, channelId: 668, livestreamId: 9001 }, function (event) { events.push(event.state); });
  return until(function () { return ws.messages.length >= 4; }, 'viewer frames').then(function () {
    assert.deepEqual(ws.messages[0], { type: 'channel_handshake', data: { message: { channelId: 668 } } });
    assert.deepEqual(ws.messages[1], { type: 'user_event', data: { message: { name: 'tracking.user.watch.livestream', channel_id: 668, livestream_id: 9001 } } });
    assert.strictEqual(ws.paths[0], '/viewer/v1/connect?token=' + encodeURIComponent('viewer token/1'));
    assert.strictEqual(ws.origins[0], 'https://kick.com');
    assert.strictEqual(api.headers[0].authorization, 'Bearer ' + TOKEN);
    assert.strictEqual(api.headers[0]['x-client-token'].length, 64);
    assert.deepEqual(events, ['counting']);
    // Pings and handshakes alternate; a watch event repeats every watch interval.
    return wait(260);
  }).then(function () {
    var kinds = ws.messages.map(function (m) { return m.type === 'user_event' ? 'watch' : m.type; });
    assert.ok(kinds.indexOf('ping') > 0, 'Sends pings');
    assert.ok(kinds.filter(function (k) { return k === 'watch'; }).length >= 3, 'Repeats watch events: ' + kinds.join());
    // A server ping is answered with a pong carrying the same payload.
    ws.connections[0].write(typeof Buffer.from === 'function' && Buffer.from !== Uint8Array.from ? Buffer.from([0x89, 0x02, 0x68, 0x69]) : new Buffer([0x89, 0x02, 0x68, 0x69]));
    return until(function () { return ws.pongs === 1; }, 'pong');
  }).then(function () {
    // A dropped connection reconnects with a fresh viewer token.
    ws.connections[0].destroy();
    return until(function () { return ws.connections.length === 2 && events.length >= 3; }, 'reconnect');
  }).then(function () {
    assert.deepEqual(events.slice(0, 3), ['counting', 'reconnecting', 'counting']);
    assert.strictEqual(ws.paths[1], '/viewer/v1/connect?token=' + encodeURIComponent('viewer token/2'));
    stop();
    return wait(150);
  }).then(function () {
    assert.ok(ws.connections[1].destroyed || !ws.connections[1].readable, 'Stopping closes the socket');
    assert.strictEqual(ws.connections.length, 2, 'No reconnect after stop');
    // A rejected session ends the watch instead of retrying forever.
    api.viewer = 401;
    var failed = [];
    account().watch({ token: TOKEN, channelId: 1, livestreamId: 2 }, function (event) { failed.push(event.state); });
    return until(function () { return failed.length === 1; }, 'auth failure').then(function () {
      assert.deepEqual(failed, ['auth_failed']);
      api.viewer = 200;
    });
  });
}

function post(url, form) {
  return new Promise(function (resolve, reject) {
    var body = Object.keys(form).map(function (k) { return k + '=' + encodeURIComponent(form[k]); }).join('&');
    var req = http.request({ hostname: '127.0.0.1', port: +url.match(/:(\d+)\//)[1], path: '/', method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } }, function (res) {
      var text = ''; res.setEncoding('utf8');
      res.on('data', function (c) { text += c; }); res.on('end', function () { resolve({ status: res.statusCode, body: text, headers: res.headers }); });
    });
    req.on('error', reject); req.end(body);
  });
}
function get(url) {
  return new Promise(function (resolve, reject) {
    http.get('http://127.0.0.1:' + url.match(/:(\d+)\//)[1] + '/', function (res) {
      var text = ''; res.setEncoding('utf8');
      res.on('data', function (c) { text += c; }); res.on('end', function () { resolve({ status: res.statusCode, body: text, headers: res.headers }); });
    }).on('error', reject);
  });
}
var lan = { networkInterfaces: function () {
  return { lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }], eth0: [{ address: 'fe80::1', family: 'IPv6', internal: false }, { address: '127.0.0.1', family: 'IPv4', internal: false }] };
} };

function testPairing() {
  var events = [], errors = [], kick = account({ os: lan, port: 0 });
  kick.pairing({ lang: 'pt' }, function (event, error) { if (error) errors.push(error.code); else events.push(event); });
  var ready;
  return until(function () { return events.length === 1; }, 'pairing ready').then(function () {
    ready = events[0];
    assert.strictEqual(ready.state, 'ready');
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/$/.test(ready.url), ready.url);
    assert.ok(/^\d{6}$/.test(ready.code));
    assert.ok(ready.qr.length >= 21 && ready.qr.every(function (row) { return row.length === ready.qr.length && /^[01]+$/.test(row); }), 'QR rows form a square');
    return get(ready.url);
  }).then(function (page) {
    assert.strictEqual(page.status, 200);
    assert.ok(page.body.indexOf('session_token') > 0 && page.body.indexOf('lang="pt-BR"') > 0);
    assert.ok(/default-src 'none'/.test(page.headers['content-security-policy']));
    assert.strictEqual(page.headers['cache-control'], 'no-store');
    var wrong = ready.code === '000000' ? '111111' : '000000';
    return post(ready.url, { code: wrong, token: TOKEN });
  }).then(function (reply) {
    assert.strictEqual(reply.status, 403); assert.ok(reply.body.indexOf('Código incorreto') > 0);
    return post(ready.url, { code: ready.code, token: 'nope' });
  }).then(function (reply) {
    assert.strictEqual(reply.status, 400);
    api.user = 401;
    return post(ready.url, { code: ready.code, token: TOKEN });
  }).then(function (reply) {
    assert.strictEqual(reply.status, 401, 'A session Kick rejects is reported on the phone');
    api.user = 200;
    return post(ready.url, { code: ready.code, token: 'session_token=' + encodeURIComponent(TOKEN) });
  }).then(function (reply) {
    assert.strictEqual(reply.status, 200); assert.ok(reply.body.indexOf('viewer_one') > 0);
    assert.deepEqual(events[1], { state: 'paired', token: TOKEN, username: 'viewer_one' });
    assert.deepEqual(errors, []);
    return wait(1200);
  }).then(function () {
    return get(ready.url).then(function () { throw new Error('Server must close after pairing'); }, function () {});
  }).then(function () {
    // Five wrong codes lock the page.
    var locked = [], lockReady = null, stop = account({ os: lan, port: 0 }).pairing({ lang: 'en' }, function (event) { if (event.state === 'ready') lockReady = event; else locked.push(event.state); });
    return until(function () { return lockReady; }, 'second pairing').then(function () {
      var wrong = lockReady.code === '000000' ? '111111' : '000000', chain = Promise.resolve();
      for (var i = 0; i < 5; i++) chain = chain.then(function () { return post(lockReady.url, { code: wrong, token: TOKEN }); });
      return chain;
    }).then(function () {
      assert.deepEqual(locked, ['locked']);
      stop();
    });
  }).then(function () {
    // Without a LAN address pairing reports an error instead of a useless URL.
    var reported = [];
    account({ os: { networkInterfaces: function () { return {}; } }, port: 0 }).pairing({}, function (event, error) { reported.push(error && error.code); });
    assert.deepEqual(reported, ['no_network']);
    // An expired pairing closes on its own.
    var expired = [];
    account({ os: lan, port: 0, timing: { pairing: 50 } }).pairing({}, function (event) { expired.push(event.state); });
    return until(function () { return expired.length === 2; }, 'expiry').then(function () { assert.deepEqual(expired, ['ready', 'expired']); });
  }).then(function () {
    return account().getUser(TOKEN).then(function (user) { assert.deepEqual(user, { username: 'viewer_one' }); });
  });
}

// --- Service handlers in index.js: subscriptions, replacement, cancel and channel ids -----------
function testHandlers() {
  var vm = require('vm'), fs = require('fs'), handlers = {}, cancels = {}, started = [], stopped = [], activities = [];
  var fakeAccount = function () {
    return { normalizeToken: normalize, getUser: function (token) { return Promise.resolve({ username: 'viewer_one' }); },
      watch: function (options, emit) { started.push(options); emit({ state: 'counting' }); return function () { stopped.push(options.channelId); }; },
      pairing: function (options, emit) { emit({ state: 'ready', url: 'http://10.0.0.2:8765/', code: '123456', qr: [] }); setTimeout(function () { emit({ state: 'paired', token: TOKEN, username: 'viewer_one' }); }, 5); return function () { stopped.push('pairing'); }; } };
  };
  function Service() {
    this.register = function (name, handler, cancel) { handlers[name] = handler; cancels[name] = cancel; };
    this.activityManager = { create: function (name, done) { var activity = { name: name, complete: false }; activities.push(activity); done(activity); },
      complete: function (activity, done) { activity.complete = true; done(); } };
  }
  var context = vm.createContext({ require: function (name) {
    if (name === 'webos-service') return Service;
    if (name === './account.js') return fakeAccount;
    if (name === 'https') return { Agent: function () { this.on = function () {}; this.freeSockets = {}; } };
    if (name === 'zlib') return require('zlib');
    throw new Error('Unexpected dependency: ' + name);
  }, Promise: Promise, Buffer: Buffer, setTimeout: setTimeout, clearTimeout: clearTimeout });
  vm.runInContext(fs.readFileSync('service/index.js', 'utf8'), context);
  function message(payload, subscribe, token) {
    var m = { payload: payload, isSubscription: !!subscribe, uniqueToken: token, replies: [] };
    m.respond = function (data) { m.replies.push(data); };
    return m;
  }
  var bad = message({ token: 'short', channelId: 1, livestreamId: 2 }, true, 'a');
  handlers.watch(bad); assert.strictEqual(bad.replies[0].errorCode, 'invalid_token');
  var noIds = message({ token: TOKEN, channelId: '1x', livestreamId: 2 }, true, 'b');
  handlers.watch(noIds); assert.strictEqual(noIds.replies[0].errorCode, 'invalid_live');
  var once = message({ token: TOKEN, channelId: 1, livestreamId: 2 }, false, 'c');
  handlers.watch(once); assert.strictEqual(once.replies[0].errorCode, 'needs_subscription');
  var first = message({ token: TOKEN, channelId: 1, livestreamId: 2 }, true, 'd');
  handlers.watch(first);
  assert.deepEqual(first.replies, [{ state: 'counting', returnValue: true }]);
  assert.deepEqual(started[0], { token: TOKEN, channelId: 1, livestreamId: 2 });
  var second = message({ token: TOKEN, channelId: 3, livestreamId: 4 }, true, 'e');
  handlers.watch(second);
  assert.deepEqual(stopped, [1], 'A newer watch replaces the older one');
  assert.strictEqual(first.replies[1].state, 'replaced');
  assert.strictEqual(activities[0].complete, true, 'The replaced watch releases its keep-alive activity');
  cancels.watch(second);
  assert.deepEqual(stopped, [1, 3], 'Cancelling the subscription stops counting');
  assert.ok(activities.every(function (a) { return a.complete; }), 'No activity outlives its subscription');
  var pair = message({ lang: 'pt' }, true, 'f');
  handlers.pairing(pair);
  return wait(30).then(function () {
    assert.deepEqual(pair.replies.map(function (r) { return r.state; }), ['ready', 'paired']);
    assert.ok(activities[activities.length - 1].complete, 'A finished pairing releases the service');
    var manual = message({ token: encodeURIComponent(TOKEN) }, false, 'g');
    handlers.session(manual);
    return wait(5).then(function () { assert.deepEqual(manual.replies[0], { returnValue: true, token: TOKEN, username: 'viewer_one' }); });
  });
}

apiServer.listen(0, '127.0.0.1', function () {
  wsServer.listen(0, '127.0.0.1', function () {
    testWatch().then(testPairing).then(testHandlers).then(function () {
      apiServer.close(); wsServer.close();
      ws.connections.forEach(function (socket) { socket.destroy(); });
      console.log('Account service: passed on ' + process.version + ' (token parsing, viewer frames, ping/pong, reconnect, auth failure, LAN pairing, lockout, expiry, service subscriptions).');
      setTimeout(function () { process.exit(0); }, 50);
    }).catch(function (error) {
      console.error(error && error.stack || error);
      process.exit(1);
    });
  });
});
