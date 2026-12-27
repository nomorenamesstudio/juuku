import express from 'express';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { sep } from 'node:path';
import { join } from 'node:path';
import { cleanArtist, cleanTitle, parseLrc, pickCandidate, sameTitle, versionMarked } from './lyrics.mjs';
import { COOKIE, MAX_AGE, createAuth, createThrottle, readCookie } from './auth.mjs';
import { getProfile, putProfile } from './store.mjs';
import { jsonWrites } from './json-writes.mjs';
import { albumThatPlayed, bump, queueStillOurs, resolvePlaylist } from './recent.mjs';
import { updateInfo } from './version.mjs';
import { REPEAT_MODES, createEndWatcher, repeatAtEnd } from './repeat.mjs';
import { createScrobbler } from './scrobble.mjs';
import { isVolumeReset, lastVolume, loadVolume, rememberVolume, shouldAdopt } from './volume.mjs';
import { dropDeadSockets, livePlayers, quitPlayers, socketReport, socketsShared } from './player.mjs';
import { alphabeticalBy } from './sort.mjs';
import { createFavoritesMigration } from './favorites-migrate.mjs';
import { ApiError, binary, call, serverInfo } from './subsonic.mjs';

try {
  process.loadEnvFile('.env');
} catch {
  // .env is optional; defaults target the local sandbox.
}

const PORT = Number(process.env.PORT ?? 3101);
// HOST=0.0.0.0 serves the built app to the LAN (see .env)
const HOST = process.env.HOST ?? '127.0.0.1';
const FAVORITES_PLAYLIST = 'Favorites';
// JUUKU_FAVORITES=stars: the heart stars the song in Navidrome, so every client of that
// account sees it. Anything else keeps the shared "Favorites" playlist.
const FAVORITES_MODE = process.env.JUUKU_FAVORITES?.trim() === 'stars' ? 'stars' : 'playlist';
// copy the favorites across once after a switch of JUUKU_FAVORITES (favorites-migrate.mjs)
const FAVORITES_MIGRATE = ['true', '1', 'yes'].includes(process.env.JUUKU_FAVORITES_MIGRATE?.trim().toLowerCase());

// Optional shared password (JUUKU_PASSWORD). Unset means no auth, which is the
// LAN-only default documented in SECURITY.md.
const auth = createAuth(process.env.JUUKU_PASSWORD ?? '');
const throttle = createThrottle();
const OPEN_ROUTES = new Set(['/live', '/session', '/login', '/logout']);

// Everything jukeboxControl accepts, minus `get`/`status` (those are reads).
const WRITE_ACTIONS = new Set(['set', 'start', 'stop', 'skip', 'add', 'clear', 'remove', 'shuffle', 'setGain']);

const app = express();
app.use(express.json());

const jukeboxOff = (err) => /jukebox is disabled|admin only|not implemented|\b501\b/i.test(err?.message ?? '');

const JUKEBOX_OFF =
  'Navidrome has jukebox mode off, so it cannot play anything. Set ND_JUKEBOX_ENABLED=true on Navidrome (Jukebox.Enabled in navidrome.toml), restart it, and make sure the machine running Navidrome has mpv and an audio output.';

// Navidrome only lets admins drive the jukebox, whatever the docs suggest.
const JUKEBOX_NOT_ADMIN =
  'Navidrome only lets admin accounts drive the jukebox, so the user Juuku signs in as (NAVIDROME_USER, or the owner of NAVIDROME_API_KEY) needs to be an admin: navidrome user edit --username <user> --set-admin.';

const wrap = (handler) => (req, res) => handler(req, res).catch((err) => fail(res, err));

function fail(res, err) {
  const status = err instanceof ApiError ? err.status : 500;
  // the common misconfigurations: say what to do instead of passing a bare code on
  if (/admin only/i.test(err?.message ?? '')) {
    return res.status(501).json({ error: JUKEBOX_NOT_ADMIN });
  }
  if (jukeboxOff(err)) {
    return res.status(501).json({ error: JUKEBOX_OFF });
  }
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message ?? 'Unknown error' });
}

const badRequest = (message) => new ApiError(400, message);

/**
 * OpenSubsonic's display fields carry the credit as tagged, while the legacy `artist`
 * can be a single name out of a collaboration. The album artist rides along because a
 * featured name often has no albums of its own, and its artist page is a dead end.
 */
const song = (entry) => ({
  id: entry.id,
  title: entry.title,
  artist: entry.displayArtist ?? entry.artist,
  artistId: entry.artistId,
  albumArtist: entry.displayAlbumArtist ?? entry.albumArtist ?? undefined,
  albumArtistId: entry.albumArtists?.[0]?.id ?? undefined,
  album: entry.album,
  albumId: entry.albumId,
  duration: entry.duration,
  track: entry.track,
  disc: entry.discNumber,
  coverArt: entry.coverArt,
  year: entry.year,
});

const album = (entry) => ({
  id: entry.id,
  name: entry.name,
  artist: entry.artist,
  artistId: entry.artistId,
  year: entry.year,
  songCount: entry.songCount,
  duration: entry.duration,
  coverArt: entry.coverArt,
});

/** Servers without jukebox mode (the main library, for browsing) fail every queue call. */
// Navidrome with jukebox mode off does not even mount the route: it answers 501
// "This endpoint is not implemented", and with AdminOnly it refuses per user.


const emptyState = () => ({
  status: { currentIndex: -1, playing: false, gain: 1, position: 0 },
  entries: [],
});

const playlistOf = (response) => ({
  status: {
    currentIndex: response.currentIndex,
    playing: response.playing,
    gain: response.gain,
    position: response.position,
  },
  entries: (response.entry ?? []).map(song),
});

const statusOf = (response) => ({
  currentIndex: response.jukeboxStatus.currentIndex,
  playing: response.jukeboxStatus.playing,
  gain: response.jukeboxStatus.gain,
  position: response.jukeboxStatus.position,
});

// ---------------------------------------------------------------- connection

// behind a reverse proxy req.secure has to see X-Forwarded-Proto, and the login
// throttle has to see the client rather than the proxy. But trusting is only right
// when something real sits in front: with none, `X-Forwarded-For` is whatever the
// client typed, and trusting it hands the throttle a fresh address per attempt.
// JUUKU_TRUST_PROXY takes a hop count (1) or an express/proxy-addr name (loopback).
const TRUST_PROXY = (process.env.JUUKU_TRUST_PROXY ?? '').trim();
if (TRUST_PROXY) app.set('trust proxy', /^\d+$/.test(TRUST_PROXY) ? Number(TRUST_PROXY) : TRUST_PROXY);

const authenticated = (req) => !auth.enabled || auth.valid(readCookie(req.headers.cookie, COOKIE));

app.get('/api/session', (req, res) => {
  res.json({ required: auth.enabled, authenticated: authenticated(req) });
});

app.post('/api/login', wrap(async (req, res) => {
  if (!auth.enabled) return res.json({ ok: true });
  const address = req.ip ?? 'unknown';
  if (throttle.blocked(address)) {
    throw new ApiError(429, 'Too many attempts - wait a few minutes');
  }
  if (!auth.verify(req.body?.password)) {
    throttle.fail(address);
    await new Promise((resolve) => setTimeout(resolve, 400));
    throw new ApiError(401, 'Wrong password');
  }
  throttle.clear(address);
  res.cookie(COOKIE, auth.issue(), {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: req.secure,
    maxAge: MAX_AGE * 1000,
  });
  res.json({ ok: true });
}));

app.post('/api/logout', (req, res) => {
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
});

// everything else under /api needs the session when a password is configured
app.use('/api', (req, res, next) => {
  if (OPEN_ROUTES.has(req.path) || authenticated(req)) return next();
  res.status(401).json({ error: 'Sign in to control the jukebox' });
});

// a write has to be JSON, which is also the answer to CSRF here — see json-writes.mjs
app.use('/api', jsonWrites);

// liveness only: a container is healthy when it is serving, not when Navidrome is
app.get('/api/live', (_req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()) }));

app.get('/api/health', wrap(async (_req, res) => {
  const ping = await call('ping');
  // a short budget here: when the player is stuck this probe used to hold the whole
  // health check for ten seconds, which is exactly when the UI needs an answer
  const jukebox = await call('jukeboxControl', { action: 'status' }, { timeout: 3000 }).then(
    (response) => ({ enabled: true, ...statusOf(response) }),
    (err) => ({ enabled: false, error: err.message }),
  );
  res.json({
    ok: true,
    ...(await serverInfo()),
    navidrome: (ping.serverVersion ?? ping.version).split(' ')[0],
    apiVersion: ping.version,
    jukebox,
  });
}));

// ------------------------------------------------------------------- playback

/** Single poll target: queue + playback state in one round trip. */
/**
 * One upstream jukebox read at a time, shared for a moment: three devices polling
 * every second were three Navidrome calls a second, and a stuck player multiplied
 * every one of them into a timeout.
 */
const stateCache = { at: 0, payload: null, inflight: null };
let lastObserved = null;

/** Albums that played, newest first — the source of the "last played" sort. */
const RECENT_ALBUMS_MAX = 40;
/** playlists played from the app, newest first — the home screen's other history row */
const RECENT_PLAYLISTS_MAX = 12;
const recentPlaylists = [];
/**
 * The recent log lives in the data dir: it is the only record of jukebox playback
 * (Navidrome never stores it), so a deploy restart must not wipe the home row.
 */
const DATA_DIR = process.env.JUUKU_DATA_DIR ?? '.data';
const RECENT_FILE = join(DATA_DIR, 'recent.json');
const favoritesMigration = createFavoritesMigration({
  file: join(DATA_DIR, 'favorites.json'),
  call,
  playlistName: FAVORITES_PLAYLIST,
});
const recentAlbums = [];
/**
 * The tracks that came from a playlist, so their rows go to the playlist history and an
 * album queued behind one still reaches "Last played albums". Keyed by track id rather
 * than by queue position: another client shuffling or removing entries cannot desync it.
 * Persisted, because the queue outlives the container.
 */
let playlistTracks = new Set();
/** the first track of the queue juuku built, so a queue replaced elsewhere clears the set */
let queueFirstId = null;
/** repeat is not a Subsonic feature, so the server keeps the mode and loops the queue */
let repeatMode = 'off';

function loadRecent() {
  try {
    const parsed = JSON.parse(readFileSync(RECENT_FILE, 'utf8'));
    const strings = (value, max) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string').slice(0, max) : []);
    // 0.8.x wrote a bare array of album ids; the object form adds playlists
    const albums = Array.isArray(parsed) ? parsed : parsed?.albums;
    recentAlbums.push(...strings(albums, RECENT_ALBUMS_MAX));
    const played = Array.isArray(parsed?.playlists) ? parsed.playlists : [];
    for (const entry of played.slice(0, RECENT_PLAYLISTS_MAX)) {
      // 0.8.12 wrote bare ids; keep them, they just have no name to fall back on
      if (typeof entry === 'string') recentPlaylists.push({ id: entry, name: null });
      else if (entry && typeof entry.id === 'string') recentPlaylists.push({ id: entry.id, name: typeof entry.name === 'string' ? entry.name : null });
    }
    if (typeof parsed?.repeat === 'string' && REPEAT_MODES.includes(parsed.repeat)) repeatMode = parsed.repeat;
    // the queue outlives the container, so what came from a playlist has to too
    const tracks = Array.isArray(parsed?.queue?.playlistTracks) ? parsed.queue.playlistTracks : [];
    playlistTracks = new Set(tracks.filter((id) => typeof id === 'string').slice(0, 2000));
    if (playlistTracks.size > 0) {
      queueFirstId = typeof parsed.queue.firstId === 'string' ? parsed.queue.firstId : null;
    }
  } catch {
    // first run or unreadable file: an empty log is fine
  }
}

let recentSaveTimer = null;

/**
 * The data dir is not guaranteed to exist: `.data` is gitignored, so a fresh
 * checkout has none, and the old write had no mkdir and an empty error callback —
 * every save failed with ENOENT and "last played" stayed empty forever.
 */
async function saveRecentNow() {
  try {
    await mkdir(DATA_DIR, { recursive: true });
    await writeFile(
      RECENT_FILE,
      JSON.stringify({
        albums: recentAlbums,
        playlists: recentPlaylists,
        repeat: repeatMode,
        queue: { playlistTracks: [...playlistTracks], firstId: queueFirstId },
      }),
    );
  } catch (err) {
    console.warn(`recent.json not saved: ${err.message}`);
  }
}

function saveRecent() {
  if (recentSaveTimer) return;
  recentSaveTimer = setTimeout(() => {
    recentSaveTimer = null;
    void saveRecentNow();
  }, 800);
}

loadRecent();
void loadVolume();

/**
 * A playlist's tracks are the playlist's rows, or "Last played albums" filled with every
 * album a playlist happened to touch — while an album appended behind a playlist still
 * counts. Hence the per-track set rather than a flag on the queue.
 */
function noteAlbum(previous, next) {
  const albumId = albumThatPlayed(previous, next, (id) => playlistTracks.has(id));
  if (!albumId) return;
  bump(recentAlbums, albumId, RECENT_ALBUMS_MAX);
  saveRecent();
}

/** A playlist "played" when the app started it — nothing else in the stack records it. */
/**
 * A played playlist, remembered by id *and* name: Navidrome hands out a new id when a
 * playlist is recreated (the importer does that), and an id-only log silently dropped
 * every affected row off the home screen.
 */
async function notePlaylist(id) {
  if (typeof id !== 'string' || !id) return;
  const known = recentPlaylists.find((entry) => entry.id === id);
  let name = known?.name ?? null;
  if (!name) {
    const live = await listPlaylists().catch(() => []);
    name = live.find((entry) => entry.id === id)?.name ?? null;
  }
  if (!name) return;
  recentPlaylists.splice(
    0,
    recentPlaylists.length,
    ...bump(
      recentPlaylists.filter((entry) => entry.id !== id),
      { id, name },
      RECENT_PLAYLISTS_MAX,
    ),
  );
  saveRecent();
}

/** The albums played here, in order, as full album records. */
async function recentlyPlayed(size, offset) {
  const ids = recentAlbums.slice(offset, offset + size);
  const albums = await Promise.all(
    ids.map((id) => call('getAlbum', { id }).then((response) => album(response.album), () => null)),
  );
  return albums.filter(Boolean);
}
const STATE_TTL_MS = 900;
/** bumped by every write, so a read that started before it cannot cache its answer */
let stateEpoch = 0;
/** a reset is corrected at most this often, so a failing setGain cannot spam */
let lastVolumeFixAt = 0;

function invalidateState() {
  stateEpoch += 1;
  stateCache.at = 0;
  stateCache.payload = null;
  // a read started before this write is stale; let the next request start a new one
  stateCache.inflight = null;
}

function readState() {
  if (stateCache.payload && Date.now() - stateCache.at < STATE_TTL_MS) {
    return Promise.resolve(stateCache.payload);
  }
  if (stateCache.inflight) return stateCache.inflight;
  const epoch = stateEpoch;
  stateCache.inflight = call('jukeboxControl', { action: 'get' })
    .catch((err) => {
      // browsing a library whose server has jukebox mode off is fine; just show no queue
      if (jukeboxOff(err)) return null;
      throw err;
    })
    .then((response) => {
      const payload = response ? playlistOf(response.jukeboxPlaylist) : emptyState();
      // a queue replaced by another client is not the one juuku built: the playlist
      // bookkeeping is stale, and stale bookkeeping would silence the album row
      if (playlistTracks.size > 0 && !queueStillOurs(payload, queueFirstId)) {
        playlistTracks = new Set();
        queueFirstId = null;
        saveRecent();
      }
      // Navidrome keeps no play history for jukebox playback, so the albums that
      // actually played are remembered here instead of scrobbling every track.
      noteAlbum(lastObserved, payload);
      lastObserved = payload;
      // a read that overlapped a write answers with the queue from before it, and
      // caching that is how the UI showed the old order right after a skip
      if (epoch === stateEpoch) {
        stateCache.payload = payload;
        stateCache.at = Date.now();
      }
      // first run with this build: whatever the room is at becomes the remembered level,
      // so the next restart is covered without waiting for a slider touch
      if (payload.status.playing && shouldAdopt(payload.status.gain)) rememberVolume(payload.status.gain);
      // a player that came back on its own (Navidrome restarted, mpv respawned) reports
      // full volume; correct it once, outside this read, and only for that signature
      if (payload.status.playing && isVolumeReset(payload.status.gain) && Date.now() - lastVolumeFixAt > 10_000) {
        lastVolumeFixAt = Date.now();
        void serialWrite(() => restoreVolume(payload)).catch((err) => console.warn(`volume restore failed: ${err.message}`));
      }
      return payload;
    })
    .finally(() => {
      if (epoch === stateEpoch) stateCache.inflight = null;
    });
  return stateCache.inflight;
}

app.get('/api/state', wrap(async (_req, res) => {
  res.json(await readState());
}));

/**
 * How many players we can actually drive. More than one means Navidrome lost a
 * track — it keeps playing but Navidrome no longer knows about it. `blocked` counts
 * sockets that exist but refuse us (mpv's 0600 under another uid), which looks
 * identical to "no players" unless it is reported.
 */
app.get('/api/player/status', wrap(async (_req, res) => {
  const report = await socketReport();
  res.json({ shared: socketsShared(), players: report.reachable, blocked: report.blocked });
}));

/**
 * Navidrome starts every new player at full volume, so a restart or a rebuilt queue
 * arrives at 100% whatever the slider said. Put the remembered level back — but only
 * when the observed level is that fresh-player signature, never over a real choice.
 */
async function restoreVolume(status) {
  const current = status?.gain ?? (await readState()).status.gain;
  if (!isVolumeReset(current)) return false;
  const gain = lastVolume();
  console.log(`[volume] restoring ${Math.round(gain * 100)}% over the player's ${Math.round(current * 100)}%`);
  await call('jukeboxControl', { action: 'setGain', gain });
  invalidateState();
  return true;
}

/** the status a write returns should already show the level the room is at */
async function withVolume(status) {
  if (!isVolumeReset(status.gain)) return status;
  await restoreVolume(status);
  return { ...status, gain: lastVolume() };
}

let lastHealAt = 0;

/**
 * Clear the queue (Navidrome quits the player it knows), quit every socket still
 * alive — those are the orphans — then put the queue and the index back.
 */
async function restartPlayback() {
  const before = await readState();
  const index = before.status.currentIndex;
  const wasPlaying = before.status.playing;

  await call('jukeboxControl', { action: 'clear' });
  invalidateState();
  // give Navidrome a moment to remove its own socket, so only orphans are left
  await new Promise((resolve) => setTimeout(resolve, 700));
  const killed = await quitPlayers();

  if (index >= 0 && before.entries.length > 0) {
    const ids = before.entries.map((entry) => entry.id);
    await call('jukeboxControl', { action: 'set', id: ids }, { repeat: ['id'] });
    await waitForQueue(ids);
    const target = Math.min(index, ids.length - 1);
    await call('jukeboxControl', { action: 'skip', index: target });
    if (wasPlaying) await call('jukeboxControl', { action: 'start' });
    await restoreVolume();
    invalidateState();
  }

  return { ...killed, players: await livePlayers(), restored: index >= 0 };
}

app.post('/api/player/restart', wrap(async (_req, res) => serialWrite(async () => {
  lastHealAt = Date.now();
  res.json(await restartPlayback());
})));

/**
 * Watchdog: Navidrome leaks a player now and then, and two at once is audible. Every
 * few seconds, if more than one socket is alive, clean up without being asked.
 */
const HEAL_COOLDOWN_MS = 60_000;
setInterval(() => {
  if (process.env.JUUKU_MPV_WATCHDOG === '0') return;
  if (Date.now() - lastHealAt < HEAL_COOLDOWN_MS) return;
  void (async () => {
    // a socket file can outlive its player, so count what actually answers
    if ((await livePlayers()) < 2) {
      // clear dead files only — a live player must never be touched here
      await dropDeadSockets();
      return;
    }
    lastHealAt = Date.now();
    try {
      const result = await serialWrite(restartPlayback);
      console.log('watchdog: quit', result.quit, 'extra players');
    } catch (err) {
      console.log('watchdog failed:', err.message);
    }
  })();
}, 5000).unref();

// preferences belong to the Navidrome account, not to one browser
app.get('/api/prefs', wrap(async (_req, res) => {
  res.json({ prefs: await getProfile((await serverInfo()).user) });
}));

app.put('/api/prefs', wrap(async (req, res) => {
  res.json({ prefs: await putProfile((await serverInfo()).user, req.body?.prefs ?? {}) });
}));

app.post('/api/control', wrap(async (req, res) => serialWrite(async () => {
  const { action, index, offset, ids, gain } = req.body ?? {};
  if (!WRITE_ACTIONS.has(action)) throw badRequest(`action must be one of ${[...WRITE_ACTIONS].join(', ')}`);

  if ((action === 'skip' || action === 'remove') && !Number.isInteger(index)) {
    throw badRequest(`${action} needs an integer index`);
  }
  if ((action === 'set' || action === 'add') && !Array.isArray(ids)) throw badRequest('ids must be an array');
  // `null` and `''` are not volume levels, and `Number(null)` is 0, which would mute
  const level = action === 'setGain' ? Number(gain) : undefined;
  const levelGiven = gain !== undefined && gain !== null && gain !== '';
  if (action === 'setGain' && (!levelGiven || !(level >= 0 && level <= 1))) {
    throw badRequest('gain must be between 0 and 1');
  }
  if (action === 'skip' && offset !== undefined && !(Number.isFinite(Number(offset)) && Number(offset) >= 0)) {
    throw badRequest('offset must be a number of seconds from the start of the track');
  }

  /**
   * A `start` is what puts two tracks out of the speakers. Navidrome switches tracks
   * without a lock: between closing the finished track and loading the next one its
   * `ActiveTrack` is nil, and `Start` in that window spawns a second mpv beside the
   * one the switcher just started. The `get` below reports `playing: false` in exactly
   * that window, so the answer is not to believe the first read but to wait for the
   * switch to land — the client's stale `start` then finds the queue already playing
   * and is dropped, while a genuine start on a stopped queue still goes through.
   */
  if (action === 'start' || action === 'stop') {
    // `get` answers with the playlist object, not with jukeboxStatus
    const queueStatus = async () =>
      playlistOf((await call('jukeboxControl', { action: 'get' })).jukeboxPlaylist ?? {}).status;

    let fresh = await queueStatus();
    if (action === 'start' && !fresh.playing) {
      await new Promise((resolve) => setTimeout(resolve, 350));
      fresh = await queueStatus();
    }
    if ((action === 'start' && fresh.playing) || (action === 'stop' && !fresh.playing)) {
      console.log(`[control] dropped ${action}: queue is already ${fresh.playing ? 'playing' : 'stopped'}`);
      invalidateState();
      return res.json(fresh);
    }
  }

  console.log(`[control] ${action}${Number.isInteger(index) ? ` index=${index}` : ''}`);
  const response = await call(
    'jukeboxControl',
    {
      action,
      index,
      offset: offset === undefined ? undefined : Number(offset),
      id: ids,
      gain: gain === undefined ? undefined : Number(gain),
    },
    { repeat: ['id'] },
  );
    // the next poll must not serve the state from before this action
    invalidateState();
    if (action === 'setGain') rememberVolume(Number(gain));
    /**
     * Appending a playlist is starting it, only later: the last tracks of the queue run
     * out and the playlist takes over. So it belongs in the same history row, and its
     * albums stay out of "Last played albums" for the same reason a played playlist's
     * do. The queue's first entry is unchanged by an append, so the marker holds.
     */
    if (action === 'add') {
      const playlistId = typeof req.body?.playlistId === 'string' ? req.body.playlistId : '';
      if (playlistId) {
        const current = await call('jukeboxControl', { action: 'get' });
        const entries = current.jukeboxPlaylist?.entry ?? [];
        for (const id of ids) playlistTracks.add(id);
        queueFirstId = entries[0]?.id ?? ids[0] ?? null;
        saveRecent();
        void notePlaylist(playlistId).catch((err) => console.warn(`playlist history not saved: ${err.message}`));
      }
    }
    res.json(action === 'setGain' ? statusOf(response) : await withVolume(statusOf(response)));
  })));

/**
 * Queue the songs right after the current one. `set` resets playback to index 0 and
 * stops it, so the current track is re-skipped (with the position it had reached)
 * and resumed afterwards - otherwise "play next" would jump to the start.
 */
/**
 * The client's repeat button, mirrored here: with no app open the server has to know
 * whether the queue should loop when it runs out.
 */
app.post('/api/repeat', wrap(async (req, res) => {
  const mode = req.body?.mode;
  if (!REPEAT_MODES.includes(mode)) throw badRequest(`mode must be one of ${REPEAT_MODES.join(', ')}`);
  repeatMode = mode;
  saveRecent();
  res.json({ mode: repeatMode });
}));

app.post('/api/queue/next', wrap(async (req, res) => serialWrite(async () => {
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || ids.length === 0) throw badRequest('ids must be a non-empty array');

  const current = await call('jukeboxControl', { action: 'get' });
  const entries = current.jukeboxPlaylist?.entry ?? [];
  const index = current.jukeboxPlaylist?.currentIndex ?? -1;

  if (entries.length === 0 || index < 0) {
    await call('jukeboxControl', { action: 'set', id: ids }, { repeat: ['id'] });
    await waitForQueue(ids);
    await call('jukeboxControl', { action: 'start' });
  } else {
    const currentId = entries[index].id;
    const wasPlaying = Boolean(current.jukeboxPlaylist.playing);
    const resumeAt = current.jukeboxPlaylist.position ?? 0;
    const next = [
      ...entries.slice(0, index + 1).map((entry) => entry.id),
      ...ids,
      ...entries.slice(index + 1).map((entry) => entry.id),
    ];
    const started = Date.now();
    await call('jukeboxControl', { action: 'set', id: next }, { repeat: ['id'] });
    await waitForQueue(next);
    const target = next.indexOf(currentId);
    const offset = Math.round(resumeAt + (Date.now() - started) / 1000);
    await call('jukeboxControl', { action: 'skip', index: target, offset });
    if (wasPlaying) await call('jukeboxControl', { action: 'start' });
  }

  const response = await call('jukeboxControl', { action: 'status' });
  // same as /api/play: the queue changed, so the cached state is from before it
  invalidateState();
  res.json(await withVolume(statusOf(response)));
})));

/**
 * `set` returns before the new queue is live, so a `skip` sent straight after it
 * lands on the old queue and is overwritten. Poll `get` until the queue matches.
 */
async function waitForQueue(ids, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await call('jukeboxControl', { action: 'get' });
    const entries = response.jukeboxPlaylist?.entry ?? [];
    if (entries.length === ids.length && entries.every((entry, i) => entry.id === ids[i])) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // the caller's next `skip` lands on the old queue from here on, so say so
  console.warn(`[control] queue did not settle within ${timeoutMs}ms (wanted ${ids.length} entries)`);
  return false;
}

/**
 * One jukebox write at a time. Navidrome switches tracks without a lock, so two
 * overlapping actions (a skip from one device and a start from another, say) can
 * each spawn an mpv and play two tracks at once.
 */
let writeChain = Promise.resolve();

function serialWrite(task) {
  const run = writeChain.then(task, task);
  writeChain = run.catch(() => {});
  return run;
}

/** Play immediately: replace the queue, jump to a track and start. */
app.post('/api/play', wrap(async (req, res) => serialWrite(async () => {
  const { ids, index = 0, playlistId } = req.body ?? {};
  if (!Array.isArray(ids) || ids.length === 0) throw badRequest('ids must be a non-empty array');
  if (!Number.isInteger(index) || index < 0 || index >= ids.length) throw badRequest('index must be inside ids');
  await call('jukeboxControl', { action: 'set', id: ids }, { repeat: ['id'] });
  await waitForQueue(ids);
  await call('jukeboxControl', { action: 'skip', index });
  const response = await call('jukeboxControl', { action: 'start' });
  // without this the next poll served the queue from before the play for up to a second
  invalidateState();
  playlistTracks = playlistId ? new Set(ids) : new Set();
  queueFirstId = ids[0] ?? null;
  saveRecent();
  void notePlaylist(playlistId).catch((err) => console.warn(`playlist history not saved: ${err.message}`));
  res.json(await withVolume(statusOf(response)));
})));

// ---------------------------------------------------------------- scrobbling
/**
 * Reported to Navidrome, not to Last.fm: its own scrobbler never sees jukebox playback,
 * but its Subsonic `scrobble` endpoint runs the same play tracker, so Last.fm and
 * ListenBrainz work wherever the user turned them on for Navidrome. Nothing to connect
 * here and no keys to keep.
 */
async function reportPlayback(event) {
  try {
    if (event.type === 'now-playing') await call('scrobble', { id: event.id, submission: false, position: 0 });
    // Navidrome wants milliseconds since the epoch
    else await call('scrobble', { id: event.id, submission: true, time: event.timestamp });
  } catch (err) {
    // a rejected scrobble is not worth a broken queue
    console.warn(`scrobble not reported: ${err.message}`);
  }
}

const scrobbler = createScrobbler(reportPlayback);
let lastScrobbleRead = 0;

/**
 * Nothing else observes the queue when no client is open, and a play has to be reported
 * while the phone is in a pocket. Five seconds while something plays, half a minute when
 * nothing does.
 */
setInterval(() => {
  const playing = stateCache.payload?.status?.playing;
  // a queue that should loop has to be caught within a few seconds of running out,
  // exactly like a playing one; only a queue nobody is watching can wait
  const wait = playing || repeatMode !== 'off' ? 5_000 : 30_000;
  if (Date.now() - lastScrobbleRead < wait) return;
  lastScrobbleRead = Date.now();
  readState()
    .then((state) => {
      scrobbler.observe(state);
      // two sightings: a player that dies mid-track reports the same shape for one tick
      const index = endWatcher(repeatAtEnd(repeatMode, state));
      if (index !== null && Date.now() - lastRepeatAt > REPEAT_COOLDOWN_MS) void loopQueue(index);
    })
    .catch(() => {
      // a dead player is not a scrobbling problem
    });
}, 5_000).unref();

/** one restart per end, however many ticks look at it */
const REPEAT_COOLDOWN_MS = 10_000;
let lastRepeatAt = 0;
const endWatcher = createEndWatcher();

/** Back to the top of the queue: the same skip-then-start the client sends. */
async function loopQueue(index) {
  lastRepeatAt = Date.now();
  try {
    await call('jukeboxControl', { action: 'skip', index, offset: 0 });
    await call('jukeboxControl', { action: 'start' });
    invalidateState();
    console.log(`[repeat] ${repeatMode === 'one' ? 'replaying the last track' : 'back to the top of the queue'}`);
  } catch (err) {
    console.warn(`repeat restart failed: ${err.message}`);
  }
}

// -------------------------------------------------------------------- meta
app.get('/api/version', wrap(async (_req, res) => {
  res.json(await updateInfo());
}));

// -------------------------------------------------------------------- library

app.get('/api/search', wrap(async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (!q) return res.json({ songs: [], albums: [], artists: [] });
  const response = await call('search3', { query: q, songCount: 40, albumCount: 20, artistCount: 20 });
  const result = response.searchResult3 ?? {};
  res.json({
    songs: (result.song ?? []).map(song),
    albums: (result.album ?? []).map(album),
    artists: (result.artist ?? []).map((artist) => ({
      id: artist.id,
      name: artist.name,
      albumCount: artist.albumCount,
      coverArt: artist.coverArt,
    })),
  });
}));

/**
 * The two alphabetical orders are juuku's own: Navidrome collates the literal title,
 * so `"Heroes"` and `…I Care Because You Do` land on top. Sorting the whole list here
 * (pages of 500, cached for five minutes) lets the deck strips decoration first.
 */
const ALPHABETICAL_CACHE = new Map();
const ALPHABETICAL_TTL_MS = 5 * 60_000;

/** every album, in pages of 500, cached — the raw material for the shuffles */
const ALL_ALBUMS_CACHE = { at: 0, albums: [] };

async function allAlbums() {
  if (Date.now() - ALL_ALBUMS_CACHE.at < ALPHABETICAL_TTL_MS && ALL_ALBUMS_CACHE.albums.length > 0) {
    return ALL_ALBUMS_CACHE.albums;
  }
  const all = [];
  for (let offset = 0; offset < 5000; offset += 500) {
    const response = await call('getAlbumList2', { type: 'alphabeticalByName', size: 500, offset });
    const page = (response.albumList2?.album ?? []).map(album);
    all.push(...page);
    if (page.length < 500) break;
  }
  ALL_ALBUMS_CACHE.at = Date.now();
  ALL_ALBUMS_CACHE.albums = all;
  return all;
}

/** deterministic PRNG, so a day keeps its picks across reloads and devices */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle(list, seed) {
  const random = mulberry32(seed);
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** the pool each day's picks are drawn from — shuffled per request, so a re-roll is cheap */
const DAILY_CACHE = new Map();
/**
 * `day` is a request parameter and therefore a cache key, so the map needs a ceiling:
 * an unrecognized string used to leave a whole shuffled library behind, forever.
 */
const DAILY_CACHE_MAX = 4;

/**
 * The client sends its local date so the picks turn over at its midnight, not the
 * server's. Anything that is not a date is today.
 */
function dayOf(value) {
  const text = String(value ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : new Date().toISOString().slice(0, 10);
}

function cachedDay(key) {
  const cached = DAILY_CACHE.get(key);
  if (cached && Date.now() - cached.at < ALPHABETICAL_TTL_MS) return cached.pool;
  return null;
}

function rememberDay(key, pool) {
  DAILY_CACHE.set(key, { at: Date.now(), pool });
  while (DAILY_CACHE.size > DAILY_CACHE_MAX) {
    DAILY_CACHE.delete(DAILY_CACHE.keys().next().value);
  }
}

/**
 * "Re-roll": the picks are shuffled from a day-derived seed, and the client can hand in
 * its own instead. Ten digits, so a junk value falls back to the day rather than
 * throwing, and a roll of 0 is a real roll.
 */
function seedOf(value) {
  const text = String(value ?? '').trim();
  return /^\d{1,10}$/.test(text) ? Number(text) >>> 0 : null;
}

/** Navidrome's catch-all for compilations; nothing personal to recommend there */
const isVariousArtists = (name) => /^various( artists)?$/i.test(String(name ?? '').trim());

async function dailyArtists(day, reRoll) {
  const key = `artists:${dayOf(day)}`;
  const cached = cachedDay(key);
  if (cached) return seededShuffle(cached, reRoll ?? dayHash(key, 11));
  const response = await call('getArtists');
  const artists = (response.artists?.index ?? [])
    .flatMap((index) =>
      (index.artist ?? []).map((artist) => ({
        id: artist.id,
        name: artist.name,
        albumCount: artist.albumCount,
        coverArt: artist.coverArt,
      })),
    )
    .filter((artist) => !isVariousArtists(artist.name));
  rememberDay(key, artists);
  return seededShuffle(artists, reRoll ?? dayHash(key, 11));
}

/** a stable number per day, so the picks turn over at the client's midnight */
function dayHash(key, salt) {
  return [...key].reduce((hash, char) => (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0, salt);
}

async function dailyAlbums(day, reRoll) {
  const key = dayOf(day);
  const pool = cachedDay(key) ?? (await allAlbums());
  if (!cachedDay(key)) rememberDay(key, pool);
  return seededShuffle(pool, reRoll ?? dayHash(key, 7));
}

async function allAlbumsAlphabetical(type) {
  const cached = ALPHABETICAL_CACHE.get(type);
  if (cached && Date.now() - cached.at < ALPHABETICAL_TTL_MS) return cached.albums;

  const all = [];
  for (let offset = 0; offset < 5000; offset += 500) {
    const response = await call('getAlbumList2', { type, size: 500, offset });
    const page = (response.albumList2?.album ?? []).map(album);
    all.push(...page);
    if (page.length < 500) break;
  }
  const sorted = alphabeticalBy(all, type === 'alphabeticalByArtist' ? 'artist' : 'name');
  ALPHABETICAL_CACHE.set(type, { at: Date.now(), albums: sorted });
  return sorted;
}

/** A paging number from the query string, or the fallback when it is not one. */
function clampCount(value, fallback, min, max) {
  const number = Math.trunc(Number(value));
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(number, min), max);
}

app.get('/api/albums', wrap(async (req, res) => {
  const type = String(req.query.type ?? 'newest');
  const size = clampCount(req.query.size, 30, 1, 100);
  const offset = clampCount(req.query.offset, 0, 0, 5000);
  if (type === 'alphabeticalByName' || type === 'alphabeticalByArtist') {
    const albums = await allAlbumsAlphabetical(type);
    const page = albums.slice(offset, offset + size);
    return res.json({ albums: page, offset, hasMore: offset + size < albums.length });
  }
  if (type === 'daily') {
    const albums = await dailyAlbums(req.query.day);
    const page = albums.slice(offset, offset + size);
    return res.json({ albums: page, offset, hasMore: offset + size < albums.length });
  }
  // Navidrome has no release-date order, and byYear walks the range in the direction
  // it is given: newest year first means asking for this year down to 1900
  const years = type === 'byYear' ? { fromYear: new Date().getFullYear(), toYear: 1900 } : {};
  if (type === 'recent') {
    const albums = await recentlyPlayed(size, offset);
    return res.json({ albums, offset, hasMore: albums.length === size });
  }
  const response = await call('getAlbumList2', { type, size, offset, ...years });
  const albums = (response.albumList2?.album ?? []).map(album);
  res.json({ albums, offset, hasMore: albums.length === size });
}));

/** The played playlists, in the order they were played, without the deleted ones. */
async function recentPlaylistsPayload() {
  if (recentPlaylists.length === 0) return [];
  const live = await listPlaylists().catch(() => []);
  const byId = new Map(live.map((entry) => [entry.id, entry]));
  const byName = new Map(live.map((entry) => [entry.name, entry]));

  return recentPlaylists
    .map((logged) => {
      const resolved = resolvePlaylist(logged, byId, byName);
      if (!resolved) return null;
      // gone for good, but we know what it was called: say so rather than drop it
      return resolved.entry
        ? playlistMeta(resolved.entry)
        : { ...resolved.missing, songCount: 0, duration: 0, missing: true };
    })
    // two logged rows can land on one playlist: the old Favorites, hidden after its
    // copy to stars, resolves by name to the starred one
    .filter((entry, index, all) => entry && all.findIndex((other) => other?.id === entry.id) === index);
}

/**
 * The home screen's shelves. "Last played" is juuku's own log (Navidrome never
 * records jukebox playback), the rest come straight from the library.
 */
app.get('/api/home', wrap(async (req, res) => {
  const day = dayOf(req.query.day);
  // each row re-rolls on its own: one counter for the albums, one for the artists
  const dailySeed = seedOf(req.query.dailySeed);
  const artistSeed = seedOf(req.query.artistsSeed);
  const list = (response) => (response.albumList2?.album ?? []).map(album);

  const [played, added, released, daily, dailyNames, playedPlaylists] = await Promise.all([
    recentlyPlayed(10, 0),
    call('getAlbumList2', { type: 'newest', size: 10 }).then(list),
    call('getAlbumList2', {
      type: 'byYear',
      size: 10,
      fromYear: new Date().getFullYear(),
      toYear: 1900,
    }).then(list),
    dailyAlbums(day, dailySeed).then((albums) => albums.slice(0, 10)),
    dailyArtists(day, artistSeed).then((artists) => artists.slice(0, 10)),
    recentPlaylistsPayload(),
  ]);

  res.json({
    lastPlayed: played,
    lastAdded: added,
    newestRelease: released,
    dailyPicks: daily,
    dailyArtists: dailyNames,
    lastPlayedPlaylists: playedPlaylists,
  });
}));

app.get('/api/albums/:id', wrap(async (req, res) => {
  const response = await call('getAlbum', { id: req.params.id });
  res.json({
    album: {
      ...album(response.album),
      // Navidrome's OpenSubsonic discTitles: one per disc, title possibly empty
      discTitles: (response.album.discTitles ?? [])
        .filter((entry) => entry.title)
        .map(({ disc, title }) => ({ disc, title })),
    },
    songs: (response.album.song ?? []).map(song),
  });
}));

// totals for the library tab pills; null when a lookup fails
let counts = { at: 0, value: { albums: null, playlists: null } };

app.get('/api/counts', wrap(async (_req, res) => {
  if (Date.now() - counts.at > 300_000) {
    const [albums, playlists] = await Promise.all([
      // the same full list the daily shelf shuffles, so it is usually cached already
      allAlbums().then((all) => all.length).catch(() => null),
      listPlaylists()
        .then((all) => all.length)
        .catch(() => null),
    ]);
    counts = { at: Date.now(), value: { albums, playlists } };
  }
  res.json(counts.value);
}));

app.get('/api/artists', wrap(async (_req, res) => {
  const response = await call('getArtists');
  const artists = (response.artists?.index ?? [])
    .flatMap((index) =>
      (index.artist ?? []).map((artist) => ({
        id: artist.id,
        name: artist.name,
        albumCount: artist.albumCount,
        coverArt: artist.coverArt,
      })),
    );
  // same rule as the albums: `"Heroes"` sorts under H, symbols-only first
  res.json({ artists: alphabeticalBy(artists, 'name') });
}));

app.get('/api/artists/:id', wrap(async (req, res) => {
  const response = await call('getArtist', { id: req.params.id });
  res.json({
    artist: { id: response.artist.id, name: response.artist.name, coverArt: response.artist.coverArt },
    albums: (response.artist.album ?? []).map(album),
  });
}));

// every track an artist has, album order; the client's "play all" needs one list
app.get('/api/artists/:id/songs', wrap(async (req, res) => {
  const artist = await call('getArtist', { id: req.params.id });
  const albums = artist.artist.album ?? [];
  const songsOf = await Promise.all(
    albums.map((entry) =>
      call('getAlbum', { id: entry.id }).then(
        (albumResponse) => (albumResponse.album.song ?? []).map(song),
        () => [],
      ),
    ),
  );
  res.json({ songs: songsOf.flat() });
}));

app.get('/api/cover/:id', wrap(async (req, res) => {
  const size = clampCount(req.query.size, 300, 16, 1200);
  let art;
  try {
    art = await binary('getCoverArt', { id: req.params.id, size });
  } catch (err) {
    // a cover that is missing now may be resolved later, so do not let a failure be
    // remembered: a cached miss outlives the fix and looks like lost artwork
    res.setHeader('Cache-Control', 'no-store');
    throw err;
  }
  res.setHeader('Content-Type', art.contentType);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.end(art.body);
}));

// --------------------------------------------------------------------- lyrics

const lyricsCache = new Map();
const LYRIC_TTL = 24 * 60 * 60 * 1000;
/**
 * One entry per song ever asked for, each holding its whole lyric text. Bounded, so
 * a long-lived container on a large library does not grow by one song per listen.
 */
const LYRICS_CACHE_MAX = 400;

const LRCLIB_HEADERS = { 'User-Agent': 'juuku/0.1 (local jukebox remote)' };

function lyricsFromLrclibBody(body) {
  const synced = body.syncedLyrics ? parseLrc(body.syncedLyrics) : null;
  const plain = body.plainLyrics
    ? body.plainLyrics
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .map((text) => ({ text: text.trim() }))
    : null;
  const lines = synced?.length ? synced : plain;
  if (!lines?.length) return null;
  return { source: 'lrclib', synced: Boolean(synced?.length), lines };
}

async function lrclibJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: LRCLIB_HEADERS });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

/**
 * LRCLIB has a strict endpoint that wants the exact names and duration, and a
 * search endpoint that tolerates the tags we actually have. Files often carry
 * "Rong feat. Robyn" while LRCLIB indexes "Rong", so a search with the featured
 * credit stripped and a duration match is what usually resolves it.
 */
async function lyricsFromLrclib(entry) {
  const title = cleanTitle(entry.title);
  const artist = cleanArtist(entry.artist);
  // a remix, edit or live take usually has no lyrics of its own, and the original's
  // words and timings do not fit it: require the same title instead of hunting
  const versioned = versionMarked(entry.title);

  const exact = new URL('https://lrclib.net/api/get');
  exact.searchParams.set('artist_name', entry.artist ?? '');
  exact.searchParams.set('track_name', entry.title ?? '');
  if (entry.album) exact.searchParams.set('album_name', entry.album);
  if (entry.duration) exact.searchParams.set('duration', String(entry.duration));
  const hit = await lrclibJson(exact).catch(() => null);
  // the exact endpoint is no safer than the search for a version: LRCLIB answered a
  // remix title with the original's words, so the returned title has to be ours
  const direct =
    hit && (!versioned || sameTitle(hit.trackName ?? hit.title ?? '', entry.title))
      ? lyricsFromLrclibBody(hit)
      : null;
  if (direct) return direct;

  const searches = versioned
    ? [{ track: entry.title, artist, expectTitle: entry.title, tolerance: 3 }]
    : [
        { track: title, artist, expectTitle: title, tolerance: 3 },
        { track: title, expectTitle: title, tolerance: 3 },
      ];

  for (const query of searches) {
    if (!query.track) continue;
    const search = new URL('https://lrclib.net/api/search');
    search.searchParams.set('track_name', query.track);
    if (query.artist) search.searchParams.set('artist_name', query.artist);
    const results = await lrclibJson(search).catch(() => null);
    const best = pickCandidate(results, entry.duration, query.tolerance, { expectTitle: query.expectTitle });
    if (best) {
      // only trust the timestamps when the lengths agree; otherwise take the words
      // unsynced rather than scroll them against the wrong recording
      const body = best.timingTrusted ? best.entry : { plainLyrics: best.entry.plainLyrics };
      const found = lyricsFromLrclibBody(body);
      if (found) return found;
    }
  }
  return null;
}

app.get('/api/lyrics/:id', wrap(async (req, res) => {
  const id = req.params.id;
  const cached = lyricsCache.get(id);
  if (cached && cached.expires > Date.now()) return res.json(cached.value);

  const response = await call('getLyricsBySongId', { id });
  const blocks = response.lyricsList?.structuredLyrics ?? [];
  const block =
    blocks.find((candidate) => candidate.line?.some((line) => line.start !== undefined)) ?? blocks[0];

  let payload = { source: 'none', synced: false, lines: [] };
  if (block?.line?.length) {
    payload = {
      source: 'navidrome',
      synced: block.line.some((line) => line.start !== undefined),
      lines: block.line.map((line) => ({ time: line.start, text: line.value ?? '' })),
    };
  } else if (req.query.lookup === '1') {
    // Opt-in only (Settings): LRCLIB guesses. It hands the original's words to a
    // remix, gives instrumental tracks somebody else's lyrics, and files junk under
    // titles that look close, so a file without lyrics shows none by default.
    const songResponse = await call('getSong', { id }).catch(() => null);
    const huntable = songResponse?.song && !versionMarked(songResponse.song.title);
    if (huntable) {
      payload = (await lyricsFromLrclib(songResponse.song).catch(() => null)) ?? payload;
    }
  }

  if (lyricsCache.size >= LYRICS_CACHE_MAX) {
    // insertion order: the least recently added lyric set goes first
    lyricsCache.delete(lyricsCache.keys().next().value);
  }
  lyricsCache.set(id, { value: payload, expires: Date.now() + LYRIC_TTL });
  res.json(payload);
}));

// ---------------------------------------------------------------- playlists

const playlistMeta = (entry) => ({
  id: entry.id,
  name: entry.name,
  comment: entry.comment,
  songCount: entry.songCount ?? 0,
  duration: entry.duration,
  owner: entry.owner,
  coverArt: entry.coverArt,
  created: entry.created,
  changed: entry.changed,
  // the heart button owns this one; deleting it would orphan every favourite
  protected: entry.id === STARRED_ID || (FAVORITES_MODE === 'playlist' && entry.name === FAVORITES_PLAYLIST),
});

// With JUUKU_FAVORITES=stars the starred songs are one more playlist under this id, so
// the app shows them on the same page the Favorites playlist gets in the default mode.
const STARRED_ID = 'starred';
const isStarred = (id) => FAVORITES_MODE === 'stars' && id === STARRED_ID;

/** Navidrome's starred songs, shaped like a Subsonic playlist. */
async function starredPlaylist() {
  const entry = (await call('getStarred2')).starred2?.song ?? [];
  return {
    id: STARRED_ID,
    name: FAVORITES_PLAYLIST,
    songCount: entry.length,
    duration: entry.reduce((sum, item) => sum + (item.duration ?? 0), 0),
    // the newest star with art: not every file carries a cover
    coverArt: entry.find((item) => item.coverArt)?.coverArt,
    entry,
  };
}

/** Navidrome's playlists, with the starred one first in stars mode. */
async function listPlaylists() {
  const real = (await call('getPlaylists')).playlists?.playlist ?? [];
  if (FAVORITES_MODE !== 'stars') return real;
  const { entry: _songs, ...starred } = await starredPlaylist();
  // the old Favorites playlist, once its songs were copied to stars
  const hidden = favoritesMigration.hidden();
  return [starred, ...real.filter((entry) => entry.id !== hidden)];
}

async function readPlaylist(id) {
  return isStarred(id) ? starredPlaylist() : (await call('getPlaylist', { id })).playlist;
}

app.get('/api/playlists', wrap(async (_req, res) => {
  res.json({ playlists: (await listPlaylists()).map(playlistMeta) });
}));

app.get('/api/playlists/:id', wrap(async (req, res) => {
  const playlist = await readPlaylist(req.params.id);
  res.json({ playlist: playlistMeta(playlist), songs: (playlist.entry ?? []).map(song) });
}));

app.post('/api/playlists', wrap(async (req, res) => {
  const name = String(req.body?.name ?? '').trim();
  if (!name) throw badRequest('name is required');
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const response = await call('createPlaylist', { name, songId: ids }, { repeat: ['songId'] });
  res.status(201).json({ playlist: playlistMeta(response.playlist) });
}));

app.post('/api/playlists/:id/songs', wrap(async (req, res) => {
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || ids.length === 0) throw badRequest('ids must be a non-empty array');
  if (isStarred(req.params.id)) await call('star', { id: ids }, { repeat: ['id'] });
  else await call('updatePlaylist', { playlistId: req.params.id, songIdToAdd: ids }, { repeat: ['songIdToAdd'] });
  const playlist = await readPlaylist(req.params.id);
  res.json({ playlist: playlistMeta(playlist), songs: (playlist.entry ?? []).map(song) });
}));

app.delete('/api/playlists/:id', wrap(async (req, res) => {
  const playlist = await readPlaylist(req.params.id).catch(() => null);
  const name = playlist?.name;
  if (playlist && playlistMeta(playlist).protected) {
    throw new ApiError(409, `“${FAVORITES_PLAYLIST}” is where the heart saves tracks - it can’t be deleted`);
  }
  await call('deletePlaylist', { id: req.params.id });
  res.json({ deleted: req.params.id, name });
}));

// the index is resolved here and the write follows, so two devices removing at once
// used to resolve the same index and delete the same slot twice
app.delete('/api/playlists/:id/songs/:songId', wrap(async (req, res) => serialWrite(async () => {
  if (isStarred(req.params.id)) {
    await call('unstar', { id: req.params.songId });
  } else {
    const songs = ((await readPlaylist(req.params.id)).entry ?? []).map(song);
    const index = songs.findIndex((entry) => entry.id === req.params.songId);
    if (index >= 0) {
      await call('updatePlaylist', { playlistId: req.params.id, songIndexToRemove: index });
    }
  }
  const after = await readPlaylist(req.params.id);
  res.json({ playlist: playlistMeta(after), songs: (after.entry ?? []).map(song) });
})));

// ----------------------------------------------------------------- favourites

async function findFavoritesPlaylist() {
  const response = await call('getPlaylists');
  return (response.playlists?.playlist ?? []).find((entry) => entry.name === FAVORITES_PLAYLIST) ?? null;
}

async function favoritesPayload() {
  if (FAVORITES_MODE === 'stars') {
    const { entry } = await starredPlaylist();
    return { mode: FAVORITES_MODE, playlistId: STARRED_ID, songs: entry.map(song) };
  }
  const playlist = await findFavoritesPlaylist();
  if (!playlist) return { mode: FAVORITES_MODE, playlistId: null, songs: [] };
  const response = await call('getPlaylist', { id: playlist.id });
  return { mode: FAVORITES_MODE, playlistId: playlist.id, songs: (response.playlist.entry ?? []).map(song) };
}

app.get('/api/favorites', wrap(async (_req, res) => {
  res.json(await favoritesPayload());
}));

app.post('/api/favorites', wrap(async (req, res) => {
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || ids.length === 0) throw badRequest('ids must be a non-empty array');

  if (FAVORITES_MODE === 'stars') {
    await call('star', { id: ids }, { repeat: ['id'] });
    return res.json(await favoritesPayload());
  }

  const { playlistId, songs: existing } = await favoritesPayload();
  const known = new Set(existing.map((entry) => entry.id));
  const toAdd = ids.filter((id) => !known.has(id));
  if (toAdd.length === 0) return res.json(await favoritesPayload());

  if (!playlistId) {
    await call('createPlaylist', { name: FAVORITES_PLAYLIST, songId: toAdd }, { repeat: ['songId'] });
  } else {
    await call('updatePlaylist', { playlistId, songIdToAdd: toAdd }, { repeat: ['songIdToAdd'] });
  }
  res.json(await favoritesPayload());
}));

// same read-then-write pair as the playlist rows: the heart is one playlist, so two
// deletes racing here lose a different track than the one that was asked for
app.delete('/api/favorites/:id', wrap(async (req, res) => serialWrite(async () => {
  if (FAVORITES_MODE === 'stars') {
    await call('unstar', { id: req.params.id });
    return res.json(await favoritesPayload());
  }
  const { playlistId, songs } = await favoritesPayload();
  const index = songs.findIndex((entry) => entry.id === req.params.id);
  if (playlistId && index >= 0) {
    await call('updatePlaylist', { playlistId, songIndexToRemove: index });
  }
  res.json(await favoritesPayload());
})));

// an unknown /api path is not a page of the app: without this the SPA catch-all
// answered it with index.html and a 200, which reads as "expected JSON" far away
app.use('/api', (_req, res) => res.status(404).json({ error: 'No such endpoint' }));

const dist = join(process.cwd(), 'dist');
if (existsSync(dist)) {
  app.use(
    express.static(dist, {
      setHeaders(res, path) {
        // hashed assets never change; the shell must, or an installed app keeps
        // showing a build from days ago
        if (path.endsWith('index.html') || path.endsWith('manifest.webmanifest')) {
          res.setHeader('Cache-Control', 'no-cache');
        } else if (path.includes(`${sep}assets${sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    }),
  );
  app.get('/{*path}', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(join(dist, 'index.html'));
  });
}

app.listen(PORT, HOST, () => {
  console.log(`juuku api on http://${HOST}:${PORT}`);
  if (FAVORITES_MODE === 'stars') console.log('favorites: Navidrome stars (JUUKU_FAVORITES=stars)');
  // with an API key this asks Navidrome, which may not be up yet
  serverInfo().then(
    ({ url, user }) => console.log(`navidrome: ${url} as ${user}`),
    (err) => console.warn(`navidrome: ${err.message}`),
  );
  void syncFavorites();
});

/** Records the favorites mode of this start and runs the one-time copy if asked for. */
async function syncFavorites(attempt = 1) {
  try {
    const { user } = await serverInfo();
    const copied = await favoritesMigration.run({ user, mode: FAVORITES_MODE, migrate: FAVORITES_MIGRATE });
    if (copied !== null) {
      const songs = copied === 1 ? 'song' : 'songs';
      console.log(FAVORITES_MODE === 'stars'
        ? `favorites: starred ${copied} ${songs} from the ${FAVORITES_PLAYLIST} playlist`
        : `favorites: added ${copied} starred ${songs} to the ${FAVORITES_PLAYLIST} playlist`);
    }
  } catch (err) {
    // Navidrome may still be starting next to us: try again for a few minutes
    if (attempt >= 10) return console.warn(`favorites: copy not done, ${err.message}`);
    setTimeout(() => void syncFavorites(attempt + 1), 30_000).unref();
  }
}
