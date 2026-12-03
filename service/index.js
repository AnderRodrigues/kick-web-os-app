'use strict';
var https = require('https');
var zlib = require('zlib');
var Service = require('webos-service');
var service = new Service('com.anderrodrigues.kick.service');
var pending = Object.create(null);
var activeRequests = 0;
// Reuse TLS connections between channel, replay and status lookups on the same host.
var agent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 6, maxFreeSockets: 2 });
// maxFreeSockets is per origin. Channel-specific CDN hosts must not grow the idle pool.
agent.on('free', function () {
  var free = [];
  Object.keys(agent.freeSockets).forEach(function (origin) {
    agent.freeSockets[origin].forEach(function (socket) { if (!socket.destroyed) free.push(socket); });
  });
  for (var i = 0; i < free.length - 2; i++) free[i].destroy();
});

function titleText(value, fallback, limit) {
  var text = String(value || fallback || '');
  // Some TV builds omit ICU normalization; keep readable text on those builds.
  if (typeof text.normalize === 'function') text = text.normalize('NFKC');
  // Node 0.12 has no Array.from. Count code points without splitting emoji.
  var end = 0, count = 0;
  while (end < text.length && count < (limit || 200)) {
    var first = text.charCodeAt(end++), second = text.charCodeAt(end);
    if (first >= 0xD800 && first <= 0xDBFF && second >= 0xDC00 && second <= 0xDFFF) end++;
    count++;
  }
  return text.slice(0, end);
}

// Errors carry a stable code that the app translates; the message is an English fallback.
function failure(code, message, params) {
  var error = new Error(message);
  error.code = code;
  error.params = params || {};
  return error;
}

function errorReply(error) {
  // Only failure() errors carry a code; any other exception maps to a fixed internal code.
  var known = error && typeof error.code === 'string' && error.params;
  return { returnValue: false, errorCode: known ? error.code : 'internal', errorParams: known ? error.params : {},
    errorText: known ? error.message : 'The data from Kick could not be processed.' };
}

function respond(message, data) {
  try { message.respond(data); } catch (e) { /* The requesting app may have closed. */ }
}

function imageURL(value) {
  if (value && typeof value === 'object') value = value.src || value.url;
  return typeof value === 'string' && value.length < 2048 &&
    /^https:\/\/(?:files|images)\.kick\.com\/[^\s#]+$/.test(value) ? value : '';
}

function mediaURL(value) {
  return typeof value === 'string' && value.length < 4096 &&
    /^https:\/\/(?:stream\.kick\.com|(?:[a-z0-9-]+\.)+live-video\.net)\/[^\s?#]+\.m3u8(?:\?[^\s#]*)?$/.test(value) ? value : '';
}

function getText(hostname, path, background) {
  var key = hostname + path;
  if (pending[key]) return pending[key];
  // Background status checks leave two request slots for opening a channel/video.
  if (activeRequests >= (background ? 4 : 6)) return Promise.reject(failure('busy', 'Another request is in progress. Try again shortly.'));
  activeRequests++;
  var work = new Promise(function (resolve, reject) {
    var completed = false, retried = false;
    var timer, req = null, inflater = null;
    function finish(error, data) {
      if (completed) return;
      completed = true;
      clearTimeout(timer);
      if (inflater && typeof inflater.destroy === 'function') { try { inflater.destroy(); } catch (e) { /* Already destroyed. */ } }
      if (error) {
        if (req) req.abort();
        reject(error);
      } else resolve(data);
    }
    function attempt() {
      var responded = false;
      // No caller-supplied host, redirects, credentials, or disabled TLS checks.
      req = https.get({ hostname: hostname, path: path, agent: retried ? false : agent,
        headers: { Accept: '*/*', 'Accept-Encoding': 'gzip', 'Cache-Control': 'no-cache' } }, function (res) {
        responded = true;
        if (res.statusCode !== 200) {
          finish(failure('http', 'Kick API: HTTP ' + res.statusCode, { status: res.statusCode }));
          return;
        }
        var encoding = String(res.headers && res.headers['content-encoding'] || '').trim().toLowerCase();
        var body = '', bytes = 0;
        var stream = res;
        if (encoding === 'gzip' || encoding === 'x-gzip') {
          // Compressed transfers are inflated incrementally with backpressure; the 1 MiB limit applies to inflated text.
          inflater = stream = zlib.createGunzip();
          inflater.on('error', function () { finish(failure('decode', 'The response from Kick could not be decoded.')); });
          res.pipe(inflater);
        } else if (encoding && encoding !== 'identity') {
          finish(failure('decode', 'Unsupported content encoding.'));
          return;
        }
        stream.setEncoding('utf8');
        stream.on('data', function (chunk) {
          if (completed) return;
          bytes += Buffer.byteLength(chunk, 'utf8');
          if (bytes > 1048576) {
            finish(failure('too_large', 'The response from Kick is too large.'));
          } else body += chunk;
        });
        res.on('error', function (error) { finish(failure('transfer', error && error.message || 'Transfer failed.')); });
        res.on('aborted', function () { finish(failure('aborted', 'The transfer was interrupted. Try again.')); });
        stream.on('end', function () {
          finish(null, body);
        });
      });
      req.on('error', function (error) {
        // A kept-alive socket may have been closed by the server; retry once on a fresh connection.
        var reset = error && (error.code === 'ECONNRESET' || error.code === 'EPIPE' || error.message === 'socket hang up');
        if (!completed && !responded && !retried && reset) { retried = true; attempt(); return; }
        finish(failure('connect', 'Could not connect to Kick.'));
      });
    }
    attempt();
    timer = setTimeout(function () {
      finish(failure('timeout', 'Kick did not respond in time. Try again.'));
    }, 12000);
  });
  pending[key] = work.then(function (data) {
    activeRequests--; delete pending[key]; return data;
  }, function (error) {
    activeRequests--; delete pending[key]; throw error;
  });
  return pending[key];
}

function getJSON(path, background) {
  return getText('kick.com', '/api/v2/channels/' + path, background).then(function (body) {
    try { return JSON.parse(body); }
    catch (e) { throw failure('invalid_data', 'Kick returned invalid data.'); }
  });
}

service.register('statuses', function (message) {
  var channels = message.payload && message.payload.channels;
  if (!Array.isArray(channels) || !channels.length || channels.length > 6 || channels.some(function (name, i) {
    return typeof name !== 'string' || !/^[a-z0-9_-]{1,25}$/.test(name) || channels.indexOf(name) !== i;
  })) {
    respond(message, errorReply(failure('invalid_channels', 'Invalid channel list.'))); return;
  }
  var next = 0, statuses = [];
  function worker() {
    var index = next++;
    if (index >= channels.length) return Promise.resolve();
    var name = channels[index];
    return getJSON(name, true).then(function (channel) {
      if (!channel || channel.slug !== name) throw new Error('channel');
      statuses[index] = { channel: name, live: !!(channel.livestream && channel.livestream.is_live === true) };
    }).catch(function () { statuses[index] = { channel: name, live: null }; }).then(worker);
  }
  Promise.all([worker(), worker()]).then(function () {
    respond(message, { returnValue: true, statuses: statuses });
  }).catch(function () { respond(message, errorReply(failure('statuses_unavailable', 'Channel status is not available.'))); });
});

service.register('prepare', function (message) {
  var source = mediaURL(message.payload && message.payload.url);
  if (!source) {
    respond(message, errorReply(failure('bad_url', 'Video address not allowed.')));
    return;
  }
  // Split only after the exact HTTPS host allowlist has accepted the source.
  // Avoid WHATWG URL (absent in Node 0.12) and legacy parser host ambiguities.
  var parts = source.match(/^https:\/\/([^/]+)(\/.*)$/), path;
  try {
    // Encode unsafe characters once, preserving signed query strings and existing escapes.
    path = encodeURI(parts[2]).replace(/%25([a-f0-9]{2})/gi, '%$1');
  } catch (e) {
    respond(message, errorReply(failure('bad_url', 'Video address not allowed.')));
    return;
  }
  getText(parts[1], path).then(function (body) {
    if (body.trim().indexOf('#EXTM3U') !== 0) throw failure('bad_playlist', 'Invalid video playlist.');
    var variants = [], lines = body.split(/\r?\n/), audio = Object.create(null);
    lines.forEach(function (line) {
      if (line.indexOf('#EXT-X-MEDIA:') !== 0 || !/(?:[:,])TYPE=AUDIO(?:,|$)/.test(line)) return;
      var group = line.match(/(?:[:,])GROUP-ID="([^"]{1,128})"/);
      if (group) audio[group[1]] = audio[group[1]] === false || /(?:[:,])URI=/.test(line) ? false : true;
    });
    function variantURL(value) {
      if (!value || value.length >= 4096 || /[\s\\#]/.test(value)) return '';
      if (/^https:\/\//.test(value)) return mediaURL(value);
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) return '';
      var relative = value.charAt(0) === '/' ? value : parts[2].split('?')[0].replace(/[^/]*$/, '') + value;
      var query = relative.indexOf('?'), suffix = query < 0 ? '' : relative.slice(query);
      var segments = (query < 0 ? relative : relative.slice(0, query)).split('/'), normalized = [];
      segments.forEach(function (part) { if (part === '..') normalized.pop(); else if (part && part !== '.') normalized.push(part); });
      return mediaURL('https://' + parts[1] + '/' + normalized.join('/') + suffix);
    }
    for (var i = 0; i < lines.length && variants.length < 64; i++) {
      var line = lines[i];
      if (line.indexOf('#EXT-X-STREAM-INF:') !== 0) continue;
      var size = line.match(/(?:[:,])RESOLUTION=(\d+)x(\d+)/);
      var bps = line.match(/(?:[:,])BANDWIDTH=(\d+)/);
      var fps = line.match(/(?:[:,])FRAME-RATE=([\d.]+)/), group = line.match(/(?:[:,])AUDIO="([^"]{1,128})"/);
      var next = i + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      var url = next < lines.length ? variantURL(lines[next].trim()) : '';
      if (size && bps && +size[1] > 0 && +size[2] > 0 && +bps[1] > 0 && +bps[1] <= 200000000 && +size[1] <= 3840 && +size[2] <= 2160 && url) {
        var rate = fps ? +fps[1] : 0;
        if (!variants.some(function (v) { return v.url === url; })) variants.push({ width: +size[1], height: +size[2], bitrate: +bps[1],
          fps: isFinite(rate) && rate > 0 && rate <= 240 ? rate : 0, url: url, manual: !/(?:[:,])AUDIO=/.test(line) || !!group && (line.match(/(?:[:,])AUDIO=/g) || []).length === 1 && audio[group[1]] === true });
      }
    }
    variants.sort(function (a, b) { return b.height - a.height || b.width - a.width || b.fps - a.fps || b.bitrate - a.bitrate; });
    respond(message, { returnValue: true, best: variants[0] || null, variants: variants });
  }).catch(function (e) { respond(message, errorReply(e)); });
});

function numericId(value) {
  return typeof value === 'number' && isFinite(value) && value > 0 && value <= 9007199254740991 && Math.floor(value) === value ? value : null;
}

function publicVideos(recordings, identity) {
  return Array.isArray(recordings) ? recordings.filter(function (v) {
      return v && !v.is_live && v.video && v.video.is_private === false &&
        !v.video.deleted_at && !v.video.is_pruned && v.video.status === 'public' && mediaURL(v.source) &&
        (!identity || String(v.video.uuid || v.video.id || v.id || '') === identity);
    }).slice(0, identity ? 1 : 30).map(function (v) {
      var length = Number(v.duration);
      var id = String(v.video.uuid || v.video.id || v.id || '');
      // An empty title lets the app supply its localized "Replay" label.
      return { id: /^[a-z0-9-]{1,64}$/.test(id) ? id : '', title: titleText(v.session_title, ''),
        url: mediaURL(v.source), date: String(v.created_at || '').slice(0, 10),
        thumbnail: imageURL(v.thumbnail),
        duration: isFinite(length) && length > 0 ? Math.min(length / 1000, 2592000) : 0 };
    }) : [];
}

service.register('replay', function (message) {
  var payload = message.payload || {}, slug = payload.channel, id = payload.id;
  if (typeof slug !== 'string' || !/^[a-z0-9_-]{1,25}$/.test(slug) || typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id)) {
    respond(message, errorReply(failure('invalid_replay', 'Invalid replay identity.'))); return;
  }
  getJSON(slug + '/videos', payload.background === true).then(function (recordings) {
    if (!Array.isArray(recordings)) throw failure('videos_unavailable', 'The replay list is not available.');
    var found = publicVideos(recordings, id)[0];
    respond(message, { returnValue: true, video: found || null });
  }).catch(function (error) { respond(message, errorReply(error)); });
});

service.register('channel', function (message) {
  var slug = message.payload && message.payload.channel;
  if (typeof slug !== 'string' || !/^[a-z0-9_-]{1,25}$/.test(slug)) {
    respond(message, errorReply(failure('invalid_channel', 'Invalid channel name.')));
    return;
  }
  // A private marker distinguishes an internal replay-list failure from any object Kick might return.
  var failedVideos = {};
  Promise.all([getJSON(slug), getJSON(slug + '/videos').catch(function (e) {
    return { marker: failedVideos, error: e };
  })]).then(function (results) {
    var channel = results[0];
    if (!channel || channel.slug !== slug) throw failure('wrong_channel', 'Kick did not return the requested channel.');
    var live = channel.livestream;
    var source = mediaURL(channel.playback_url);
    var recordings = results[1];
    var videos = publicVideos(recordings);
    var videosError = Array.isArray(recordings) ? null :
      recordings && recordings.marker === failedVideos ? recordings.error : failure('videos_unavailable', 'The replay list is not available.');
    respond(message, { returnValue: true, channel: slug,
      live: live && live.is_live === true && source ? {
        title: titleText(live.session_title, slug), url: source, isLive: true,
        // Numeric ids let a signed-in viewer connection count watch time for this live session.
        channelId: numericId(channel.id), livestreamId: numericId(live.id)
      } : null,
      videos: videos,
      videosError: videosError ? errorReply(videosError) : null });
  }).catch(function (e) {
    respond(message, errorReply(e));
  });
});

// Free-text channel search. Accepts names, @names and kick.com channel links; returns at most
// 20 channel identities (slug, display name, live, verified). No thumbnails or media URLs.
function searchQuery(value) {
  if (typeof value !== 'string' || value.length > 200) return '';
  var text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().toLowerCase();
  var link = text.match(/^(?:https?:\/\/)?(?:www\.)?kick\.com\/([a-z0-9_-]{1,25})\/?(?:[?#].*)?$/);
  if (link) return link[1];
  text = text.replace(/^@+/, '').replace(/\s+/g, ' ');
  return text.length >= 1 && text.length <= 50 ? text : '';
}

function channelIdentity(item, slug) {
  var user = item.user && typeof item.user === 'object' ? item.user : {};
  var name = typeof user.username === 'string' && user.username.length <= 100 ? user.username : slug;
  return { channel: slug, name: titleText(name, slug, 50),
    live: item.isLive === true || !!(item.livestream && item.livestream.is_live === true), verified: !!item.verified };
}

function searchResults(data) {
  var channels = data && Array.isArray(data.channels) ? data.channels : [], seen = Object.create(null), results = [];
  for (var i = 0; i < channels.length && results.length < 20; i++) {
    var item = channels[i], slug = item && item.slug;
    // Only explicitly unbanned channels with a valid identity are offered.
    if (typeof slug !== 'string' || !/^[a-z0-9_-]{1,25}$/.test(slug) || seen[slug] || item.is_banned !== false) continue;
    seen[slug] = true;
    results.push(channelIdentity(item, slug));
  }
  return results;
}

service.register('search', function (message) {
  var query = searchQuery(message.payload && message.payload.query);
  if (!query) { respond(message, errorReply(failure('invalid_query', 'Enter a channel name to search.'))); return; }
  function lookup(text) {
    var encoded;
    // A lone surrogate cannot be URI-encoded; reject it instead of throwing out of the handler.
    try { encoded = encodeURIComponent(text); } catch (e) { return Promise.reject(failure('invalid_query', 'Enter a channel name to search.')); }
    return getText('kick.com', '/api/search?searched_word=' + encoded).then(function (body) {
      try { return searchResults(JSON.parse(body)); }
      catch (e) { throw failure('invalid_data', 'Kick returned invalid data.'); }
    });
  }
  var compact = query.replace(/ /g, '');
  lookup(query).then(function (results) {
    // "la cobra" finds nothing while "lacobra" matches the channel slug.
    return results.length || compact === query ? results : lookup(compact);
  }).then(function (results) {
    if (results.length || !/^[a-z0-9_-]{1,25}$/.test(compact)) return results;
    // An exact username can exist although search does not index it yet.
    return getJSON(compact).then(function (channel) {
      return channel && channel.slug === compact && channel.is_banned !== true ? [channelIdentity(channel, compact)] : [];
    }, function (error) {
      if (error && error.code === 'http' && error.params && error.params.status === 404) return [];
      throw error;
    });
  }).then(function (results) {
    // An exact slug match is the most likely intent; keep Kick's order for the rest.
    // Filter instead of sort: Node 0.12's sort is not stable for longer arrays.
    var exact = results.filter(function (item) { return item.channel === compact; });
    respond(message, { returnValue: true, query: query,
      results: exact.concat(results.filter(function (item) { return item.channel !== compact; })) });
  }).catch(function (error) { respond(message, errorReply(error)); });
});

// Kick account: the session token is paired from a phone on the local network (or typed on the TV),
// stored by the app, and passed back for each live stream so Kick counts the watch time.
// The account module (and Node's http, tls, os and crypto) only load when these features are used.
var accountModule = null;
function account() { return accountModule || (accountModule = require('./account.js')()); }
var subscriptions = Object.create(null), subscriptionCount = 0;

function keepAlive(name) {
  // A JS service exits when idle; an open activity keeps it running while the TV subscribes.
  var manager = service.activityManager, activity = null, released = false;
  function complete(value) { try { manager.complete(value, function () {}); } catch (e) { /* Activity already ended. */ } }
  if (manager && typeof manager.create === 'function') {
    try { manager.create(name, function (value) { if (released) complete(value); else activity = value; }); } catch (e) { /* Keep working without it. */ }
  }
  return function () { if (released) return; released = true; if (activity) complete(activity); };
}

function subscriptionKey(message) {
  if (message && message.uniqueToken) return String(message.uniqueToken);
  if (!message.__kickKey) message.__kickKey = 'local-' + (++subscriptionCount);
  return message.__kickKey;
}

function endSubscription(message) {
  var key = subscriptionKey(message), entry = subscriptions[key];
  if (!entry) return;
  delete subscriptions[key];
  entry.stop(); entry.release();
}

// One subscription per kind: a newer pairing or watch request replaces the older one.
function startSubscription(kind, message, start) {
  Object.keys(subscriptions).forEach(function (key) {
    var entry = subscriptions[key];
    if (entry.kind !== kind) return;
    delete subscriptions[key];
    entry.stop(); entry.release();
    respond(entry.message, { returnValue: true, state: 'replaced' });
  });
  var key = subscriptionKey(message), release = keepAlive('kick-' + kind), entry = { kind: kind, message: message, release: release, stop: function () {} };
  subscriptions[key] = entry;
  entry.stop = start(function (data, error) {
    if (subscriptions[key] !== entry) return;
    respond(message, error ? errorReply(error) : (data.returnValue = true, data));
    if (error || data.state === 'paired' || data.state === 'expired' || data.state === 'locked' || data.state === 'auth_failed') {
      delete subscriptions[key];
      release();
    }
  }) || function () {};
}

service.register('session', function (message) {
  var token = account().normalizeToken(message.payload && message.payload.token);
  if (!token) { respond(message, errorReply(failure('invalid_token', 'This is not a valid session_token value.'))); return; }
  account().getUser(token).then(function (user) {
    respond(message, { returnValue: true, token: token, username: user.username });
  }).catch(function (error) { respond(message, errorReply(error)); });
});

service.register('pairing', function (message) {
  if (!message.isSubscription) { respond(message, errorReply(failure('needs_subscription', 'Subscribe to receive pairing updates.'))); return; }
  var lang = message.payload && message.payload.lang === 'pt' ? 'pt' : 'en';
  startSubscription('pairing', message, function (emit) { return account().pairing({ lang: lang }, emit); });
}, endSubscription);

service.register('watch', function (message) {
  var payload = message.payload || {}, token = account().normalizeToken(payload.token);
  var channelId = numericId(payload.channelId), livestreamId = numericId(payload.livestreamId);
  if (!token) { respond(message, errorReply(failure('invalid_token', 'This is not a valid session_token value.'))); return; }
  if (!channelId || !livestreamId) { respond(message, errorReply(failure('invalid_live', 'This live stream cannot count watch time.'))); return; }
  if (!message.isSubscription) { respond(message, errorReply(failure('needs_subscription', 'Subscribe to receive watch updates.'))); return; }
  startSubscription('watch', message, function (emit) {
    return account().watch({ token: token, channelId: channelId, livestreamId: livestreamId }, function (data) { emit(data); });
  });
}, endSubscription);
