/**
 * Vortex — Pair Code Generator Server
 * ---------------------------------------------------------------
 * A lightweight, standalone Express app that:
 *   • Serves the static pairing site (public/)
 *   • Generates WhatsApp pairing codes via Baileys
 *   • Returns a `Vortex!<base64-gzip-creds>...` session string
 *     that the Vortex bot can decode & auto-connect with
 *
 * Deploy on Render / Cluvra as a Web Service.
 *   Build:  npm install
 *   Start:  node server.js
 * ---------------------------------------------------------------
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const pino = require('pino');

const app = express();
const PORT = process.env.PORT || 3000;

// Prevent transient async teardown errors inside third-party sockets from crashing Node.
process.on('unhandledRejection', (err) => {
  console.warn('Unhandled promise rejection (contained):', err?.message || err);
});

// Lazy-load @whiskeysockets/baileys (ESM in v7+) while keeping server.js CommonJS-compatible.
let baileysModulePromise = null;
function loadBaileys() {
  if (!baileysModulePromise) {
    baileysModulePromise = import('@whiskeysockets/baileys');
  }
  return baileysModulePromise;
}

// --- Middleware -------------------------------------------------------------
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  },
}));

// --- In-memory pair-session registry ---------------------------------------
const sessions = new Map();
const SESSION_TTL = 6 * 60 * 1000; // 6 min before auto-cleanup
const AUTH_PREFIX = 'ntando_auth_';

// --- Helpers ----------------------------------------------------------------
const authDir = (id) => path.join(os.tmpdir(), `${AUTH_PREFIX}${id}`);

function cleanupSessionFolder(id) {
  const dir = authDir(id);
  if (fs.existsSync(dir)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

function sweepOrphanAuthFolders(maxAgeMs = SESSION_TTL) {
  try {
    const tmp = os.tmpdir();
    const now = Date.now();
    for (const name of fs.readdirSync(tmp)) {
      if (!name.startsWith(AUTH_PREFIX)) continue;
      const id = name.slice(AUTH_PREFIX.length);
      if (sessions.has(id)) continue;
      const fullPath = path.join(tmp, name);
      try {
        const stat = fs.statSync(fullPath);
        if (maxAgeMs === 0 || now - stat.mtimeMs > maxAgeMs) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        }
      } catch (_) {}
    }
  } catch (_) {}
}

function closeSocketSafely(sock) {
  if (!sock) return;
  try { sock.ev?.removeAllListeners?.(); } catch (_) {}
  try { sock.ws?.removeAllListeners?.(); } catch (_) {}
  try { sock.end?.(undefined); } catch (_) {}
  try { sock.ws?.close?.(); } catch (_) {}
}

function enqueueDiskOp(entry, dir, fn) {
  const next = entry.saveQueue
    .then(async () => {
      if (entry.disposed) return undefined;
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      return await fn();
    })
    .catch((err) => {
      if (!entry.disposed && err?.code !== 'ENOENT') {
        console.warn(`[${entry.id}] Auth store error:`, err?.message || err);
      }
      return undefined;
    });
  entry.saveQueue = next;
  return next;
}

async function createSafeAuthState(entry, dir, useMultiFileAuthState) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const rawKeys = state.keys;

  const safeKeys = {
    ...rawKeys,
    get: (type, ids) => {
      if (entry.disposed) return Promise.resolve({});
      return rawKeys.get(type, ids).catch((err) => {
        if (!entry.disposed && err?.code !== 'ENOENT') {
          console.warn(`[${entry.id}] Auth key read error:`, err?.message || err);
        }
        return {};
      });
    },
    set: (data) => enqueueDiskOp(entry, dir, () => rawKeys.set(data)),
    clear: typeof rawKeys.clear === 'function'
      ? () => enqueueDiskOp(entry, dir, () => rawKeys.clear())
      : undefined,
  };

  if (typeof rawKeys.list === 'function') {
    safeKeys.list = async function* (type) {
      if (entry.disposed) return;
      try {
        for await (const item of rawKeys.list(type)) {
          if (entry.disposed) return;
          yield item;
        }
      } catch (err) {
        if (!entry.disposed && err?.code !== 'ENOENT') throw err;
      }
    };
  }

  if (typeof rawKeys.listIds === 'function') {
    safeKeys.listIds = async function* (type) {
      if (entry.disposed) return;
      try {
        for await (const itemId of rawKeys.listIds(type)) {
          if (entry.disposed) return;
          yield itemId;
        }
      } catch (err) {
        if (!entry.disposed && err?.code !== 'ENOENT') throw err;
      }
    };
  }

  return {
    state: { creds: state.creds, keys: safeKeys },
    saveCreds: () => enqueueDiskOp(entry, dir, () => saveCreds()),
  };
}

function disposeSession(id, { removeFromMap = true } = {}) {
  const entry = sessions.get(id);
  if (!entry) {
    cleanupSessionFolder(id);
    return Promise.resolve();
  }

  if (removeFromMap) sessions.delete(id);

  if (entry.disposePromise) {
    return entry.disposePromise;
  }

  entry.disposed = true;
  clearTimeout(entry.openTimer);
  clearTimeout(entry.reconnectTimer);
  clearTimeout(entry.cleanupTimer);
  clearTimeout(entry.fallbackPairTimer);
  entry.openTimer = null;
  entry.reconnectTimer = null;
  entry.cleanupTimer = null;
  entry.fallbackPairTimer = null;

  const sock = entry.sock;
  entry.sock = null;
  closeSocketSafely(sock);

  entry.disposePromise = (async () => {
    await Promise.allSettled([entry.saveQueue]);
    await new Promise((r) => setTimeout(r, 250));
    cleanupSessionFolder(id);
  })();

  return entry.disposePromise;
}

function scheduleConnectedCleanup(id, delayMs = 25_000) {
  const entry = sessions.get(id);
  if (!entry || entry.disposed || entry.cleanupScheduled) return;
  entry.cleanupScheduled = true;
  entry.cleanupTimer = setTimeout(async () => {
    const current = sessions.get(id);
    if (!current || current.disposed) return;
    if (current.sendPromise) {
      await Promise.race([
        current.sendPromise.catch(() => {}),
        new Promise((r) => setTimeout(r, 12_000)),
      ]);
    }
    await disposeSession(id, { removeFromMap: true });
  }, delayMs);
}

sweepOrphanAuthFolders(0);

setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of sessions.entries()) {
    if (now - entry.createdAt > SESSION_TTL) {
      disposeSession(id, { removeFromMap: true }).catch(() => {});
    }
  }
  sweepOrphanAuthFolders(SESSION_TTL);
}, 60 * 1000);

/**
 * Build the session string the Vortex bot expects.
 * Format:  Vortex!<base64(gzip(creds.json))>...
 * Decoded in index.js via:
 *   zlib.gunzipSync(Buffer.from(b64, 'base64')) → creds.json
 */
function buildSessionString(credsPath, credsObj, BufferJSON) {
  let raw = null;
  if (fs.existsSync(credsPath)) {
    raw = fs.readFileSync(credsPath);
  } else if (credsObj && BufferJSON) {
    raw = Buffer.from(JSON.stringify(credsObj, BufferJSON.replacer, 2));
  }
  if (!raw || !raw.length) return null;
  const gz = zlib.gzipSync(raw);
  const b64 = gz.toString('base64');
  return `Vortex!${b64}...`;
}

async function sendSessionStringToPhone(sock, phone, sessionString, jidNormalizedUser, entry) {
  if (!sock || !sessionString || !entry || entry.disposed) return false;

  const normalizedPhone = String(phone || '').replace(/\D/g, '');
  const ownJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
  const fallbackJid = normalizedPhone ? `${normalizedPhone}@s.whatsapp.net` : null;
  const targetJid = ownJid || fallbackJid;
  if (!targetJid) return false;

  const messages = [
    'Vortex 1.2 is back.',
    'For more info: https://lumorapp.app',
    sessionString,
  ];

  let sentIndex = 0;
  for (let attempt = 1; attempt <= 3 && sentIndex < messages.length; attempt += 1) {
    if (entry.disposed || entry.sock !== sock) return false;
    try {
      while (sentIndex < messages.length) {
        if (entry.disposed || entry.sock !== sock) return false;
        await sock.sendMessage(targetJid, { text: messages[sentIndex] });
        sentIndex += 1;
      }
      return true;
    } catch (err) {
      const msg = err?.message || String(err);
      const code = err?.data || err?.output?.statusCode || '';
      console.warn(
        `[${entry.id}] Failed to send session ID via WhatsApp (attempt ${attempt}/3): ${msg}${code ? ` (${code})` : ''}`
      );
      if (attempt < 3 && !entry.disposed && entry.sock === sock) {
        await new Promise((r) => setTimeout(r, attempt * 2500));
      }
    }
  }

  return sentIndex >= messages.length;
}

/**
 * Create a Baileys socket for a pairing session.
 * If the phone number is supplied and the session isn't registered yet,
 * we request a pairing code (8-digit) the user types into WhatsApp.
 */
async function createSocket(id, phone) {
  const entry = sessions.get(id);
  if (!entry || entry.disposed) return null;

  const dir = authDir(id);
  await Promise.allSettled([entry.saveQueue]);
  if (entry.disposed || !sessions.has(id)) return null;

  const baileys = await loadBaileys();
  if (entry.disposed || !sessions.has(id)) return null;

  const makeWASocket = baileys.makeWASocket || baileys.default;
  const {
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    jidNormalizedUser,
    BufferJSON,
  } = baileys;

  const { state, saveCreds } = await createSafeAuthState(entry, dir, useMultiFileAuthState);
  if (entry.disposed || !sessions.has(id)) return null;

  const versionResult = await Promise.race([
    fetchLatestBaileysVersion().catch(() => null),
    new Promise((r) => setTimeout(() => r(null), 5000)),
  ]);
  if (entry.disposed || !sessions.has(id)) return null;

  const logger = pino({ level: 'silent' });
  const socketConfig = {
    logger,
    browser: Browsers.macOS('Chrome'),
    auth: state,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    markOnlineOnConnect: false,
    defaultQueryTimeoutMs: 60000,
    getMessage: async () => undefined,
  };
  if (Array.isArray(versionResult?.version)) {
    socketConfig.version = versionResult.version;
  }

  const sock = makeWASocket(socketConfig);
  entry.sock = sock;

  const isCurrentSock = () => !entry.disposed && sessions.has(id) && entry.sock === sock;
  let pairingRequested = false;
  let pendingNotificationsResolved = false;
  let resolvePendingNotifications = null;
  const pendingNotificationsPromise = new Promise((resolve) => {
    resolvePendingNotifications = () => {
      if (!pendingNotificationsResolved) {
        pendingNotificationsResolved = true;
        resolve();
      }
    };
  });

  async function requestPairingNow() {
    if (!phone || state.creds.registered || entry.pairCode || pairingRequested || !isCurrentSock()) {
      return;
    }
    pairingRequested = true;
    clearTimeout(entry.fallbackPairTimer);
    entry.fallbackPairTimer = null;
    try {
      await new Promise((r) => setTimeout(r, 350));
      if (!isCurrentSock() || state.creds.registered || entry.pairCode) return;
      const code = await sock.requestPairingCode(phone);
      if (isCurrentSock()) {
        entry.pairCode = code;
        entry.status = 'pairing';
      }
    } catch (err) {
      pairingRequested = false;
      if (!isCurrentSock()) return;
      const msg = err?.message || String(err);
      // If socket dropped right while sending companion_hello, reconnect handler will retry cleanly.
      if (/connection closed/i.test(msg)) return;
      console.warn(`[${id}] Pairing code request failed:`, msg);
      entry.status = 'error';
    }
  }

  sock.ev.on('creds.update', () => {
    if (!isCurrentSock()) return;
    saveCreds();
  });

  sock.ev.on('connection.update', (update) => {
    if (!isCurrentSock()) return;
    const { connection, lastDisconnect, qr, receivedPendingNotifications } = update;

    if (receivedPendingNotifications) {
      resolvePendingNotifications();
    }

    if (qr && phone && !state.creds.registered && !entry.pairCode && !pairingRequested) {
      requestPairingNow();
    }

    if (connection === 'open') {
      if (entry.connectedHandled) return;
      entry.connectedHandled = true;
      clearTimeout(entry.fallbackPairTimer);
      entry.fallbackPairTimer = null;

      entry.openTimer = setTimeout(async () => {
        if (!isCurrentSock()) return;
        await safeSaveCredsWithRetries(entry, saveCreds, dir);
        if (!isCurrentSock()) return;

        const credsPath = path.join(dir, 'creds.json');
        const sessionString = buildSessionString(credsPath, state.creds, BufferJSON);
        entry.status = 'connected';
        entry.sessionString = sessionString;
        scheduleConnectedCleanup(id, 25_000);

        if (sessionString) {
          entry.sendPromise = (async () => {
            // Give Baileys 7+ time to finish LID session migration & initial sync before messaging self.
            await Promise.race([
              pendingNotificationsPromise,
              new Promise((r) => setTimeout(r, 2500)),
            ]);
            await new Promise((r) => setTimeout(r, 600));
            if (!isCurrentSock()) return false;
            const ok = await sendSessionStringToPhone(sock, phone, sessionString, jidNormalizedUser, entry);
            entry.waSent = ok;
            return ok;
          })();
        }
      }, 1200);
    } else if (connection === 'close') {
      clearTimeout(entry.fallbackPairTimer);
      entry.fallbackPairTimer = null;
      closeSocketSafely(sock);

      const code = lastDisconnect?.error?.output?.statusCode ?? lastDisconnect?.error?.data;
      const isLoggedOut = code === DisconnectReason.loggedOut || code === 401;

      if (isLoggedOut) {
        entry.status = 'logged_out';
        clearTimeout(entry.cleanupTimer);
        entry.cleanupScheduled = true;
        entry.cleanupTimer = setTimeout(() => {
          disposeSession(id, { removeFromMap: true }).catch(() => {});
        }, 10_000);
      } else if (!entry.disposed && !entry.connectedHandled) {
        entry.reconnectAttempts += 1;
        if (entry.reconnectAttempts > 8) {
          entry.status = 'error';
          entry.cleanupTimer = setTimeout(() => {
            disposeSession(id, { removeFromMap: true }).catch(() => {});
          }, 10_000);
        } else {
          entry.reconnectTimer = setTimeout(() => {
            if (sessions.has(id) && !entry.disposed && !entry.connectedHandled) {
              createSocket(id, phone).catch((err) => {
                console.warn(`[${id}] Reconnect failed:`, err?.message || err);
                const e = sessions.get(id);
                if (e && !e.disposed) e.status = 'error';
              });
            }
          }, 1500);
        }
      }
    }
  });

  // Fallback timer in case `qr` event doesn't fire before Noise settles
  if (phone && !state.creds.registered && !entry.pairCode) {
    entry.fallbackPairTimer = setTimeout(() => {
      if (isCurrentSock() && !pairingRequested && !state.creds.registered && !entry.pairCode) {
        requestPairingNow();
      }
    }, 3500);
  }

  return sock;
}

async function safeSaveCredsWithRetries(entry, saveCreds, dir) {
  await saveCreds();
  if (entry.disposed) return;
  const credsPath = path.join(dir, 'creds.json');
  if (!fs.existsSync(credsPath)) {
    await new Promise((r) => setTimeout(r, 400));
    if (!entry.disposed) await saveCreds();
  }
}

/* ============================================================= */
/*  Routes                                                        */
/* ============================================================= */

// --- Health check (Render / Cluvra) -----------------------------------------
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    uptime: process.uptime(),
    pairSessions: sessions.size,
    service: 'vortex-pair',
  });
});

// --- Start a pairing session ------------------------------------------------
app.post('/api/pair/request', async (req, res) => {
  try {
    let { phone } = req.body || {};
    if (!phone) return res.status(400).json({ error: 'Phone number is required.' });

    phone = String(phone).replace(/[^0-9]/g, '');
    if (phone.length < 8 || phone.length > 15) {
      return res.status(400).json({
        error: 'Please enter a valid phone number with country code (digits only).',
      });
    }

    const id = crypto.randomBytes(8).toString('hex');
    sessions.set(id, {
      id,
      phone,
      status: 'pending',
      pairCode: null,
      sessionString: null,
      waSent: false,
      createdAt: Date.now(),
      sock: null,
      disposed: false,
      connectedHandled: false,
      cleanupScheduled: false,
      reconnectAttempts: 0,
      openTimer: null,
      reconnectTimer: null,
      cleanupTimer: null,
      fallbackPairTimer: null,
      saveQueue: Promise.resolve(),
      sendPromise: null,
      disposePromise: null,
    });

    createSocket(id, phone).catch((err) => {
      console.warn(`[${id}] createSocket failed:`, err?.message || err);
      const entry = sessions.get(id);
      if (entry && !entry.disposed) entry.status = 'error';
    });

    res.json({
      sessionId: id,
      status: 'pending',
      message: 'Pairing session started. Poll /api/pair/status to get your code.',
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to start pairing session.', detail: err.message });
  }
});

// --- Poll pairing status ----------------------------------------------------
app.get('/api/pair/status', (req, res) => {
  const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
  const entry = sessions.get(sessionId);
  if (!entry) return res.status(404).json({ error: 'Session not found or expired.' });

  const response = {
    sessionId: entry.id,
    phone: entry.phone,
    status: entry.status,
    pairCode: entry.pairCode,
    sessionString: entry.sessionString,
    waSent: entry.waSent,
  };

  // Auto-cleanup once session string is delivered (wait for WA send + grace period)
  if (entry.status === 'connected' && entry.sessionString) {
    scheduleConnectedCleanup(sessionId, 25_000);
  }

  res.json(response);
});

// --- Cancel a pairing session ----------------------------------------------
app.post('/api/pair/cancel', (req, res) => {
  const raw = (req.query.sessionId ? req.query : req.body) || {};
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
  if (sessionId && sessions.has(sessionId)) {
    disposeSession(sessionId, { removeFromMap: true }).catch(() => {});
  }
  res.json({ ok: true });
});

// --- Render deploy blueprint (handy YAML for the bot itself) ---------------
app.get('/api/deploy/render', (_req, res) => {
  const yaml = `services:
  - type: web
    name: vortex
    runtime: node
    plan: free
    region: oregon
    branch: main
    repo: https://github.com/mxgamecoder/vortex-pair-site
    buildCommand: npm install
    startCommand: node server.js
    healthCheckPath: /health
    autoDeploy: true
    envVars:
      - key: SESSION_ID
        sync: false
      - key: RENDER
        value: "true"
`;
  res.type('text/yaml').send(yaml);
});

// --- Fallback to index.html for any non-API route ---------------------------
app.get(/^\/(?!api|health).*/, (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// --- Start ------------------------------------------------------------------
app.listen(PORT, () => {
  console.log(`⚡ Vortex Pair Site running on port ${PORT}`);
  console.log(`   → http://localhost:${PORT}`);
});