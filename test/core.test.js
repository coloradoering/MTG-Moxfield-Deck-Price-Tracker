'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const api = require('../moxfield-api');
const { colorFor } = require('../colors');

test('vendor aliases resolve to canonical vendor keys', () => {
  assert.equal(api.resolveVendor('tcg'), 'tcgplayer');
  assert.equal(api.resolveVendor('USD'), 'tcgplayer');
  assert.equal(api.resolveVendor('ck'), 'cardkingdom');
  assert.equal(api.resolveVendor('cardmarket'), 'cardmarket');
  assert.throws(() => api.resolveVendor('not-a-vendor'), /Unknown vendor/);
});

test('deck value sums quantities across supported boards and excludes basic lands', () => {
  const deck = {
    mainboard: {
      cardA: { quantity: 2, card: { prices: { usd: '3.25' } } },
      cardB: { quantity: 1, card: { prices: { usd: '5.00' }, isBasicLand: true } },
      cardC: { quantity: 3, card: { prices: { usd: '1.10' } } }
    },
    commanders: {
      commander: { quantity: 1, card: { prices: { usd: '10.00' } } }
    },
    signatureSpells: {
      spell: { quantity: 1, card: { prices: { usd: '2.50' } } }
    }
  };

  assert.equal(api.deckValue(deck, 'tcgplayer'), 22.1);
});

test('foil prices are used when available and fall back to regular prices', () => {
  const deck = {
    mainboard: {
      foil: { quantity: 2, isFoil: true, card: { prices: { usd: '4', usd_foil: '7.50' } } },
      fallback: { quantity: 1, isFoil: true, card: { prices: { usd: '2' } } }
    }
  };

  assert.equal(api.deckValue(deck, 'tcgplayer'), 17);
});

test('missing and malformed card prices do not poison a deck total', () => {
  const deck = {
    mainboard: {
      missing: { quantity: 1, card: { prices: {} } },
      malformed: { quantity: 1, card: { prices: { usd: 'not-a-price' } } },
      valid: { quantity: 2, card: { prices: { usd: '1.235' } } }
    }
  };

  assert.equal(api.deckValue(deck, 'tcgplayer'), 2.47);
});

test('deck colours are deterministic and valid palette hex values', () => {
  const first = colorFor('Test Deck');
  assert.equal(colorFor('Test Deck'), first);
  assert.match(first, /^#[0-9a-f]{6}$/i);
});
