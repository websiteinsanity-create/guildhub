'use strict';
// Session controls 2026-12-03: a live session world for the normal GuildHub Session tab.
// REAL code: Shotcaller src/api.js handleApi, src/lifecycle.js, src/session.js (the Session class, run in a vm like
// Shotcaller's own session harness so relay/audio transports can be replaced) and src/janitor.js (the real move /
// disconnect / delete cleanup). Optionally the real src/runtime.js with the real Alliance Bridge (bridge:true).
// SIMULATED: Discord only - two guilds (ours and the alliance partner) with voice channels, members and voice states.
// A move really changes the user's voice state; a disconnect removes it; a deleted channel disappears. Relay bots
// and audio are inert test doubles (voice transport cannot be exercised without Discord). Fictional names and IDs.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { loadShotcaller, SKIP, SC, GUILD, snow } = require('./sc-world');

const ALLY = '222222222222222222';
const unknown = () => Object.assign(Error('Unknown Channel'), { code: 10003, status: 404 });

function fakeGuild(id, client, ChannelType, log) {
  const g = { id, available: true, client, roles: { everyone: { id } }, fetchAuditLogs: async () => ({ entries: new Map() }) };
  const channels = new Map(), members = new Map(), voice = new Map();
  let created = 0;
  g.denied = new Set();
  g.channels = {
    cache: Object.assign(channels, { find(fn) { for (const c of channels.values()) if (fn(c)) return c; return undefined; } }),
    fetch: async (cid) => { if (cid === undefined) return channels; const c = channels.get(String(cid)); if (!c) throw unknown(); return c; },
    create: async (options) => { const c = g.addVoice(snow((id === GUILD ? 800 : 900) + (++created)), options.name); log.push(['create', id, c.id, c.name]); return c; },
  };
  g.members = { cache: members, me: { id: 'main' }, fetch: async (uid) => { const m = members.get(String(uid)); if (!m) throw Object.assign(Error('Unknown Member'), { code: 10007 }); return m; } };
  g.voiceStates = { cache: voice };
  g.addVoice = (cid, name) => {
    const c = { id: cid, name, type: ChannelType.GuildVoice, guild: g, guildId: g.id, parentId: null, userLimit: 0, viewable: true,
      permissionOverwrites: { cache: new Map() },
      permissionsFor: () => ({ has: () => !g.denied.has(cid) }),
      get members() { return new Map([...voice.values()].filter((v) => v.channelId === cid).map((v) => [v.id, v.member])); },
      get full() { return this.userLimit > 0 && this.members.size >= this.userLimit; },
      delete: async () => { channels.delete(cid); log.push(['delete', g.id, cid, c.name]); },
      setName: async (n) => { c.name = n; return c; }, send: async () => {}, fetch: async () => c };
    channels.set(cid, c);
    return c;
  };
  // A Discord user in a voice channel. setChannel(null) disconnects; a channel of another guild is refused (Discord
  // cannot move a member across guilds).
  g.person = (uid, name, channel, { bot = false } = {}) => {
    const member = { id: uid, displayName: name, user: { id: uid, username: name, bot }, guild: g };
    member.voice = {
      get channelId() { return voice.get(uid)?.channelId ?? null; },
      setChannel: async (dest) => {
        if (dest === null) { voice.delete(uid); log.push(['disconnect', g.id, uid]); return member; }
        if (!dest || dest.guild !== g || !channels.has(dest.id)) throw Object.assign(Error('Target channel is not in this guild'), { status: 400 });
        const from = voice.get(uid)?.channelId;
        voice.set(uid, { id: uid, channelId: dest.id, member, mute: false, deaf: false });
        log.push(['move', g.id, uid, from, dest.id]);
        return member;
      },
      disconnect: async () => member.voice.setChannel(null),
    };
    members.set(uid, member);
    if (channel) voice.set(uid, { id: uid, channelId: channel.id, member, mute: false, deaf: false });
    return member;
  };
  // Who is where, by channel name (the evidence format).
  g.occupancy = () => {
    const out = {};
    for (const c of [...channels.values()].sort((a, b) => a.name.localeCompare(b.name))) out[c.name] = [];
    for (const v of voice.values()) { const c = channels.get(v.channelId); const n = v.member?.displayName || v.id; (out[c ? c.name : `#${v.channelId}`] ||= []).push(n + (v.member?.user?.bot ? ' (bot)' : '')); }
    for (const k of Object.keys(out)) out[k].sort();
    return out;
  };
  return g;
}

// relays: relay tokens available to the session (capacity = number of parties that can have a relay).
// music: install the real guild music control exactly as Shotcaller's index.js does (manual, session-bound, scoped to
// our guild), with its library in a temporary data directory and a local FFmpeg. The real config must have music
// enabled (SHOTCALLER_MUSIC_ENABLED=1 and INSANITY_GUILD_ID set before Shotcaller is first loaded in the process).
async function liveWorld({ key, relays = 4, partyNames = ['Party 2', 'Party 3'], bridge = false, music = false, musicDir = null } = {}) {
  const sc = loadShotcaller(key);
  const scRequire = createRequire(path.join(SC, 'src', 'session.js'));
  const discord = scRequire('discord.js');
  const { ChannelType } = discord;
  const janitor = scRequire('./janitor');            // the real janitor (same module instance the real lifecycle uses)
  const log = [];
  const client = Object.assign(new EventEmitter(), { isReady: () => true, user: { id: 'main' }, guilds: { cache: new Map() }, ws: { ping: 12 } });
  const guild = fakeGuild(GUILD, client, ChannelType, log);
  const ally = fakeGuild(ALLY, client, ChannelType, log);
  client.guilds.cache.set(GUILD, guild); client.guilds.cache.set(ALLY, ally);

  // Our guild: the session's own voice channel (Party 1), a staging channel, a lounge, a lobby (end destination).
  const raid = guild.addVoice(snow(1), 'Raid Lead');
  const staging = guild.addVoice(snow(2), 'Staging');
  const lounge = guild.addVoice(snow(3), 'Lounge');
  const lobby = guild.addVoice(snow(4), 'Lobby');
  const allyHall = ally.addVoice(snow(901), 'Alliance Hall');

  // The configured default end/close destination, as PARTY_CLOSE_DESTINATIONS=<guild>=<Lobby> would set it in the
  // real config (GET /session reports it as partyDestinationDefaultId). Restored by close().
  const realConfig = scRequire('./config');
  const previousDefault = realConfig.partyCloseDestinations.get(GUILD);
  realConfig.partyCloseDestinations.set(GUILD, lobby.id);
  // The real Session class in a vm with inert relay/audio transports (as Shotcaller's session harness does).
  const relayTokens = Array.from({ length: relays }, (_, i) => 'relay-token-' + i);
  const config = { relayTokens, mainToken: 'main', calloutAutoOffMs: 20000, partyPlacement: 'inplace', partyCloseDestinations: new Map([[GUILD, lobby.id]]), dataDir: sc.tmp };
  class Relay {
    constructor(token, slot) { Object.assign(this, { token, slot, client: { user: { id: 'relay-' + slot }, isReady: () => true } }); }
    async login() {}
    async connect(id) { if (w.gate) await w.gate; const speaking = Object.assign(new EventEmitter(), { users: new Map() }); this.connection = { state: { status: 'ready' }, receiver: { speaking } }; this.channelId = id; log.push(['relay-connect', this.slot, id]); }
    async destroy() { this.destroyed = true; log.push(['relay-destroy', this.slot]); }
  }
  const stubs = { './config': config, './relay': { Relay }, './janitor': janitor, './audio': { AudioRouter: class {}, prioritySourceIsCurrent: () => true },
    './speakingflags': { watchSpeakingFlags: () => () => {} },
    '@discordjs/voice': { VoiceConnectionStatus: { Ready: 'ready' }, joinVoiceChannel() {}, entersState: async () => {}, createAudioPlayer() {}, createAudioResource() {}, StreamType: {} } };
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(SC, 'src', 'session.js'), 'utf8'), { module: mod, exports: mod.exports, console, setTimeout, clearTimeout, setInterval, clearInterval, require: (n) => stubs[n] || scRequire(n) });
  const s = new mod.exports.Session(guild, raid, null, 1 + partyNames.length);
  const parties = partyNames.map((n, i) => guild.addVoice(snow(10 + i), n));
  for (const c of parties) janitor.track(c, 'live-logical');
  const relay = (slot, channelId) => { const r = new Relay(relayTokens[slot], slot); r.connection = { state: { status: 'ready' }, receiver: { speaking: Object.assign(new EventEmitter(), { users: new Map() }) } }; r.channelId = channelId; return r; };
  Object.assign(s, { sessionId: 'live-session-1', logicalSessionId: 'live-logical', operationId: null,
    channels: [raid, ...parties], createdChannels: [...parties], relays: [raid, ...parties].map((c, i) => relay(i, c.id)), relaySlots: [raid, ...parties].map((_, i) => i),
    voiceListener: () => {}, syncMainCaller: () => {}, postCallout: async () => {}, checkpoint() {},
    audio: { refreshTargets() {}, dropTarget() {}, dropReceiver() {}, dropUserSource() {}, stop() {}, stopBroadcast() {}, stopAdditionalFor() {}, broadcast() {}, additionalBroadcast() {}, mixers: new Map(), streams: new Map(), stats: {} } });
  const sessions = new Map([[GUILD, s]]);

  let runtime = null;
  if (bridge) {
    const { Runtime } = scRequire('./runtime');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-live-rt-'));
    fs.writeFileSync(path.join(dir, 'runtime.json'), JSON.stringify({ version: 1, sessions: {}, bridge: { desired: true } }));
    runtime = new Runtime(sessions, client, { dataDir: dir, relayTokens, insanityGuildId: GUILD, allianceGuildId: ALLY });
  }

  if (music) {
    const { createMusicControl } = scRequire('./optional-playback');
    const decoderPath = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((f) => fs.existsSync(f));
    const dataDir = musicDir || fs.mkdtempSync(path.join(os.tmpdir(), 'sc-live-music-'));
    sessions.music = createMusicControl(sessions, new Map(), () => {}, { dataDir, enabled: true, decoderPath, guildScope: GUILD, manualOnly: true });
    sessions.musicDir = dataDir;
  }

  const server = http.createServer(async (req, res) => { const handled = await sc.api.handleApi(req, res, sessions, client); if (!handled) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"Not found"}'); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // w.gate: while set to a promise, every new relay connection waits for it (holds an Add party in flight).
  const w = {
    gate: null,
    url: `http://127.0.0.1:${server.address().port}`, guild, ally, client, sessions, session: s, runtime, log, janitor,
    channels: { raid, staging, lounge, lobby, allyHall, parties },
    // Session-side facts for the evidence: the session's channels (names, in order) and its relay slots.
    sessionView: () => { const cur = sessions.get(GUILD); const x = cur?.channels ? cur : null; return x ? { active: !cur.lifecycle, sessionId: x.sessionId, channels: x.channels.map((c) => c.name), relaySlots: [...x.relaySlots], paused: !!x.paused, muted: !!x.muted } : { active: false, lifecycle: cur?.lifecycle || 'inactive' }; },
    state: () => ({ session: w.sessionView(), ours: guild.occupancy(), alliance: ally.occupancy() }),
    close: () => new Promise((r) => server.close(r)).then(() => { if (previousDefault === undefined) realConfig.partyCloseDestinations.delete(GUILD); else realConfig.partyCloseDestinations.set(GUILD, previousDefault); }),
  };
  return w;
}

module.exports = { liveWorld, ALLY, GUILD, SKIP, SC, snow };
