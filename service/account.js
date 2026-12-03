'use strict';
// Kick account features: LAN pairing of a session token, and the viewer connection that makes
// Kick count watch time (drops) while a live stream plays. ES5 only: the TV runs Node.js 0.12.
//
// Kick's endpoints here are undocumented and may change. They follow the open-source drops
// miners (GrubDrops, kickdropfarmer, kick-watcher): the session_token cookie is a Bearer token,
// GET websockets.kick.com/viewer/v1/token returns a viewer token, and the viewer WebSocket
// counts time from channel_handshake, ping and tracking.user.watch.livestream frames.

var CLIENT_TOKEN = 'e1393935a959b4020a4491574f6490129f678acdaa92760471263db43487f823';
var USER_AGENT = 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
var WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
var ALLOWED_HOSTS = { 'kick.com': true, 'websockets.kick.com': true };

function failure(code, message, params) {
  var error = new Error(message);
  error.code = code;
  error.params = params || {};
  return error;
}

function bufferFrom(value, encoding) {
  return typeof Buffer.from === 'function' && Buffer.from !== Uint8Array.from ? Buffer.from(value, encoding) : new Buffer(value, encoding);
}

function bufferAlloc(size) {
  if (typeof Buffer.alloc === 'function') return Buffer.alloc(size);
  var buffer = new Buffer(size);
  buffer.fill(0);
  return buffer;
}

// Accepts the bare cookie value, a URL-encoded value, or a pasted "session_token=…" cookie line.
function normalizeToken(value) {
  if (typeof value !== 'string' || value.length > 4096) return '';
  var text = value.replace(/[\s"']/g, '');
  var cookie = text.match(/(?:^|;)session_token=([^;]+)/);
  if (cookie) text = cookie[1];
  if (/%[0-9a-f]{2}/i.test(text)) {
    try { text = decodeURIComponent(text); } catch (e) { return ''; }
  }
  return /^[A-Za-z0-9|._~+\/=-]{20,512}$/.test(text) ? text : '';
}

function positiveId(value) {
  var number = typeof value === 'string' && /^[0-9]{1,15}$/.test(value) ? +value : value;
  return typeof number === 'number' && isFinite(number) && number > 0 && number <= 9007199254740991 && Math.floor(number) === number ? number : null;
}

function escapeHTML(text) {
  return String(text).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

var PAGE_TEXT = {
  en: {
    title: 'Connect Stream for Kick',
    intro: 'Send your Kick session to the TV so watch time on live streams counts for your account (for example, for Kick Drops).',
    steps: 'On a computer, sign in at kick.com, open the developer tools (F12) → Application (Storage) → Cookies → https://kick.com, and copy the value of <b>session_token</b>.',
    warning: 'The session token gives full access to your Kick account. Only send it to your own TV, on your own network. Sign out on kick.com to revoke it.',
    code: 'Code shown on the TV',
    token: 'session_token',
    submit: 'Send to TV',
    done: 'Connected as {name}. You can close this page.',
    wrongCode: 'Wrong code. Check the code on the TV.',
    badToken: 'This does not look like a session_token value.',
    rejected: 'Kick did not accept this session. Copy a fresh session_token and try again.',
    unavailable: 'Kick could not be reached from the TV. Try again.',
    busy: 'The TV is checking a session. Try again in a moment.',
    closed: 'Pairing has ended on the TV. Start it again from the Account screen.'
  },
  pt: {
    title: 'Conectar o Stream para Kick',
    intro: 'Envie sua sessão da Kick para a TV para que o tempo assistido em lives conte na sua conta (por exemplo, para os Drops da Kick).',
    steps: 'Em um computador, entre em kick.com, abra as ferramentas de desenvolvedor (F12) → Aplicativo (Armazenamento) → Cookies → https://kick.com e copie o valor de <b>session_token</b>.',
    warning: 'O token de sessão dá acesso total à sua conta da Kick. Envie apenas para a sua TV, na sua rede. Para revogá-lo, saia da conta em kick.com.',
    code: 'Código exibido na TV',
    token: 'session_token',
    submit: 'Enviar para a TV',
    done: 'Conectado como {name}. Você já pode fechar esta página.',
    wrongCode: 'Código incorreto. Confira o código na TV.',
    badToken: 'Isso não parece um valor de session_token.',
    rejected: 'A Kick não aceitou esta sessão. Copie um session_token novo e tente de novo.',
    unavailable: 'A TV não conseguiu falar com a Kick. Tente de novo.',
    busy: 'A TV está verificando uma sessão. Tente de novo em instantes.',
    closed: 'O pareamento terminou na TV. Inicie de novo pela tela Conta.'
  }
};

function pairingPage(lang, message, success) {
  var text = PAGE_TEXT[lang] || PAGE_TEXT.en;
  var notice = message ? '<p class="' + (success ? 'ok' : 'error') + '" role="alert">' + escapeHTML(message) + '</p>' : '';
  var form = success ? '' :
    '<p>' + text.steps + '</p><p class="warn">' + escapeHTML(text.warning) + '</p>' +
    '<form method="post" action="/"><label for="code">' + escapeHTML(text.code) + '</label>' +
    '<input id="code" name="code" inputmode="numeric" autocomplete="off" maxlength="6" required>' +
    '<label for="token">' + escapeHTML(text.token) + '</label>' +
    '<textarea id="token" name="token" rows="4" autocomplete="off" autocapitalize="none" spellcheck="false" required></textarea>' +
    '<button type="submit">' + escapeHTML(text.submit) + '</button></form>';
  return '<!doctype html><html lang="' + (lang === 'pt' ? 'pt-BR' : 'en') + '"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer">' +
    '<title>' + escapeHTML(text.title) + '</title><style>' +
    'body{font:16px/1.5 system-ui,sans-serif;background:#0b0e0f;color:#f5f7f6;margin:0;padding:24px;max-width:560px}' +
    'h1{color:#53fc18;font-size:1.4em}label{display:block;margin-top:16px;font-weight:600}' +
    'input,textarea{box-sizing:border-box;width:100%;font:inherit;padding:10px;border-radius:8px;border:1px solid #444;background:#15191b;color:inherit}' +
    'button{margin-top:20px;width:100%;padding:12px;font:inherit;font-weight:700;border:0;border-radius:8px;background:#53fc18;color:#0b0e0f}' +
    '.warn{color:#ffd479}.error{color:#ff8a80;font-weight:600}.ok{color:#53fc18;font-weight:600}' +
    '</style></head><body><h1>' + escapeHTML(text.title) + '</h1><p>' + escapeHTML(text.intro) + '</p>' + notice + form + '</body></html>';
}

function create(deps) {
  deps = deps || {};
  var https = deps.https || require('https');
  var http = deps.http || require('http');
  var os = deps.os || require('os');
  var crypto = deps.crypto || require('crypto');
  var querystring = deps.querystring || require('querystring');
  var connectTLS = deps.connect || function (host, port) {
    return require('tls').connect({ host: host, port: port, servername: host, rejectUnauthorized: true });
  };
  var timing = deps.timing || {};
  var HANDSHAKE_EVERY = timing.handshake || 12000;
  var WATCH_EVERY = timing.watch || 60000;
  var SILENCE = timing.silence || 60000;
  var OPEN_TIMEOUT = timing.open || 15000;
  var BACKOFF_START = timing.backoff || 5000;
  var BACKOFF_MAX = timing.backoffMax || 300000;
  var PAIRING_TIME = timing.pairing || 300000;
  var PAIRING_PORT = typeof deps.port === 'number' ? deps.port : 8765;

  function now() { return Date.now(); }

  // Authenticated GET to a fixed Kick host. No redirects; responses are capped at 256 KiB.
  function kickGet(hostname, path, token) {
    if (!ALLOWED_HOSTS[hostname]) return Promise.reject(failure('internal', 'Host not allowed.'));
    return new Promise(function (resolve, reject) {
      var done = false, timer, req;
      function finish(error, value) {
        if (done) return;
        done = true; clearTimeout(timer);
        if (error) { if (req) try { req.abort(); } catch (e) { /* Already closed. */ } reject(error); } else resolve(value);
      }
      var headers = { Accept: 'application/json', 'User-Agent': USER_AGENT, Origin: 'https://kick.com', Referer: 'https://kick.com/',
        Authorization: 'Bearer ' + token };
      if (hostname === 'websockets.kick.com') headers['X-Client-Token'] = CLIENT_TOKEN;
      req = https.request({ hostname: hostname, path: path, method: 'GET', headers: headers, agent: false }, function (res) {
        var body = '', bytes = 0;
        res.setEncoding('utf8');
        res.on('data', function (chunk) {
          bytes += Buffer.byteLength(chunk, 'utf8');
          if (bytes > 262144) finish(failure('too_large', 'The response from Kick is too large.'));
          else body += chunk;
        });
        res.on('end', function () {
          if (res.statusCode === 401 || res.statusCode === 403) { finish(failure('auth_rejected', 'Kick did not accept this session (HTTP ' + res.statusCode + ').', { status: res.statusCode })); return; }
          if (res.statusCode !== 200) { finish(failure('http', 'Kick API: HTTP ' + res.statusCode, { status: res.statusCode })); return; }
          try { finish(null, JSON.parse(body)); } catch (e) { finish(failure('invalid_data', 'Kick returned invalid data.')); }
        });
        res.on('error', function () { finish(failure('transfer', 'Transfer failed.')); });
      });
      req.on('error', function () { finish(failure('connect', 'Could not connect to Kick.')); });
      timer = setTimeout(function () { finish(failure('timeout', 'Kick did not respond in time. Try again.')); }, 12000);
      req.end();
    });
  }

  function getUser(token) {
    return kickGet('kick.com', '/api/v1/user', token).then(function (user) {
      var name = user && typeof user.username === 'string' ? user.username : '';
      if (!name || name.length > 50 || !positiveId(user.id)) throw failure('auth_rejected', 'Kick did not accept this session.', { status: 200 });
      return { username: name };
    });
  }

  function viewerToken(token) {
    return kickGet('websockets.kick.com', '/viewer/v1/token', token).then(function (reply) {
      var value = reply && reply.data && reply.data.token;
      if (typeof value !== 'string' || !value || value.length > 4096) throw failure('invalid_data', 'Kick returned no viewer token.');
      return value;
    });
  }

  // Minimal RFC 6455 client: text frames out (masked), every frame in is drained; ping → pong.
  function openSocket(host, path, handlers) {
    var socket = connectTLS(host, 443), key = crypto.randomBytes(16).toString('base64');
    var state = 'handshake', pending = bufferAlloc(0), closed = false;
    var expected = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    function close() {
      if (closed) return;
      closed = true;
      try { socket.destroy(); } catch (e) { /* Already closed. */ }
      handlers.close();
    }
    function frame(opcode, payload) {
      var length = payload.length, header = length < 126 ? 2 : 4, out = bufferAlloc(header + 4 + length), mask = crypto.randomBytes(4);
      out[0] = 0x80 | opcode;
      if (length < 126) out[1] = 0x80 | length;
      else { out[1] = 0x80 | 126; out.writeUInt16BE(length, 2); }
      mask.copy(out, header);
      for (var i = 0; i < length; i++) out[header + 4 + i] = payload[i] ^ mask[i % 4];
      return out;
    }
    function write(opcode, payload) {
      if (closed || state !== 'open') return;
      try { socket.write(frame(opcode, payload)); } catch (e) { close(); }
    }
    function parseFrames() {
      while (!closed && pending.length >= 2) {
        var opcode = pending[0] & 0x0f, masked = pending[1] & 0x80, length = pending[1] & 0x7f, offset = 2;
        if (length === 126) { if (pending.length < 4) return; length = pending.readUInt16BE(2); offset = 4; }
        else if (length === 127) {
          if (pending.length < 10) return;
          if (pending.readUInt32BE(2) !== 0) { close(); return; }
          length = pending.readUInt32BE(6); offset = 10;
        }
        if (length > 1048576) { close(); return; }
        var maskAt = offset;
        if (masked) offset += 4;
        if (pending.length < offset + length) return;
        var payload = pending.slice(offset, offset + length);
        if (masked) for (var i = 0; i < payload.length; i++) payload[i] ^= pending[maskAt + i % 4];
        pending = pending.slice(offset + length);
        if (opcode === 0x8) { write(0x8, bufferAlloc(0)); close(); return; }
        if (opcode === 0x9) write(0xA, payload);
        handlers.frame(opcode, payload);
      }
    }
    socket.on('data', function (chunk) {
      if (closed) return;
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      if (state === 'handshake') {
        var end = pending.toString('binary').indexOf('\r\n\r\n');
        if (end < 0) { if (pending.length > 16384) close(); return; }
        var head = pending.slice(0, end).toString('utf8').split('\r\n'), accept = '';
        head.slice(1).forEach(function (line) {
          var match = line.match(/^sec-websocket-accept:\s*(\S+)/i);
          if (match) accept = match[1];
        });
        if (!/^HTTP\/1\.1 101 /.test(head[0] + ' ') || accept !== expected) {
          var status = (head[0].match(/^HTTP\/1\.[01] (\d{3})/) || [])[1];
          if (handlers.refused) handlers.refused(status ? +status : 0);
          close(); return;
        }
        pending = pending.slice(end + 4);
        state = 'open';
        handlers.open();
      }
      parseFrames();
    });
    socket.on('error', close);
    socket.on('close', close);
    socket.on('end', close);
    socket.write('GET ' + path + ' HTTP/1.1\r\nHost: ' + host + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\nOrigin: https://kick.com\r\n' +
      'User-Agent: ' + USER_AGENT + '\r\n\r\n');
    return {
      send: function (object) { write(0x1, bufferFrom(JSON.stringify(object), 'utf8')); },
      close: function () { if (state === 'open') write(0x8, bufferAlloc(0)); close(); },
      isOpen: function () { return !closed && state === 'open'; }
    };
  }

  // Keeps one viewer connection for a live stream; emit() reports counting/reconnecting/auth_failed.
  function watch(options, emit) {
    var token = options.token, channelId = options.channelId, livestreamId = options.livestreamId;
    var stopped = false, socket = null, interval = null, retry = null, openTimer = null, backoff = BACKOFF_START;
    var handshake = { type: 'channel_handshake', data: { message: { channelId: channelId } } };
    // livestream_id must stay a JSON number: a string id is not credited.
    var watchEvent = { type: 'user_event', data: { message: { name: 'tracking.user.watch.livestream', channel_id: channelId, livestream_id: livestreamId } } };
    function clearTimers() {
      clearInterval(interval); interval = null;
      clearTimeout(openTimer); openTimer = null;
    }
    function schedule(reason) {
      clearTimers();
      if (stopped) return;
      emit({ state: 'reconnecting', reason: reason, retryIn: Math.round(backoff / 1000) });
      retry = setTimeout(run, backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX);
    }
    function run() {
      retry = null;
      if (stopped) return;
      viewerToken(token).then(function (viewer) {
        if (stopped) return;
        var openedAt = 0, lastFrame = 0, lastWatch = 0, tick = 0, refusedStatus = 0;
        try { socket = openSocket('websockets.kick.com', '/viewer/v1/connect?token=' + encodeURIComponent(viewer), {
          open: function () {
            clearTimeout(openTimer);
            openedAt = lastWatch = now();
            socket.send(handshake); socket.send(watchEvent);
            emit({ state: 'counting' });
            // A handshake and a ping alternate half an interval apart; a watch event follows every minute.
            interval = setInterval(function () {
              if (!socket || !socket.isOpen()) return;
              tick++;
              socket.send(tick % 2 ? { type: 'ping' } : handshake);
              if (now() - lastWatch >= WATCH_EVERY) { lastWatch = now(); socket.send(watchEvent); }
              if (lastFrame && now() - lastFrame > SILENCE) socket.close();
            }, HANDSHAKE_EVERY / 2);
          },
          frame: function () { lastFrame = now(); },
          refused: function (status) { refusedStatus = status; },
          close: function () {
            socket = null;
            if (stopped) return;
            if (refusedStatus === 401 || refusedStatus === 403) { stop(); emit({ state: 'auth_failed' }); return; }
            // A connection that lived a full watch interval was healthy; start the backoff over.
            if (openedAt && now() - openedAt >= WATCH_EVERY) backoff = BACKOFF_START;
            schedule(openedAt ? 'closed' : 'connect');
          }
        }); } catch (e) { socket = null; schedule('connect'); return; }
        openTimer = setTimeout(function () { if (socket && !socket.isOpen()) socket.close(); }, OPEN_TIMEOUT);
      }, function (error) {
        if (stopped) return;
        if (error && error.code === 'auth_rejected') { stop(); emit({ state: 'auth_failed' }); return; }
        schedule(error && error.code || 'connect');
      });
    }
    function stop() {
      if (stopped) return;
      stopped = true;
      clearTimers(); clearTimeout(retry);
      if (socket) socket.close();
    }
    run();
    return stop;
  }

  function lanAddress() {
    var interfaces = os.networkInterfaces(), found = [];
    Object.keys(interfaces || {}).forEach(function (name) {
      (interfaces[name] || []).forEach(function (entry) {
        if (entry && !entry.internal && (entry.family === 'IPv4' || entry.family === 4) && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(entry.address)) found.push(entry.address);
      });
    });
    var preferred = found.filter(function (address) { return /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address); });
    return preferred[0] || found[0] || '';
  }

  // A one-time local web page where a phone or computer on the same network sends the session token.
  function pairing(options, emit) {
    var lang = options.lang === 'pt' ? 'pt' : 'en', text = PAGE_TEXT[lang];
    var code = ('00000' + (crypto.randomBytes(4).readUInt32BE(0) % 1000000)).slice(-6);
    var attempts = 0, checking = false, finished = false, timer = null, sockets = [];
    var address = lanAddress();
    if (!address) { emit(null, failure('no_network', 'The TV has no local network address.')); return function () {}; }
    var server = http.createServer(function (req, res) {
      function page(status, message, success) {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" });
        res.end(pairingPage(lang, message, success));
      }
      var path = String(req.url || '').split('?')[0];
      if (path !== '/') { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
      if (finished) { page(410, text.closed); return; }
      if (req.method === 'GET' || req.method === 'HEAD') { page(200, ''); return; }
      if (req.method !== 'POST') { res.writeHead(405, { Allow: 'GET, POST' }); res.end(); return; }
      var body = '', tooLarge = false;
      req.setEncoding('utf8');
      req.on('data', function (chunk) {
        if (tooLarge) return;
        body += chunk;
        if (body.length > 8192) { tooLarge = true; page(413, text.badToken); try { req.destroy(); } catch (e) { /* Closed. */ } }
      });
      req.on('end', function () {
        if (tooLarge) return;
        if (finished) { page(410, text.closed); return; }
        if (checking) { page(429, text.busy); return; }
        var form = querystring.parse(body), sent = String(form.code || '').replace(/\s/g, '');
        if (sent !== code) {
          attempts++;
          if (attempts >= 5) { page(403, text.closed); end({ state: 'locked' }); return; }
          page(403, text.wrongCode); return;
        }
        var token = normalizeToken(String(form.token || ''));
        if (!token) { page(400, text.badToken); return; }
        checking = true;
        getUser(token).then(function (user) {
          checking = false;
          if (finished) { page(410, text.closed); return; }
          page(200, text.done.replace('{name}', user.username), true);
          end({ state: 'paired', token: token, username: user.username });
        }, function (error) {
          checking = false;
          page(error && error.code === 'auth_rejected' ? 401 : 502, error && error.code === 'auth_rejected' ? text.rejected : text.unavailable);
        });
      });
    });
    server.on('connection', function (socket) {
      sockets.push(socket);
      socket.on('close', function () { sockets = sockets.filter(function (other) { return other !== socket; }); });
    });
    function end(result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      // Let the last page reach the phone, then close every connection.
      setTimeout(function () {
        try { server.close(); } catch (e) { /* Not listening. */ }
        sockets.forEach(function (socket) { try { socket.destroy(); } catch (e) { /* Closed. */ } });
      }, result ? 1000 : 0);
      if (result) emit(result);
    }
    function listen(port, fallback) {
      server.once('error', function (error) {
        if (fallback && error && error.code === 'EADDRINUSE') { listen(0, false); return; }
        finished = true;
        emit(null, failure('pairing_unavailable', 'The TV could not open the pairing page.'));
      });
      server.listen(port, function () {
        if (finished) { try { server.close(); } catch (e) { /* Closed. */ } return; }
        var url = 'http://' + address + ':' + server.address().port + '/';
        emit({ state: 'ready', url: url, code: code, qr: qrRows(url), expiresIn: Math.round(PAIRING_TIME / 1000) });
        timer = setTimeout(function () { end({ state: 'expired' }); }, PAIRING_TIME);
      });
    }
    listen(PAIRING_PORT, PAIRING_PORT !== 0);
    return function () { end(null); };
  }

  function qrRows(text) {
    try {
      var qrcode = deps.qrcode || require('./qrcode.js');
      var qr = qrcode(0, 'M');
      qr.addData(text); qr.make();
      var rows = [], count = qr.getModuleCount();
      for (var r = 0; r < count; r++) {
        var row = '';
        for (var c = 0; c < count; c++) row += qr.isDark(r, c) ? '1' : '0';
        rows.push(row);
      }
      return rows;
    } catch (e) { return []; }
  }

  return { normalizeToken: normalizeToken, positiveId: positiveId, getUser: getUser, viewerToken: viewerToken,
    watch: watch, pairing: pairing, qrRows: qrRows, pairingPage: pairingPage };
}

module.exports = create;
module.exports.normalizeToken = normalizeToken;
module.exports.positiveId = positiveId;
