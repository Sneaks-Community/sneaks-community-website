// Player and bot counts from GameDig results shaped like the ones it returns.
import assert from 'node:assert/strict';
import test from 'node:test';

import { playerCounts } from '../src/players.ts';

const named = (...names) => names.map((name) => ({ name }));

test('a full player list counts humans and bots from the list', () => {
    const state = { numplayers: 3, players: named('human'), bots: named('Xeno (04:15.89)', 'wendong (04:42.44)'), raw: { numbots: 2 } };
    assert.deepEqual(playerCounts(state), { players: 1, bots: 2 });
    assert.deepEqual(playerCounts({ numplayers: 1, players: [], bots: named('!replay'), raw: { numbots: 1 } }), { players: 0, bots: 1 });
});

test('a withheld player list falls back to the reported totals', () => {
    assert.deepEqual(playerCounts({ numplayers: 12, players: [], bots: [], raw: { numbots: 2 } }), { players: 10, bots: 2 });
    // Only Valve servers report numbots, so another game's total is all humans.
    assert.deepEqual(playerCounts({ numplayers: 5, players: [], bots: [], raw: {} }), { players: 5, bots: 0 });
});

test('an empty server counts nobody', () => {
    assert.deepEqual(playerCounts({ numplayers: 0, players: [], bots: [], raw: { numbots: 0 } }), { players: 0, bots: 0 });
});
