// Connects the planner page to /api/planner: sign-in, live posts, images and AI drafts.
// The page was written against window.claude.use(...), so the same small interface is kept here.
(function () {
  'use strict';
  var API = '/api/planner?action=';
  var POLL = 5000, POLL_IDLE = 60000, IDLE_AFTER = 10 * 60000;
  var IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], MAX_IMAGE = 3.9 * 1024 * 1024;

  function fail(code) { var e = new Error(code); e.code = code; return e; }

  function call(action, options) {
    return fetch(API + action, Object.assign({ credentials: 'same-origin', cache: 'no-store' }, options)).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (res.ok) return body;
        if (res.status === 401 && body.error === 'signed_out') showLogin();
        var e = fail(body.error || 'server_error'); e.status = res.status; throw e;
      });
    });
  }
  function send(action, body) {
    return call(action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  function wait(ms) { return new Promise(function (done) { setTimeout(done, ms); }); }
  // A dropped connection or a server hiccup is tried again before the page reports a failure.
  function sendSafely(action, body, tries) {
    return send(action, body).catch(function (e) {
      if ((e.status && e.status < 500) || tries <= 1) throw e;
      return wait(1200).then(function () { return sendSafely(action, body, tries - 1); });
    });
  }

  // ---- sign-in ----
  var gate = document.getElementById('gate'), form = document.getElementById('gate-form'), gateNote = document.getElementById('gate-note');
  function showLogin() {
    // A dialog left open would sit above the sign-in form.
    document.querySelectorAll('dialog[open]').forEach(function (d) { d.close(); });
    gate.hidden = false;
    document.documentElement.classList.add('gated');
    var name = document.getElementById('gate-name');
    try { name.value = name.value || localStorage.getItem('lumina-planner-name') || ''; } catch (e) {}
    (name.value ? document.getElementById('gate-pass') : name).focus();
  }
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var button = document.getElementById('gate-go'), name = document.getElementById('gate-name').value.trim();
    button.disabled = true; gateNote.textContent = 'Signing in…';
    send('login', { name: name, password: document.getElementById('gate-pass').value }).then(function () {
      try { localStorage.setItem('lumina-planner-name', name); } catch (e) {}
      location.reload();
    }).catch(function (e) {
      button.disabled = false;
      gateNote.textContent = e.code === 'wrong_password' ? 'That password is not right. Try again.'
        : e.code === 'too_many_tries' ? 'Too many tries. Wait 15 minutes, then try again.'
        : e.code === 'name_needed' ? 'Enter your name first.'
        : 'Could not sign in. Try again in a moment.';
    });
  });
  document.getElementById('sign-out').addEventListener('click', function () {
    send('logout', {}).then(function () { location.reload(); }).catch(function () {});
  });

  var session = call('session').then(function (me) {
    window.plannerPhones = me.phones || {};
    gate.hidden = true;
    document.documentElement.classList.remove('gated');
    return me;
  }).catch(function (e) {
    if (e.code !== 'signed_out') { showLogin(); gateNote.textContent = 'The planner cannot be reached right now. Try again in a moment.'; }
    return new Promise(function () {}); // the page stays idle behind the sign-in form
  });

  // ---- live data ----
  var docs = { posts: {}, notices: {} }, rev = '', loaded = false, listeners = [], writes = 0, writeCount = 0;
  var timer = null, polling = false, lastActive = Date.now();

  function emit(only) {
    listeners.forEach(function (l) {
      if (only && l.collection !== only) return;
      var list = Object.keys(docs[l.collection]).map(function (id) {
        return { id: id, data: function () { return docs[l.collection][id]; } };
      });
      l.next({ docs: list, empty: !list.length, metadata: { fromCache: false } });
    });
  }
  function poll() {
    clearTimeout(timer);
    if (polling || document.hidden) return;
    polling = true;
    var before = writeCount;
    call('state&rev=' + encodeURIComponent(rev)).then(function (res) {
      // A reply that crossed one of this page's own saves may be older than what is on screen: ask again.
      if (writes || before !== writeCount) return;
      rev = res.rev;
      if (res.unchanged) return;
      ['posts', 'notices'].forEach(function (c) {
        docs[c] = {};
        res[c].forEach(function (d) { docs[c][d.id] = d.data; });
      });
      loaded = true;
      emit();
      offerImport();
    }).catch(function (e) {
      if (!loaded && e.code !== 'signed_out') listeners.forEach(function (l) { l.error(e); });
    }).then(function () {
      polling = false;
      timer = setTimeout(poll, Date.now() - lastActive > IDLE_AFTER ? POLL_IDLE : POLL);
    });
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden && listeners.length) { lastActive = Date.now(); poll(); } });
  ['pointerdown', 'keydown'].forEach(function (type) {
    document.addEventListener(type, function () {
      var idle = Date.now() - lastActive > IDLE_AFTER;
      lastActive = Date.now();
      if (idle && listeners.length) poll();
    }, true);
  });
  window.addEventListener('beforeunload', function (event) { if (writes) event.preventDefault(); });

  function write(op, collection, id, data) {
    writes++; writeCount++;
    return sendSafely('write', { op: op, collection: collection, id: id, data: data }, 3).then(function (res) {
      var all = docs[collection];
      if (op === 'delete') delete all[id];
      else all[id] = op === 'update' ? Object.assign({}, all[id], data) : data;
      return res;
    }).then(function (res) { writes--; emit(collection); return res; }, function (e) { writes--; throw e; });
  }
  function newId() {
    var bytes = crypto.getRandomValues(new Uint8Array(10));
    return Array.prototype.map.call(bytes, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  function ref(collection, id) {
    return {
      id: id,
      set: function (data) { return write('set', collection, id, data); },
      update: function (data) { return write('update', collection, id, data); },
      delete: function () { return write('delete', collection, id); }
    };
  }
  var db = {
    doc: function (path) { var p = path.split('/'); return ref(p[0], p[1]); },
    collection: function (name) {
      return {
        doc: function (id) { return ref(name, id || newId()); },
        onSnapshot: function (next, error) {
          listeners.push({ collection: name, next: next, error: error || function () {} });
          if (loaded) emit(name); else poll();
        }
      };
    }
  };

  // ---- images: anything too large or in another format is redrawn as a JPEG first ----
  function fit(blob) {
    if (blob.size <= MAX_IMAGE && IMAGE_TYPES.indexOf(blob.type) >= 0) return Promise.resolve(blob);
    return createImageBitmap(blob).catch(function () { throw fail('unsupported_type'); }).then(function (bitmap) {
      var scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height)), canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
      var ctx = canvas.getContext('2d');
      ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      return new Promise(function (done, reject) {
        canvas.toBlob(function (out) { if (out && out.size <= MAX_IMAGE) done(out); else reject(fail('too_large')); }, 'image/jpeg', 0.86);
      });
    });
  }
  function putImage(blob, id) {
    return call('image' + (id ? '&id=' + id : ''), { method: 'POST', headers: { 'Content-Type': blob.type }, body: blob });
  }

  // ---- first-time import, shown only while the planner is empty ----
  var importing = false;
  function offerImport() {
    var box = document.getElementById('import-box');
    if (!importing) box.hidden = Object.keys(docs.posts).length > 0;
  }
  document.getElementById('import-file').addEventListener('change', function () {
    var file = this.files[0], note = document.getElementById('import-note'), input = this;
    if (!file) return;
    importing = true; input.disabled = true; note.textContent = 'Reading the file…';
    file.text().then(function (text) {
      var pack;
      try { pack = JSON.parse(text); } catch (e) { throw fail('bad_data'); }
      if (!pack || !Array.isArray(pack.docs) || !Array.isArray(pack.images)) throw fail('bad_data');
      return pack.images.reduce(function (chain, image, i) {
        return chain.then(function () {
          note.textContent = 'Copying image ' + (i + 1) + ' of ' + pack.images.length + '…';
          return fetch('data:' + image.type + ';base64,' + image.base64);
        }).then(function (res) { return res.blob(); }).then(function (blob) { return putImage(blob, image.id); });
      }, Promise.resolve()).then(function () {
        note.textContent = 'Copying the posts…';
        return send('import', { docs: pack.docs });
      });
    }).then(function () { location.reload(); }).catch(function (e) {
      importing = false; input.disabled = false; input.value = '';
      note.textContent = e.code === 'not_empty' ? 'This planner already has posts, so nothing was imported.'
        : e.code === 'bad_data' ? 'That is not a planner file. Choose the planner import file.'
        : 'The import stopped. Choose the file again to retry.';
    });
  });

  var caps = {
    db: function () { return db; },
    user: function (me) {
      return {
        id: function () { return Promise.resolve(me.id); },
        me: function () { return Promise.resolve({ name: me.name }); },
        can: function () { return Promise.resolve(true); },
        profiles: function (ids) {
          // Names come from the status changes and notes that people signed in here have made.
          var names = {}; names[me.id] = { name: me.name };
          Object.keys(docs.notices).forEach(function (k) { var n = docs.notices[k]; if (n.by && n.byName && !names[n.by]) names[n.by] = { name: n.byName }; });
          var out = {}; ids.forEach(function (id) {
            out[id] = names[id] || (id.indexOf('n_') === 0 ? { name: id.slice(2).replace(/(^|-)(.)/g, function (m, dash, c) { return (dash ? ' ' : '') + c.toUpperCase(); }) } : undefined);
          });
          return Promise.resolve(out);
        }
      };
    },
    sample: function (me) {
      return me.ai ? function (prompt, options) {
        return send('draft', { prompt: prompt }).then(function (res) {
          if (options && options.onText) options.onText({ text: res.text });
          return res;
        });
      } : null;
    },
    assets: function () { return { upload: function (blob) { return fit(blob).then(function (b) { return putImage(b); }); } }; }
  };
  window.claude = { use: function (name) { return session.then(function (me) { return caps[name] ? caps[name](me) : null; }); } };
})();
