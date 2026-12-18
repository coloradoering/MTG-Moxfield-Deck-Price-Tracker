require('./env');

/**
 * Moxfield data access, executed inside the user's own Chrome session.
 *
 * Why it works this way:
 *
 * Moxfield sits behind Cloudflare. The API rejects programmatic clients on TLS
 * fingerprint (JA3), not on headers. Verified against the live service:
 *
 *   curl  HTTP/1.1  -> 200
 *   curl  HTTP/2    -> 200
 *   node  fetch     -> 403   (Cloudflare "Attention Required")
 *   node  https     -> 403
 *   node + spoofed browser headers -> 403
 *
 * So no header tweaking helps. Every request is made from inside a real page
 * instead, where the TLS handshake and cookies are the browser's own. That is
 * also why this tool needs an already-running, logged-in Chrome rather than
 * being a standalone script.
 */

const API_BASE = 'https://api2.moxfield.com';

// The API reports an unfiltered result set as this value. Treat it as an error.
const UNFILTERED_SENTINEL = 10000;

/**
 * Run a GET against the Moxfield API inside the page's own context.
 * The page must already be on a moxfield.com origin so cookies apply.
 *
 * A failing fetch throws inside the page, which puppeteer surfaces as a generic
 * "failed to fetch" with no status and no URL. That is useless to debug, so the
 * page catches the error itself and reports the origin, the host actually
 * reached, and any underlying message.
 */
async function apiGetInPage(page, path) {
  const url = `${API_BASE}${path}`;
  const result = await page.evaluate(async (target) => {
    try {
      const res = await fetch(target, { credentials: 'include' });
      if (!res.ok) {
        return { ok: false, status: res.status, origin: location.origin, url: target };
      }
      const text = await res.text();
      // A Cloudflare or notice page comes back 200 with HTML, not JSON.
      try {
        return { ok: true, body: JSON.parse(text), origin: location.origin, url: target };
      } catch {
        return {
          ok: false,
          status: res.status,
          notJson: true,
          snippet: text.slice(0, 200),
          origin: location.origin,
          url: target,
        };
      }
    } catch (err) {
      return {
        ok: false,
        threw: true,
        message: String((err && err.message) || err),
        origin: location.origin,
        url: target,
      };
    }
  }, url);

  if (result.ok) return result.body;

  if (result.threw) {
    throw new Error(
      `fetch ${result.url} from ${result.origin} failed: ${result.message} ` +
        'If this says CORS, the page is on an origin the API does not allow — check ' +
        'that the tab is on the site itself and not the API host.'
    );
  }
  if (result.notJson) {
    throw new Error(
      `${path} -> HTTP ${result.status} but the body was not JSON ` +
        `(page was on ${result.origin}). Body starts: ${JSON.stringify(result.snippet)}`
    );
  }
  throw new Error(`${path} -> HTTP ${result.status} (page was on ${result.origin})`);
}

/**
 * Discover every deck authored by a user, paginated to exhaustion.
 *
 * The only working filter is `authorUserNames`. `userName`, `author`, and
 * `createdByUser` are silently ignored and return the whole site. A username
 * that does not exist is likewise ignored rather than yielding zero results,
 * which is why the sentinel check below matters.
 */
async function fetchUserDecks(page, userName, { pageSize = 100, onPage } = {}) {
  const decks = [];
  let pageNumber = 1;
  let total = null;

  while (true) {
    const q = new URLSearchParams({
      pageSize: String(pageSize),
      pageNumber: String(pageNumber),
      authorUserNames: userName,
    });

    const body = await apiGetInPage(page, `/v2/decks/search-sfw?${q}`);

    // Moxfield occasionally changes or partially returns this undocumented
    // endpoint. Treat an unexpected payload as a failed scrape, not an empty
    // collection (which could deactivate every previously tracked deck).
    if (!body || !Number.isInteger(body.totalResults) || !Array.isArray(body.data)) {
      throw new Error(
        `Unexpected Moxfield deck-search response on page ${pageNumber}; ` +
        'expected totalResults and data[]. No registry changes were made.'
      );
    }
    total = body.totalResults;

    if (total >= UNFILTERED_SENTINEL) {
      throw new Error(
        `Deck lookup for "${userName}" was not filtered (totalResults=${total}). ` +
          `That value means the API ignored the username. Verify the user exists.`
      );
    }

    const batch = body.data ?? [];
    if (batch.length === 0) break;

    for (const d of batch) {
      decks.push({
        name: d.name,
        publicId: d.publicId,
        format: d.format,
        lastUpdated: d.lastUpdatedAtUtc,
        lastUpdatedAt: d.lastUpdatedAtUtc,
      });
    }

    if (onPage) onPage({ pageNumber, received: batch.length, total, decks: decks.length });

    if (decks.length >= total) break;
    pageNumber += 1;
    await new Promise((r) => setTimeout(r, 250));
  }

  return decks;
}

/** Full deck document, including per-card prices. */
async function fetchDeck(page, publicId) {
  return apiGetInPage(page, `/v2/decks/all/${publicId}`);
}

/**
 * Vendors Moxfield prices against, keyed to the field on each card's `prices`.
 *
 * These are the keys of a deck's `affiliates` map (`ck`, `tcg`, `csi`, `scg`,
 * `ct`, `ch`, `cm`), narrowed to the ones that actually carry a price field.
 * `usd` is TCGplayer; `ck` is Card Kingdom. Verified by exact match: summing
 * `ck` across villain kindred's non-basic mainboard + commanders gives $152.45,
 * which is the number the deck page renders when Card Kingdom is selected.
 */
const VENDORS = {
  tcgplayer: { field: 'usd', label: 'TCGplayer' },
  cardkingdom: { field: 'ck', label: 'Card Kingdom' },
  coolstuff: { field: 'csi', label: 'CoolStuffInc' },
  starcity: { field: 'scg', label: 'Star City Games' },
  manapool: { field: 'mp', label: 'ManaPool' },
  cardtrader: { field: 'ct', label: 'CardTrader' },
  cardmarket: { field: 'eur', label: 'Cardmarket' },
};

const DEFAULT_VENDOR = 'tcgplayer';

/** Resolve a vendor key or alias to a canonical key, or throw. */
function resolveVendor(name) {
  if (!name) return DEFAULT_VENDOR;
  const key = String(name).toLowerCase().replace(/[^a-z]/g, '');
  if (VENDORS[key]) return key;
  const aliases = {
    tcg: 'tcgplayer', usd: 'tcgplayer', ck: 'cardkingdom',
    csi: 'coolstuff', scg: 'starcity', mp: 'manapool',
    ct: 'cardtrader', cm: 'cardmarket', eur: 'cardmarket',
  };
  if (aliases[key]) return aliases[key];
  throw new Error(
    `Unknown vendor "${name}". Choose one of: ${Object.keys(VENDORS).join(', ')}`
  );
}

/** Moxfield's full-deck endpoint has appeared in both flattened and boards.*.cards forms. */
function boardEntries(deck, boardName) {
  const flat = deck?.[boardName];
  const nested = deck?.boards?.[boardName]?.cards;
  const flatCards = flat && typeof flat === 'object' ? (flat.cards || flat) : null;
  const hasEntries = (value) =>
    value && typeof value === 'object' && Object.keys(value).length > 0;

  // Moxfield can return both a legacy flattened board and the canonical
  // boards.<name>.cards collection. The flattened data may represent the
  // deck's base/default card printing, while the nested board entries retain
  // the actual printing selected for each slot. Prefer the nested entries
  // whenever they are populated; use flat data only for older payloads that
  // do not include a populated nested board.
  const board = hasEntries(nested) ? nested : hasEntries(flatCards) ? flatCards : {};
  return Object.values(board);
}

function finishForEntry(entry = {}) {
  const raw = String(entry.finish || '').toLowerCase();
  if (['foil', 'etched', 'glossy', 'nonfoil'].includes(raw)) return raw;
  if (entry.isEtched) return 'etched';
  return entry.isFoil ? 'foil' : 'nonfoil';
}

/**
 * Resolve the exact finish-specific Moxfield price field. Glossy has no distinct
 * vendor field in Moxfield's price payload, so its displayed estimate uses foil.
 * Missing foil/etched prices stay missing; they are never silently priced as nonfoil.
 */
function priceForCard(cardOrEntry, vendor = DEFAULT_VENDOR) {
  const key = resolveVendor(vendor);
  const entry = cardOrEntry?.card ? cardOrEntry : { card: cardOrEntry };
  const card = entry.card || {};
  const finish = finishForEntry(entry);
  const suffix = finish === 'nonfoil' ? '' : finish === 'glossy' ? '_foil' : `_${finish}`;
  const field = `${VENDORS[key].field}${suffix}`;
  const raw = card.prices?.[field];
  const value = raw == null || raw === '' ? NaN : Number(raw);
  return {
    finish,
    priceField: field,
    unitPrice: Number.isFinite(value) && value >= 0 ? value : null,
  };
}

const CARD_BOARDS = [
  'mainboard', 'commanders', 'signatureSpells', 'sideboard', 'maybeboard',
  'companions', 'attractions', 'contraptions', 'planes', 'schemes', 'stickers',
];

function deckBoardsForPricing(deck) {
  return CARD_BOARDS.map((name) => ({ name, entries: boardEntries(deck, name) }));
}

/** All card rows with exact printing identity and raw vendor prices for the UI. */
function deckCardDetails(deck) {
  const rows = [];
  for (const board of deckBoardsForPricing(deck)) {
    for (const entry of board.entries) {
      const card = entry.card || {};
      const finish = finishForEntry(entry);
      rows.push({
        name: card.name || entry.name || 'Unknown card',
        displayName: card.flavor_name || card.flavorName || card.name || entry.name || 'Unknown card',
        quantity: Number.isFinite(Number(entry.quantity)) && Number(entry.quantity) > 0 ? Number(entry.quantity) : 1,
        board: board.name,
        set: card.set || card.setCode || '',
        setName: card.set_name || card.setName || '',
        collectorNumber: card.cn || card.collector_number || card.collectorNumber || '',
        moxfieldCardId: card.id || '',
        uniqueCardId: card.uniqueCardId || entry.uniqueCardId || '',
        scryfallId: card.scryfall_id || card.scryfallId || '',
        tcgplayerId: card.tcgplayer_id || card.tcgplayerId || null,
        tcgplayerEtchedId: card.tcgplayer_etched_id || card.tcgplayerEtchedId || null,
        flavorName: card.flavor_name || card.flavorName || '',
        defaultFinish: card.defaultFinish || '',
        finish,
        isBasicLand: /\bbasic\s+land\b/i.test(card.type_line || '') || Boolean(card.isBasicLand || card.isBasic),
        prices: card.prices || {},
        priceSources: card.priceSources || {},
      });
    }
  }
  return rows;
}

/**
 * Fill missing TCGplayer finish prices from Scryfall's exact-printing record.
 *
 * Moxfield sometimes supplies a TCGplayer product ID but omits a finish field.
 * Scryfall's card-by-ID endpoint is keyed to the exact printing and exposes
 * TCGplayer USD market prices by finish. Existing Moxfield values always win.
 * No name-based lookup or nonfoil-to-foil substitution is performed.
 */
const scryfallPriceCache = new Map();

async function hydrateMissingTcgplayerPrices(deck, { fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') {
    return { checked: 0, hydrated: 0, unavailable: 0 };
  }

  const candidates = [];
  for (const { entries } of deckBoardsForPricing(deck)) {
    for (const entry of entries) {
      const card = entry.card || {};
      const finish = finishForEntry(entry);
      const field = finish === 'nonfoil' ? 'usd' : finish === 'glossy' ? 'usd_foil' : `usd_${finish}`;
      const raw = card.prices?.[field];
      const current = raw == null || raw === '' ? NaN : Number(raw);
      const scryfallId = card.scryfall_id || card.scryfallId;
      const tcgplayerId = card.tcgplayer_id || card.tcgplayerId;
      const tcgplayerEtchedId = card.tcgplayer_etched_id || card.tcgplayerEtchedId;
      const exactTcgplayerId = finish === 'etched' && tcgplayerEtchedId ? tcgplayerEtchedId : tcgplayerId;
      const lookup = exactTcgplayerId && finish === 'etched'
        ? { cacheKey: `tcgplayer:${exactTcgplayerId}`, path: `/cards/tcgplayer/${encodeURIComponent(exactTcgplayerId)}` }
        : scryfallId
          ? { cacheKey: `scryfall:${scryfallId}`, path: `/cards/${encodeURIComponent(scryfallId)}` }
          : exactTcgplayerId
            ? { cacheKey: `tcgplayer:${exactTcgplayerId}`, path: `/cards/tcgplayer/${encodeURIComponent(exactTcgplayerId)}` }
            : null;
      if (Number.isFinite(current) && current >= 0) continue;
      if (!lookup) continue;
      candidates.push({ card, field, ...lookup });
    }
  }

  let hydrated = 0;
  let unavailable = 0;
  for (const item of candidates) {
    let prices = scryfallPriceCache.get(item.cacheKey);
    if (prices === undefined) {
      try {
        const response = await fetchImpl(`https://api.scryfall.com${item.path}`, {
          headers: { 'User-Agent': 'MTG-Moxfield-Deck-Price-Tracker/1.0', Accept: 'application/json' },
        });
        if (!response.ok) throw new Error(`Scryfall returned HTTP ${response.status}`);
        const data = await response.json();
        prices = data?.prices || null;
      } catch {
        prices = null;
      }
      scryfallPriceCache.set(item.cacheKey, prices);
      // Stay comfortably below Scryfall's published request-rate guidance.
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const value = prices?.[item.field];
    const numeric = value == null || value === '' ? NaN : Number(value);
    if (Number.isFinite(numeric) && numeric >= 0) {
      item.card.prices = { ...(item.card.prices || {}), [item.field]: numeric };
      item.card.priceSources = { ...(item.card.priceSources || {}), [item.field]: 'scryfall-exact-printing' };
      hydrated += 1;
    } else {
      unavailable += 1;
    }
  }

  return { checked: candidates.length, hydrated, unavailable };
}

/** Add selected-vendor unit and extended prices to a stored card row. */
function priceCardRow(row, vendor = DEFAULT_VENDOR) {
  const selected = priceForCard({ finish: row.finish, card: { prices: row.prices } }, vendor);
  return {
    ...row,
    unitPrice: selected.unitPrice == null ? null : Math.round((selected.unitPrice + Number.EPSILON) * 100) / 100,
    lineTotal: selected.unitPrice == null
      ? null
      : Math.round((selected.unitPrice + Number.EPSILON) * 100) * row.quantity / 100,
    priceField: selected.priceField,
  };
}

/**
 * Calculate Moxfield's priced boards, respecting its commander/signature-spell
 * inclusion settings. Basic lands are deliberately included. Finish-specific
 * price fields are mandatory so a foil or etched card is never valued as nonfoil.
 */
function deckValue(deck, vendor = DEFAULT_VENDOR) {
  const total = deckCardDetails(deck).filter((row) => {
    if (row.board === 'commanders' && deck?.includeCommandersInPrice === false) return false;
    if (row.board === 'signatureSpells' && deck?.includeSignatureSpellsInPrice === false) return false;
    return row.board === 'mainboard' || row.board === 'commanders' || row.board === 'signatureSpells';
  }).reduce((sum, row) => {
    // Use the same per-entry cent rounding as the card breakdown so its rows
    // reconcile exactly to the deck total shown in the dashboard.
    const priced = priceCardRow(row, vendor);
    return sum + (priced.lineTotal == null ? 0 : priced.lineTotal);
  }, 0);
  return Math.round((total + Number.EPSILON) * 100) / 100;
}

/** Every supported vendor's total for one deck, for comparison and storage. */
function allVendorValues(deck) {
  const out = {};
  for (const key of Object.keys(VENDORS)) out[key] = deckValue(deck, key);
  return out;
}

/**
 * Commander art URLs from the `commanders` board.
 *
 * Building the URL requires the card's own ID, not `image_seq` — the rendered page
 * serves `card-face-<cardId>-normal.webp`. Verified against live assets: an
 * `image_seq`-based URL returns 404.
 *
 * Tries the face form first (double-faced cards and modern printing layouts)
 * and falls back to the plain form. Only the primary face is used; the back of a
 * transforming commander is not useful as a thumbnail.
 */
async function commanderImages(page, deck) {
  const urls = [];

  for (const entry of boardEntries(deck, 'commanders')) {
    const card = entry.card || {};

    // Candidate IDs, in preference order. A double-faced card's own id often has
    // no artwork of its own — only its faces do — so every id is tried rather
    // than trusting the first.
    const ids = [];
    if (card.id) ids.push(card.id);
    for (const face of card.card_faces || []) {
      if (face.id) ids.push(face.id);
    }
    if (ids.length === 0) continue;

    const candidates = [];
    for (const id of ids) {
      candidates.push(`card-face-${id}-normal.webp`, `card-${id}-normal.webp`);
    }

    const found = await page.evaluate(async (names) => {
      for (const name of names) {
        const url = `https://assets.moxfield.net/cards/${name}`;
        try {
          const res = await fetch(url, { method: 'HEAD' });
          if (res.ok) return url;
        } catch {
          // try the next candidate
        }
      }
      return null;
    }, candidates);

    if (found && !urls.includes(found)) urls.push(found);
  }

  return urls;
}

const CHROME_URL_DEFAULT = process.env.CHROME_URL || 'http://localhost:9222';

/**
 * Discover a user's public decks without the caller owning a browser.
 *
 * Connects to the same Chrome the scraper uses, borrows a moxfield tab (the page
 * helpers need same-origin fetch, so we cannot just call the API from Node),
 * and disconnects without closing the browser.
 */
const SITE_ORIGIN = 'https://www.moxfield.com';

/**
 * Find a page already on a moxfield.com origin, or open one.
 *
 * The API fetch has to run from the site's own origin: it relies on the site's
 * cookies and on the request being same-site with the session. Navigating to the
 * API host itself (api2.moxfield.com) puts the page on the API's own origin,
 * where the request is cross-origin, unauthenticated, and answers with the
 * "not intended for public use" notice. Always start from the site.
 */
async function getSitePage(browser) {
  const pages = await browser.pages();
  // Exact origin, not a substring: a tab on any other Moxfield host (api2, or a
  // bare moxfield.com that CORS does not allow) would make the fetch fail.
  const existing = pages.find((p) => {
    try {
      return new URL(p.url()).origin === SITE_ORIGIN;
    } catch {
      return false;
    }
  });
  if (existing) return existing;

  const page = await browser.newPage();
  try {
    await page.goto(SITE_ORIGIN, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (err) {
    throw new Error(
      `Opened a tab at ${SITE_ORIGIN} but it did not load (${err.message}). ` +
        'Check the browser window — it may be showing a Cloudflare challenge or be offline.'
    );
  }
  return page;
}

async function discoverDecks(userName, { chromeUrl = CHROME_URL_DEFAULT } = {}) {
  const puppeteer = require('puppeteer');
  let browser;
  try {
    browser = await puppeteer.connect({ browserURL: chromeUrl, defaultViewport: null });
  } catch (err) {
    throw new Error(
      `Could not reach Chrome at ${chromeUrl}. Launch it with remote debugging on ` +
        `port 9222 first (see README).`
    );
  }

  try {
    const page = await getSitePage(browser);
    return await fetchUserDecks(page, userName);
  } finally {
    await browser.disconnect();
  }
}

module.exports = {
  API_BASE,
  UNFILTERED_SENTINEL,
  VENDORS,
  DEFAULT_VENDOR,
  apiGetInPage,
  fetchUserDecks,
  discoverDecks,
  fetchDeck,
  deckValue,
  allVendorValues,
  deckCardDetails,
  priceCardRow,
  priceForCard,
  hydrateMissingTcgplayerPrices,
  boardEntries,
  resolveVendor,
  commanderImages,
};
