import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * JUUKU_FAVORITES_MIGRATE: copy the favorites across once when the heart switches
 * between the "Favorites" playlist and Navidrome stars.
 *
 * Once per switch, not on every start: a copy that re-ran would star a song again
 * right after somebody un-hearted it. The state file remembers the mode of the last
 * start and whether the switch into it was migrated, so a flag left on is harmless and
 * a flag turned on later (forgotten at the switch) still runs on the next start.
 * Nothing is ever deleted: after playlist → stars the old playlist is only hidden.
 */

// Subsonic takes repeated `id`s on a GET; a few hundred of them would make a long URL
const CHUNK = 100;

function chunks(ids) {
  const out = [];
  for (let at = 0; at < ids.length; at += CHUNK) out.push(ids.slice(at, at + CHUNK));
  return out;
}

export function createFavoritesMigration({ file, call, playlistName }) {
  let state = null;

  async function load() {
    try {
      state = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      state = null; // first start with this feature, or an unreadable file
    }
  }

  async function save() {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(state));
    await rename(`${file}.tmp`, file);
  }

  async function favoritesPlaylist() {
    const response = await call('getPlaylists');
    const found = (response.playlists?.playlist ?? []).find((entry) => entry.name === playlistName);
    if (!found) return null;
    const full = await call('getPlaylist', { id: found.id });
    return { id: found.id, ids: (full.playlist.entry ?? []).map((entry) => entry.id) };
  }

  async function toStars() {
    const playlist = await favoritesPlaylist();
    if (!playlist) return { copied: 0, hidden: null };
    const starred = new Set(((await call('getStarred2')).starred2?.song ?? []).map((entry) => entry.id));
    const missing = playlist.ids.filter((id) => !starred.has(id));
    for (const ids of chunks(missing)) await call('star', { id: ids }, { repeat: ['id'] });
    return { copied: missing.length, hidden: playlist.id };
  }

  async function toPlaylist() {
    const starred = ((await call('getStarred2')).starred2?.song ?? []).map((entry) => entry.id);
    const playlist = await favoritesPlaylist();
    const known = new Set(playlist?.ids ?? []);
    const missing = starred.filter((id) => !known.has(id));
    if (missing.length === 0) return { copied: 0, hidden: null };
    let playlistId = playlist?.id;
    for (const ids of chunks(missing)) {
      if (playlistId) {
        await call('updatePlaylist', { playlistId, songIdToAdd: ids }, { repeat: ['songIdToAdd'] });
      } else {
        const created = await call('createPlaylist', { name: playlistName, songId: ids }, { repeat: ['songId'] });
        playlistId = created.playlist.id;
      }
    }
    return { copied: missing.length, hidden: null };
  }

  /** Brings the state up to this start; returns how many songs were copied, or null. */
  async function run({ user, mode, migrate }) {
    if (state === null) await load();
    const previous = state?.user === user ? state : null;
    // a different mode than last time is a new switch: nothing of it is migrated yet
    const next =
      previous?.mode === mode
        ? { ...previous }
        : { user, mode, migrated: false, hidden: null };

    let copied = null;
    if (migrate && !next.migrated) {
      const result = mode === 'stars' ? await toStars() : await toPlaylist();
      copied = result.copied;
      next.migrated = true;
      next.hidden = result.hidden;
    }
    state = next;
    await save();
    return copied;
  }

  return {
    run,
    /** the old Favorites playlist, hidden in stars mode after it was copied to stars */
    hidden: () => (state?.mode === 'stars' ? state.hidden : null),
  };
}
