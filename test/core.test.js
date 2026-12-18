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

test('deck value includes basic lands and sums quantities across priced boards', () => {
  const deck = {
    mainboard: {
      cardA: { quantity: 2, finish: 'nonFoil', card: { prices: { usd: 3.25 } } },
      basic: { quantity: 10, finish: 'nonFoil', card: { type_line: 'Basic Land — Island', prices: { usd: 0.25 } } },
      cardC: { quantity: 3, card: { prices: { usd: 1.10 } } }
    },
    commanders: {
      commander: { quantity: 1, card: { prices: { usd: 10.00 } } }
    },
    signatureSpells: {
      spell: { quantity: 1, card: { prices: { usd: 2.50 } } }
    }
  };

  assert.equal(api.deckValue(deck, 'tcgplayer'), 24.8);
});

test('finish-specific prices are selected for nonfoil, foil, etched and glossy cards', () => {
  const deck = {
    mainboard: {
      normal: { quantity: 1, finish: 'nonFoil', card: { prices: { usd: 1, usd_foil: 4, usd_etched: 6 } } },
      foil: { quantity: 2, finish: 'foil', card: { prices: { usd: 1, usd_foil: 4, usd_etched: 6 } } },
      etched: { quantity: 1, finish: 'etched', card: { prices: { usd: 1, usd_foil: 4, usd_etched: 6 } } },
      glossy: { quantity: 1, finish: 'glossy', card: { prices: { usd: 1, usd_foil: 4, usd_etched: 6 } } }
    }
  };

  assert.equal(api.deckValue(deck, 'tcgplayer'), 19);
});

test('missing foil or etched prices do not silently fall back to nonfoil', () => {
  const deck = {
    mainboard: {
      foil: { quantity: 2, finish: 'foil', card: { prices: { usd: 4 } } },
      etched: { quantity: 1, finish: 'etched', card: { prices: { usd: 2 } } },
      regular: { quantity: 1, finish: 'nonFoil', card: { prices: { usd: 3 } } }
    }
  };

  assert.equal(api.deckValue(deck, 'tcgplayer'), 3);
});

test('deck price settings can exclude commanders and signature spells', () => {
  const deck = {
    includeCommandersInPrice: false,
    includeSignatureSpellsInPrice: false,
    mainboard: { main: { quantity: 1, card: { prices: { usd: 5 } } } },
    commanders: { commander: { quantity: 1, card: { prices: { usd: 10 } } } },
    signatureSpells: { spell: { quantity: 1, card: { prices: { usd: 2 } } } }
  };

  assert.equal(api.deckValue(deck, 'tcgplayer'), 5);
});

test('nested Moxfield boards and card printing details are preserved', () => {
  const deck = {
    boards: {
      mainboard: {
        cards: {
          printing: {
            quantity: 2,
            finish: 'etched',
            card: {
              name: 'Test Card',
              set: 'abc',
              set_name: 'Alpha Beta',
              cn: '123',
              type_line: 'Artifact',
              prices: { usd: 1, usd_etched: 7 }
            }
          }
        }
      }
    }
  };

  const rows = api.deckCardDetails(deck);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Test Card');
  assert.equal(rows[0].set, 'abc');
  assert.equal(rows[0].collectorNumber, '123');
  assert.equal(rows[0].finish, 'etched');
  assert.equal(api.priceCardRow(rows[0], 'tcgplayer').lineTotal, 14);
});

test('missing and malformed card prices do not poison a deck total', () => {
  const deck = {
    mainboard: {
      missing: { quantity: 1, card: { prices: {} } },
      malformed: { quantity: 1, card: { prices: { usd: 'not-a-price' } } },
      valid: { quantity: 2, card: { prices: { usd: '1.235' } } }
    }
  };

  assert.equal(api.deckValue(deck, 'tcgplayer'), 2.48);
});

test('card diagnostics preserve exact printing identifiers and raw vendor prices', () => {
  const deck = {
    mainboard: {
      print: {
        quantity: 1,
        finish: 'foil',
        card: {
          id: 'moxfield-card-id',
          uniqueCardId: 'entry-id',
          scryfall_id: 'scryfall-id',
          tcgplayer_id: 659027,
          flavor_name: 'El Dorado Sarcophagus',
          defaultFinish: 'nonFoil',
          name: 'Whip of Erebos',
          set: 'sld',
          set_name: 'Secret Lair Drop',
          cn: '2218',
          prices: { usd: 12.33 }
        }
      }
    }
  };
  const [row] = api.deckCardDetails(deck);
  assert.equal(row.name, 'Whip of Erebos');
  assert.equal(row.flavorName, 'El Dorado Sarcophagus');
  assert.equal(row.set, 'sld');
  assert.equal(row.collectorNumber, '2218');
  assert.equal(row.moxfieldCardId, 'moxfield-card-id');
  assert.equal(row.uniqueCardId, 'entry-id');
  assert.equal(row.scryfallId, 'scryfall-id');
  assert.equal(row.tcgplayerId, 659027);
  assert.deepEqual(row.prices, { usd: 12.33 });
  const priced = api.priceCardRow(row, 'tcgplayer');
  assert.equal(priced.priceField, 'usd_foil');
  assert.equal(priced.unitPrice, null);
  assert.equal(priced.lineTotal, null);
});

test('missing TCGplayer foil price hydrates from the exact Scryfall printing', async () => {
  const deck = {
    mainboard: {
      alternate: {
        quantity: 2,
        finish: 'foil',
        card: {
          name: 'Whip of Erebos',
          flavor_name: 'El Dorado Sarcophagus',
          tcgplayer_id: 659027,
          prices: { usd: 12.33 }
        }
      }
    }
  };
  let requestedUrl = '';
  const result = await api.hydrateMissingTcgplayerPrices(deck, {
    fetchImpl: async (url) => {
      requestedUrl = url;
      return {
        ok: true,
        json: async () => ({ prices: { usd: '12.33', usd_foil: '18.75' } })
      };
    }
  });

  assert.match(requestedUrl, /\/cards\/tcgplayer\/659027$/);
  assert.deepEqual(result, { checked: 1, hydrated: 1, unavailable: 0 });
  const [row] = api.deckCardDetails(deck);
  assert.equal(row.displayName, 'El Dorado Sarcophagus');
  assert.equal(api.priceCardRow(row, 'tcgplayer').unitPrice, 18.75);
  assert.equal(api.deckValue(deck, 'tcgplayer'), 37.5);
  assert.equal(row.priceSources.usd_foil, 'scryfall-exact-printing');
});

test('etched fallback prefers the dedicated TCGplayer etched product ID', async () => {
  const deck = {
    mainboard: {
      etched: {
        quantity: 1,
        finish: 'etched',
        card: {
          name: 'Test Card',
          tcgplayer_id: 100,
          tcgplayer_etched_id: 200,
          prices: { usd: 3.00 }
        }
      }
    }
  };
  let requestedUrl = '';
  await api.hydrateMissingTcgplayerPrices(deck, {
    fetchImpl: async (url) => {
      requestedUrl = url;
      return { ok: true, json: async () => ({ prices: { usd_etched: '9.50' } }) };
    }
  });
  assert.match(requestedUrl, /\/cards\/tcgplayer\/200$/);
  assert.equal(api.deckValue(deck, 'tcgplayer'), 9.5);
});

test('deck colours are deterministic and valid palette hex values', () => {
  const first = colorFor('Test Deck');
  assert.equal(colorFor('Test Deck'), first);
  assert.match(first, /^#[0-9a-f]{6}$/i);
});


test('nested commander boards are used when flat commander board is empty', () => {
  const deck = {
    commanders: {},
    boards: {
      commanders: {
        cards: {
          first: { quantity: 1, card: { name: 'First Partner' } },
          second: { quantity: 1, card: { name: 'Second Partner' } }
        }
      }
    }
  };
  assert.equal(api.boardEntries(deck, 'commanders').length, 2);
  assert.deepEqual(
    api.deckCardDetails(deck).filter((row) => row.board === 'commanders').map((row) => row.name),
    ['First Partner', 'Second Partner']
  );
});

test('commander image lookup includes every commander on a nested board', async () => {
  const deck = {
    commanders: {},
    boards: {
      commanders: {
        cards: {
          first: { card: { id: 'first-id' } },
          second: { card: { id: 'second-id' } }
        }
      }
    }
  };
  const page = {
    evaluate: async (_fn, names) => `https://assets.moxfield.net/cards/${names[0]}`
  };
  const images = await api.commanderImages(page, deck);
  assert.equal(images.length, 2);
  assert.ok(images[0].includes('first-id'));
  assert.ok(images[1].includes('second-id'));
});


test('deck total reconciles to rounded included card line totals', () => {
  const deck = {
    mainboard: {
      a: { quantity: 1, card: { prices: { usd: 1.235 } } },
      b: { quantity: 1, card: { prices: { usd: 2.235 } } }
    },
    sideboard: {
      outside: { quantity: 1, card: { prices: { usd: 99 } } }
    }
  };
  const rows = api.deckCardDetails(deck).filter((row) =>
    ['mainboard', 'commanders', 'signatureSpells'].includes(row.board)
  );
  const rowTotal = rows.reduce((sum, row) => sum + (api.priceCardRow(row, 'tcgplayer').lineTotal || 0), 0);
  assert.equal(api.deckValue(deck, 'tcgplayer'), Math.round(rowTotal * 100) / 100);
});


test('nested selected printings override flattened base-printing board data', () => {
  const deck = {
    mainboard: {
      slot: {
        quantity: 1,
        finish: 'nonFoil',
        card: {
          id: 'base-print-id',
          name: 'Alternate Art Card',
          set: 'old',
          cn: '1',
          tcgplayer_id: 111,
          prices: { usd: 1.25 }
        }
      }
    },
    boards: {
      mainboard: {
        cards: {
          slot: {
            quantity: 1,
            finish: 'nonFoil',
            card: {
              id: 'selected-print-id',
              uniqueCardId: 'deck-slot-id',
              scryfall_id: 'selected-scryfall-id',
              name: 'Alternate Art Card',
              set: 'new',
              set_name: 'New Set',
              cn: '99',
              tcgplayer_id: 999,
              prices: { usd: 8.75 }
            }
          }
        }
      }
    }
  };

  const [row] = api.deckCardDetails(deck);
  assert.equal(row.moxfieldCardId, 'selected-print-id');
  assert.equal(row.uniqueCardId, 'deck-slot-id');
  assert.equal(row.scryfallId, 'selected-scryfall-id');
  assert.equal(row.tcgplayerId, 999);
  assert.equal(row.set, 'new');
  assert.equal(row.collectorNumber, '99');
  assert.equal(api.priceCardRow(row, 'tcgplayer').lineTotal, 8.75);
});

test('every card with a flavor name uses it as its display name without losing oracle identity', () => {
  const deck = {
    mainboard: {
      one: { quantity: 1, card: { name: 'Whip of Erebos', flavor_name: 'El Dorado Sarcophagus', prices: { usd: 12.33 } } },
      two: { quantity: 1, card: { name: 'Another Card', flavorName: 'Its Alternate Title', prices: { usd: 2.50 } } },
      three: { quantity: 1, card: { name: 'Ordinary Card', prices: { usd: 1.00 } } }
    }
  };
  const rows = api.deckCardDetails(deck);
  assert.equal(rows[0].name, 'Whip of Erebos');
  assert.equal(rows[0].displayName, 'El Dorado Sarcophagus');
  assert.equal(rows[1].displayName, 'Its Alternate Title');
  assert.equal(rows[2].displayName, 'Ordinary Card');
  assert.equal(api.priceCardRow(rows[0], 'tcgplayer').unitPrice, 12.33);
});
