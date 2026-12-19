require('./env');

const express = require('express');
const { MongoClient } = require('mongodb');
const fs = require('fs');
const { spawn } = require('child_process');

const registry = require('./deck-registry');
const api = require('./moxfield-api');
const chrome = require('./chrome');
const { colorFor } = require('./colors');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
// Keep the local dashboard private by default; opt into LAN access explicitly with HOST=0.0.0.0.
const HOST = process.env.HOST || '127.0.0.1';
const MONGO_URL = process.env.MONGO_URL || 'mongodb://localhost:27017';
const DB_NAME = process.env.DB_NAME || 'moxfield_tracker';
const DEFAULT_USER = process.env.MOXFIELD_USER || null;

app.use(express.json());

// Static assets, with no-cache on HTML so a code change is never masked by a
// stale page in the browser. Everything else can cache normally.
app.use(
  express.static('public', {
    setHeaders: (res, path) => {
      if (path.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  })
);

// Reuse one MongoDB connection pool for the lifetime of the server. Creating
// and closing a client for every dashboard request adds latency and can exhaust
// MongoDB connection limits when the UI loads history and decks concurrently.
let mongoClient;
let mongoConnectPromise;

async function getDb() {
  if (!mongoClient) mongoClient = new MongoClient(MONGO_URL, {
    serverSelectionTimeoutMS: 10000,
    maxPoolSize: 10,
  });
  if (!mongoConnectPromise) {
    mongoConnectPromise = mongoClient.connect().catch((err) => {
      mongoConnectPromise = null;
      throw err;
    });
  }
  await mongoConnectPromise;
  return mongoClient.db(DB_NAME);
}

async function withDb(fn) {
  return fn(await getDb());
}

/** Snapshots may predate the `vendor` field; those were scraped as Card Kingdom. */
const LEGACY_VENDOR = 'cardkingdom';

/**
 * Reduce a snapshot to one vendor's totals.
 *
 * Newer snapshots carry a `vendors` map with every storefront's total. Older
 * ones only have `prices`, taken from the deck page's displayed total, which was
 * whatever storefront the browser had selected — in practice Card Kingdom.
 */
function pricesForVendor(snapshot, vendor) {
  if (snapshot.vendors) {
    const out = {};
    for (const [name, values] of Object.entries(snapshot.vendors)) {
      if (typeof values[vendor] === 'number') out[name] = values[vendor];
    }
    return out;
  }

  // Older snapshots have no vendor field or vendor-specific breakdown.
  // Include their historical prices rather than assuming Card Kingdom.
  if (!snapshot.vendor) {
    return snapshot.prices || {};
  }

  return snapshot.vendor === vendor
    ? snapshot.prices || {}
    : {};
}

/** Reprice stored card rows for the selected vendor without re-scraping. */
function cardsForVendor(snapshot, vendor) {
  return Object.fromEntries(
    Object.entries(snapshot.cards || {}).map(([deckName, rows]) => [
      deckName,
      (Array.isArray(rows) ? rows : []).map((row) => api.priceCardRow(row, vendor)),
    ])
  );
}

/**
 * Which Moxfield user this install tracks, if any.
 *
 * The UI is authoritative. MOXFIELD_USER used to be consulted first, which meant
 * a stale value in the shell silently overrode the username set in the dashboard —
 * you would track one user and price another. It is now only a seed for a fresh
 * install that has never chosen a user in the UI.
 */
async function currentUser(db) {
  const pref = await db.collection('settings').findOne({ _id: 'prefs' });
  return pref?.moxfieldUser || DEFAULT_USER || null;
}

// ---------------------------------------------------------------- tracking user

app.get('/api/user', async (req, res) => {
  try {
    const user = await withDb(currentUser);
    res.json({ user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Look up a Moxfield username without importing anything.
 *
 * Backs the Search button: it answers "do we already know this profile?" from the
 * registry, so switching between users you have scraped is instant and needs no
 * browser. Importing is the scrape's job now.
 */
app.get('/api/user/:username', async (req, res) => {
  const user = String(req.params.username || '').trim();
  if (!user) return res.status(400).json({ error: 'Username is required.' });

  try {
    const result = await withDb(async (db) => {
      const decks = await registry.listDecks(db, user);
      const snap = await db
        .collection('price_logs')
        .findOne({ user }, { sort: { date: -1 } });
      return { decks, latestDate: snap?.date || null };
    });

    res.json({
      user,
      known: result.decks.length > 0,
      decks: result.decks.length,
      lastPricedAt: result.latestDate,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Set the tracked Moxfield user and import their decks.
 *
 * Called by the scrape rather than the Search button: the username is the only
 * input, and the deck list is whatever that profile publishes. When the username
 * changes, the previous user's decks are deactivated rather than deleted, so
 * their price history survives.
 */
app.post('/api/user', async (req, res) => {
  const user = String((req.body && req.body.username) || '').trim();
  if (!user) return res.status(400).json({ error: 'Username is required.' });
  if (!/^[\w.\-]{1,64}$/.test(user)) {
    return res.status(400).json({ error: 'That is not a valid Moxfield username.' });
  }

  try {
    const result = await withDb(async (db) => {
      const previous = await currentUser(db);

      // Switching to a user we already have decks for is a pure database change:
      // no browser, no import. The scrape is what discovers new decks.
      if (req.body && req.body.existing) {
        const known = await registry.listDecks(db, user);
        if (known.length === 0) {
          throw new Error(`No decks are stored for "${user}". Run a scrape to import them.`);
        }
        await db
          .collection('settings')
          .updateOne({ _id: 'prefs' }, { $set: { moxfieldUser: user } }, { upsert: true });
        return { previous, count: known.length, synced: null };
      }

      // Import needs a browser to talk to Moxfield's API, so reuse the scraper's
      // connection path rather than opening a second one here.
      const decks = await api.discoverDecks(user);
      if (decks.length === 0) {
        throw new Error(
          `No public decks found for "${user}". Check the username, and that the profile is public.`
        );
      }

      await db
        .collection('settings')
        .updateOne({ _id: 'prefs' }, { $set: { moxfieldUser: user } }, { upsert: true });

      let synced = null;
      if (previous !== user) {
        synced = await registry.syncDecks(db, user, decks);
      }

      return { previous, count: decks.length, synced };
    });

    res.json({ ok: true, user, decks: result.count, previous: result.previous, synced: result.synced });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------- dashboard data


app.get('/api/history', async (req, res) => {
  try {
    const vendor = api.resolveVendor(req.query.vendor);
    const tracked = req.query.user || (await withDb(currentUser));

    // Older historical snapshots were saved without a user field.
    // Include those alongside the explicitly assigned user's snapshots.
    const history = await withDb((db) =>
      db.collection('price_logs')
        .find({
          $or: [
            { user: tracked },
            { user: null }
          ]
        })
        .sort({ date: 1 })
        .toArray()
    );

    // Normalize legacy deck names so older spellings map to the
    // current deck names used by the latest snapshot and dashboard.
    const normalizeDeckName = (name) =>
      String(name)
        .normalize('NFKC')
        .replace(/\u034e/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();

    const latest = [...history].reverse().find(
      snap => snap.user === tracked
    ) || history[history.length - 1];

    const canonicalNames = Object.keys(
      pricesForVendor(latest || {}, vendor)
    );

    const canonicalByNormalized = new Map(
      canonicalNames.map(name => [normalizeDeckName(name), name])
    );

    res.json(
      history.map((snap, index) => {
        const originalPrices = pricesForVendor(snap, vendor);
        const prices = {};

        for (const [name, value] of Object.entries(originalPrices)) {
          const canonical =
            canonicalByNormalized.get(normalizeDeckName(name)) || name;

          prices[canonical] = value;
        }

        return {
          date: snap.date,
          user: snap.user || tracked,
          vendor,
          prices,
          images: snap.images || {},
          cards: index >= history.length - 2
            ? cardsForVendor(snap, vendor)
            : undefined,
        };
      })
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


app.get('/api/latest', async (req, res) => {
  try {
    const vendor = api.resolveVendor(req.query.vendor);
    const tracked = req.query.user || (await withDb(currentUser));
    const latest = await withDb((db) =>
      db.collection('price_logs').findOne(tracked ? { user: tracked } : {}, { sort: { date: -1 } })
    );
    if (!latest) return res.json(null);
    res.json({
      date: latest.date,
      user: latest.user,
      vendor,
      prices: pricesForVendor(latest, vendor),
      images: latest.images || {},
      cards: cardsForVendor(latest, vendor),
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Read-only view of the latest stored source data for one deck.
 * Includes printing IDs, raw vendor prices, selected finish/price field,
 * and calculated unit/line prices for diagnosing mismatches.
 */
app.get('/api/diagnostics/latest', async (req, res) => {
  try {
    const deckName = String(req.query.deck || '').trim();
    if (!deckName) return res.status(400).json({ error: 'Pass a deck name in the deck query parameter.' });
    const vendor = api.resolveVendor(req.query.vendor);
    const tracked = req.query.user || (await withDb(currentUser));
    const snapshot = await withDb((db) =>
      db.collection('price_logs').findOne(tracked ? { user: tracked } : {}, { sort: { date: -1 } })
    );
    if (!snapshot) return res.status(404).json({ error: 'No price snapshot is available.' });
    const storedRows = snapshot.cards?.[deckName];
    if (!Array.isArray(storedRows)) {
      return res.status(404).json({ error: `Deck "${deckName}" was not found in the latest snapshot.` });
    }
    res.json({
      date: snapshot.date,
      user: snapshot.user,
      deck: deckName,
      vendor,
      storedDeckTotal: pricesForVendor(snapshot, vendor)[deckName] ?? null,
      rows: storedRows.map((row) => api.priceCardRow(row, vendor)),
      note: 'Printing identifiers are populated by snapshots scraped after this diagnostic update. Run a fresh scrape to capture them.',
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/vendors', (req, res) => {
  res.json({
    default: api.DEFAULT_VENDOR,
    vendors: Object.entries(api.VENDORS).map(([key, v]) => ({ key, label: v.label })),
  });
});

/** Tracked decks come from the registry collection, not from a hardcoded list. */
app.get('/api/decks', async (req, res) => {
  try {
    // Default to the tracked user. Listing every user ever seen would show decks
    // the dashboard is not currently tracking, which contradicts the username
    // control above it.
    const tracked = req.query.user || (await withDb(currentUser));
    const vendor = api.resolveVendor(req.query.vendor);

    const { decks, latest, fallback } = await withDb(async (db) => {
      const users = tracked ? [tracked] : await registry.listUsers(db);
      const all = [];
      for (const u of users) {
        all.push(...(await registry.listDecks(db, u)));
      }
      const snap = await db
        .collection('price_logs')
        .findOne(tracked ? { user: tracked } : {}, { sort: { date: -1 } });

      // The registry is populated by the scraper. If someone upgrades the code
      // without re-scraping it is empty, and the dashboard would show nothing at
      // all despite having a full price history. Degrade instead of going blank.
      if (all.length === 0 && snap) {
        const names = new Set([
          ...Object.keys(pricesForVendor(snap, vendor)),
          ...Object.keys(snap.prices || {}),
        ]);
        const derived = [...names].map((name) => ({
          name,
          user: snap.user || null,
          publicId: snap.deckIds?.[name] || null,
          format: snap.formats?.[name] || null,
          active: true,
        }));
        return { decks: derived, latest: snap, fallback: true };
      }

      return { decks: all, latest: snap, fallback: false };
    });

    res.json({
      decks: decks.map((d) => ({
        name: d.name,
        user: d.user,
        publicId: d.publicId,
        format: d.format,
        color: colorFor(d.name),
        url: d.publicId ? `https://moxfield.com/decks/${d.publicId}` : null,
        image: latest?.images?.[d.name] || null,
      })),
      source: fallback ? 'price_logs' : 'registry',
      vendor,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------- scrape / scrub

let scrapeRunning = false;
let scrapeProgress = '';

app.post('/api/scrape', async (req, res) => {
  if (scrapeRunning) return res.status(409).json({ error: 'Scrape already in progress.' });
  scrapeRunning = true;
  scrapeProgress = 'starting';
  try {
    // Refuse up front rather than letting the scraper fail obscurely inside a
    // page. This only checks; starting Chrome is the user's job (see chrome.js).
    scrapeProgress = 'checking browser';
    const status = await chrome.checkChrome();
    if (!status.up) {
      throw new Error(status.message);
    }

    const result = await runScrape((msg) => {
      scrapeProgress = msg;
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    scrapeRunning = false;
    scrapeProgress = '';
  }
});

app.get('/api/scrape/status', (req, res) =>
  res.json({ running: scrapeRunning, message: scrapeProgress })
);

/** Whether a debuggable Chrome is available, so the UI can say so up front. */
app.get('/api/chrome', async (req, res) => {
  const status = await chrome.checkChrome();
  res.json({
    running: status.up,
    url: chrome.CHROME_URL,
    browser: status.browser,
    message: status.message,
  });
});

app.post('/api/scrub', async (req, res) => {
  const { date } = req.body || {};
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      Number.isNaN(Date.parse(`${date}T00:00:00Z`)) ||
      new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) {
    return res.status(400).json({ error: 'Invalid date. Use a real calendar date in YYYY-MM-DD format.' });
  }
  try {
    const result = await withDb(async (db) => {
      const user = await currentUser(db);
      if (!user) throw new Error('Choose a Moxfield user before deleting history.');
      const nextDate = new Date(Date.parse(`${date}T00:00:00Z`) + 86400000)
        .toISOString().slice(0, 10);
      return db.collection('price_logs').deleteMany({
        user,
        date: { $gte: date, $lt: nextDate },
      });
    });
    res.json({ ok: true, deleted: result.deletedCount, date });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Run the scraper in-process.
 *
 * Deliberately shells out to run.js rather than importing it: run.js drives a
 * real browser and calls process.exit, and a failed scrape should never take the
 * dashboard down with it.
 *
 * The tracked username is passed explicitly. run.js otherwise falls back to
 * MOXFIELD_USER from the environment, which is whatever the shell happened to
 * have — meaning the dashboard would silently price a different user than the one
 * being tracked.
 */
async function runScrape(onProgress) {
  const user = await withDb(currentUser);
  if (!user) {
    throw new Error('No Moxfield username is being tracked. Enter one and press Track.');
  }

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['run.js', '--user', user], {
      cwd: __dirname,
      env: { ...process.env, MOXFIELD_USER: user },
    });
    let out = '';
    child.stdout.on('data', (b) => {
      out += b.toString();
      const line = out.trim().split('\n').pop();
      if (line) onProgress(line.trim());
    });
    child.stderr.on('data', (b) => {
      out += b.toString();
    });
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(out.trim().split('\n').slice(-4).join(' ')));
      const m = out.match(/Saved as (.+?)\./);
      const priced = out.match(/(\d+) priced/);
      resolve({ date: m ? m[1] : null, decks: priced ? Number(priced[1]) : null, user });
    });
  });
}

const server = app.listen(PORT, HOST, () => {
  console.log(`📊 Dashboard running at http://localhost:${PORT}`);
});

// Close the shared pool cleanly when the process is stopped.
async function shutdown(signal) {
  console.log(`\\n${signal} received; closing server...`);
  server.close(async () => {
    try {
      if (mongoClient) await mongoClient.close();
    } finally {
      process.exit(0);
    }
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
