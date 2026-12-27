import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createFavoritesMigration } from './favorites-migrate.mjs';

// a Navidrome with one playlist and a set of stars, enough to see what got written
function fakeNavidrome({ playlist = null, starred = [] } = {}) {
  const nd = { playlist, starred: new Set(starred), writes: 0 };
  const list = (value) => (Array.isArray(value) ? value : [value]);
  nd.call = async (endpoint, params = {}) => {
    switch (endpoint) {
      case 'getPlaylists':
        return { playlists: { playlist: nd.playlist ? [{ id: nd.playlist.id, name: 'Favorites' }] : [] } };
      case 'getPlaylist':
        return { playlist: { entry: nd.playlist.ids.map((id) => ({ id })) } };
      case 'getStarred2':
        return { starred2: { song: [...nd.starred].map((id) => ({ id })) } };
      case 'star':
        nd.writes += 1;
        for (const id of list(params.id)) nd.starred.add(id);
        return {};
      case 'updatePlaylist':
        nd.writes += 1;
        nd.playlist.ids.push(...list(params.songIdToAdd));
        return {};
      case 'createPlaylist':
        nd.writes += 1;
        nd.playlist = { id: 'new', ids: [...list(params.songId)] };
        return { playlist: { id: 'new' } };
      default:
        throw new Error(`unexpected ${endpoint}`);
    }
  };
  return nd;
}

const stateFile = async () => join(await mkdtemp('/tmp/juuku-favmig-'), 'favorites.json');

test('playlist → stars copies once, hides the old playlist, and a flag left on does not re-run', async () => {
  const file = await stateFile();
  const nd = fakeNavidrome({ playlist: { id: 'pl', ids: ['a', 'b'] }, starred: ['b'] });
  const start = () => createFavoritesMigration({ file, call: nd.call, playlistName: 'Favorites' });

  // the household ran in playlist mode before
  await start().run({ user: 'u', mode: 'playlist', migrate: false });

  const first = start();
  assert.equal(await first.run({ user: 'u', mode: 'stars', migrate: true }), 1, 'only the song not starred yet');
  assert.deepEqual([...nd.starred].sort(), ['a', 'b']);
  assert.equal(first.hidden(), 'pl', 'one Favorites from now on');

  // somebody un-hearts a song, then the server restarts with the flag still on
  nd.starred.delete('a');
  const again = start();
  assert.equal(await again.run({ user: 'u', mode: 'stars', migrate: true }), null, 'nothing copied twice');
  assert.equal(nd.starred.has('a'), false, 'the un-heart sticks');
  assert.equal(again.hidden(), 'pl', 'still hidden after a restart');
});

test('a flag forgotten at the switch still runs once when turned on later', async () => {
  const file = await stateFile();
  const nd = fakeNavidrome({ playlist: { id: 'pl', ids: ['a'] } });
  const start = () => createFavoritesMigration({ file, call: nd.call, playlistName: 'Favorites' });

  const off = start();
  assert.equal(await off.run({ user: 'u', mode: 'stars', migrate: false }), null);
  assert.equal(off.hidden(), null, 'without a copy the old playlist stays visible');
  assert.equal(nd.writes, 0, 'no flag, no writes');

  assert.equal(await start().run({ user: 'u', mode: 'stars', migrate: true }), 1);
  assert.equal(nd.starred.has('a'), true);
});

test('stars → playlist adds the starred songs that are missing, creating the playlist if needed', async () => {
  const file = await stateFile();
  const nd = fakeNavidrome({ starred: ['x', 'y'] });
  const migration = createFavoritesMigration({ file, call: nd.call, playlistName: 'Favorites' });

  assert.equal(await migration.run({ user: 'u', mode: 'playlist', migrate: true }), 2);
  assert.deepEqual(nd.playlist.ids, ['x', 'y']);
  assert.equal(migration.hidden(), null, 'playlist mode never hides the playlist');
});

test('switching back resets the switch: the old playlist shows again without a copy', async () => {
  const file = await stateFile();
  const nd = fakeNavidrome({ playlist: { id: 'pl', ids: ['a'] } });
  const start = () => createFavoritesMigration({ file, call: nd.call, playlistName: 'Favorites' });

  await start().run({ user: 'u', mode: 'stars', migrate: true });
  await start().run({ user: 'u', mode: 'playlist', migrate: false });
  const back = start();
  await back.run({ user: 'u', mode: 'stars', migrate: false });
  assert.equal(back.hidden(), null, 'a new switch without the flag hides nothing');
});
