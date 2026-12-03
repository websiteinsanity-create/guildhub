# Daily Schedule: Discord message-slot reuse (existing behaviour, documented in RC2.2)

Documentation of the existing message-slot behaviour of GuildHub `1.46.2-hotfix.5.rc.4`, unchanged since RC2 (RC2.3 changed only the
game-day helper, see "Limits"). Code references: `server.js` `updateScheduleBlock` / `queueScheduleSync` (around lines 2001–2117) and
`buildEventMessage` (around line 1967).

## How the schedule is shown
- **Messages:** for the current game day (04:00 cutover in `config.defaultTimezone`, Europe/Berlin), GuildHub posts one banner message and then one message per event in the configured channel.
- **Order:** the event messages are kept in chronological order of event start.
- **Why slots are reused:** Discord cannot move or re-order existing messages, so GuildHub keeps the order by reusing the existing event messages as ordered "slots". Message *k* (by message ID) always shows the *k*-th event of the day.

## What happens on a change to the already-published day
Triggered by creating, re-timing, moving into or out of today, deleting or editing an event, and by RSVP changes. The synchronization runs debounced and serialized (one job at a time), and is retried after failures.

1. **An event leaves the day (deleted or moved away):** its current message is deleted. The remaining events are re-mapped onto the remaining slots.
2. **An event joins the day:**
   - A new message is **appended** at the bottom first, showing the new event.
   - If the event does not start last, all events are then re-mapped to the slots in time order.
   - Every slot whose event changed is **edited one message at a time**: text and buttons are replaced together in one edit.
3. **An event's time changes so that the order changes:** the same re-mapping and per-message edits run, without a new message.

## Consequences users can see
- **Temporary duplicate or missing event content.**
  - While the per-message edits of step 2 or 3 run, the channel briefly shows a mixed state. The new event appears at the bottom, then one event is shown twice and another is briefly missing, until the last affected message is edited.
  - The final state is always the complete, correctly ordered day.
  - The time this takes grows with the number of messages that shift: one Discord request each, plus a local save between steps.
  - On Discord errors or rate limits:
    - A new post (`postMessage`) is retried once after a 429, waiting at most 10 s.
    - An edit (`editMessage`, plain `api()`) is not retried in place: a failed or rate-limited edit ends that sync run.
    - The whole sync is then retried with back-off (1 s doubling up to 30 s).
  - So the mixed state can last from a moment to, in the worst case, tens of seconds.
- **Reactions and replies can end up on another event.**
  - Discord ties emoji reactions, replies, threads, pins, message links and jump links to a *message*, not to an event.
  - After a re-mapping, the message they belong to may show a different event. A reaction or reply made for event X can then sit under event Y.
  - GuildHub does not read or move reactions, replies or threads.
- **Native Discord interactions versus GuildHub RSVP buttons.**
  - **GuildHub's buttons** ("✅ <event>", "❌ Can't") carry the event's own ID (`schedrsvp:<eventId>:yes|no`). They are replaced in the same edit as the message text, so a visible button always belongs to the event shown in that message, including during a re-mapping.
  - **Effect of a click:** the RSVP is recorded for the event in the button's ID; a click on an outdated message still answers for the event it showed.
  - **Native Discord features are not linked to events:** reactions, replies, threads, pins and links. See the previous point.

## Limits of this assessment
- **Fixture evidence only:**
  - the end-to-end tests against the fake Discord API (`test/daily-schedule.test.js`, including a scenario with every edit delayed by 300 ms);
  - the in-process sync tests (`test/daily-schedule-sync.test.js`);
  - code reading.
- **Not observed against real Discord:**
  - real Discord latency, per-channel edit rate limits and 429 behaviour, and therefore how long the mixed state lasts;
  - how Discord clients render rapid successive edits;
  - how existing reactions, replies or threads look after a re-mapping.

  These remain **UNVERIFIED** and belong to the live-Discord acceptance scope (A06/A07).
- **Game-day boundary:**
  - Since RC2.3 the game day flips at 04:00 local guild time on every day, including the two DST-change days. Server and browser read the guild-local calendar date and hour directly.
  - Until RC2.2, the rule `guildDate(ms - 4 h)` flipped it at 05:00 (spring) or 03:00 (autumn) on those days.
  - Tests: `test/rc23-game-day.test.js` covers the helpers, dashboard and quote of the day; `test/daily-schedule.test.js` covers automatic and manual Discord posts on ordinary, spring-forward and fall-back days.
- **No redesign:** RC2.2 changes nothing in this implementation.
