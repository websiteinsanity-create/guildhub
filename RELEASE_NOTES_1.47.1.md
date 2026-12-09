# GuildHub 1.47.1: release notes

Update from **1.47.0**. Companion: **Shotcaller 4.7.1** (the only supported pair). Image tag `guild-hall:1.47.1`.
Deployment: **PORTAINER-RUNBOOK-1.47.1-4.7.1.md**. Built from the accepted 1.47.0 source (combined fingerprint
`2ae9614bffc624d08ef7245c88b041df14f0d9da4eb025a5eb6e8bc902375589`) plus the three changes below; nothing else.

## Changes
1. **YouTube consent on VOD and Coaching with older sign-ins (LIVE defect 2026-12-03).** A sign-in whose session token
   predates Hotfix 1.46.2.2 (no session id) could never grant consent ("YouTube videos cannot be enabled for this
   session."). Such a sign-in now gets a per-token session id (a one-way hash of the token signature), so consent works
   and stays bound to exactly that sign-in. Unchanged: no YouTube request before consent, browser-session cookie only,
   withdrawal and logout end it, Alliance / SupportAI / read-only sessions stay refused. No global sign-out.
2. **Shotcaller session controls in the active Session tab** (officers):
   - **Add party channel**: adds one channel with its own relay to the running session (existing guarded bot operation;
     relay capacity, pending/unconfirmed creation and concurrent operations are refused with a clear message).
   - **Move players to parties**: explicitly moves eligible players who are assigned in the event's Party Manager plan
     from a chosen staging voice channel into their party channels of this session. Unassigned members, bots, people in
     other channels and privacy-locked/quarantined characters are not moved. Shows moved/skipped counts with reasons.
     Never automatic (not on start, pause or resume). Needs a session started from an event.
   - **Stop session** dialog: Move players (to a voice channel of this server; the configured default is preselected),
     Disconnect players, or Leave players in their channels (previous behaviour). With the Alliance Bridge enabled, the
     Keep Bridge Waiting / End Alliance Bridge choice is part of the same dialog and required. Cancel sends nothing.
3. **Guild music** (requires Shotcaller 4.7.1 with music enabled, see the runbook):
   - Administration → Operations → Audio Configuration: guild administrators upload (MP3, OGG, WAV; up to 9 MB,
     4 minutes per track), list and delete tracks of the guild library.
   - Shotcaller → Session → Session Music: officers and administrators choose a track and a channel of the active
     session, play, add to the queue, pause, skip and stop, and see the playback state.
   - Limited to the configured Insanity guild; not available to Alliance, SupportAI or read-only sessions. No autoplay,
     no entrance clips, no YouTube import. The bot control credential never reaches the browser.

## Compatibility and data
- No new persisted format, no migration, no change to the security ledger or data volumes. New audit entries use new
  action names (`shotcaller.add-party`, `shotcaller.distribute`, `shotcaller.music.*`).
- Reverse proxy: music uploads are sent as JSON up to about 13 MB to `/api/shotcaller/music/library`; any proxy body-size
  limit in front of GuildHub must allow that (Cloudflare's default does).
- Rollback to 1.47.0 needs no data restore (see the runbook).
