# Google Calendar setup for availability and booking

Authorized Google Calendar access is required for both availability and
booking. The telephone flow exposes `check_availability`,
`propose_appointment`, and `confirm_appointment`. Events are created only
after explicit booking confirmation. No audio or transcripts are retained.

## What Jacob does (bounded human steps)

1. **Create a Web-app OAuth client** in the Google Cloud console for
   `jacob@stephens.page`, with this authorized redirect URI:
   `https://scheduler.stephens.page/calendar/auth/callback`.
   Request only these scopes when consenting:
   - `openid`
   - `email`
   - `https://www.googleapis.com/auth/calendar.freebusy` (read availability)
   - `https://www.googleapis.com/auth/calendar.events.owned` (create the
     confirmed appointment on a calendar Jacob owns)
2. **Authorize in the browser**: put `GOOGLE_CALENDAR_CLIENT_ID`,
   `GOOGLE_CALENDAR_CLIENT_SECRET`, `OPERATOR_TOKEN`, and `OPERATOR_EMAIL`
   in `/etc/scheduling-agent/scheduling-agent.env`, restart the service, then
   open `https://scheduler.stephens.page/calendar/auth/start`. Submit the
   operator token in the form. Do not put the token in the address bar.
   A match sets the short-lived session cookie and sends the browser back
   to the setup page. Click through to Google as the configured operator
   address (`OPERATOR_EMAIL`, or `jacob@stephens.page` when that variable
   is unset), approve offline access so the server can refresh, and you
   will land on a confirmation page. The exchange happens server-side;
   codes and tokens never render. The service stores the refresh token
   only when the ID token's verified email matches that address. The
   refresh token is stored with owner-only permissions in
   `/var/lib/scheduling-agent`. The form body is limited to 1 KiB.
3. **Authorize without the browser instead** (fallback; needs a Desktop-app
   client with a localhost redirect):
   ```bash
   GOOGLE_CALENDAR_CLIENT_ID=... npm run calendars:auth-url
   GOOGLE_CALENDAR_CLIENT_ID=... GOOGLE_CALENDAR_CLIENT_SECRET=... \
     SCHEDULING_DATA_DIR=/var/lib/scheduling-agent \
     npm run calendars:auth -- --code <code>
   ```
4. **Validate candidate calendar IDs** and ask Jacob to choose. The
   minimal scopes authorize `freeBusy` but not browsing by name, so copy
   candidate IDs from Google Calendar Settings > Integrate calendar and check
   reachability (prints `ok` / `UNREACHABLE` per ID, no event content read):
   ```bash
   npm run calendars:list -- --calendars <id,...>
   ```
   With no `--calendars` flag it checks the `primary` alias. Run this from a
   repo checkout with `GOOGLE_CALENDAR_CLIENT_ID`,
   `GOOGLE_CALENDAR_CLIENT_SECRET`, and `GOOGLE_CALENDAR_REFRESH_TOKEN` in
   the environment; there is no checkout on the server (deploys ship `dist/`
   only).
5. **Persist his explicit selection** (primary destination plus every
   calendar that represents a real commitment):
   ```bash
   SCHEDULING_DATA_DIR=/var/lib/scheduling-agent \
     npm run calendars:select -- --primary <id> --conflicts <id,...>
   ```
   Nothing is inferred: until this step completes, callers hear that
   calendar data is unavailable rather than an empty schedule.
6. **Verify with a controlled inbound call**: dial the dedicated number from
   the allowlisted caller, ask for a weekday date, and confirm the agent
   offers permitted 30-minute starts in Eastern Time. To book, give a name,
   speak and confirm a callback number (it may differ from caller ID),
   listen to the full readback, and explicitly agree. Then check the
   selected destination calendar for one 30-minute busy event titled
   `Appointment with <name>`, with the callback number and optional purpose
   in the description, no attendees, no Google Meet link, and only a 10-minute
   popup reminder. Confirm the authorized account received no invitation,
   update email, or email reminder. Evidence must hold no
   audio/transcript/recording fields:
   ```bash
   SCHEDULER_URL=https://scheduler.stephens.page \
   EVIDENCE_TOKEN=... \
   npm run smoke:pstn
   ```
   Until the [production campaign](production-acceptance.md) passes, keep
   `ALLOWED_CALLER_NUMBERS` set. Calendar writes stay off until
   `SCHEDULING_ALLOW_CALENDAR_WRITES=true` is set; use a test calendar as the
   selected primary destination until event-shape and inbox checks pass, then
   switch to Google's `primary` alias for the controlled production
   appointment. Opening the number to the public is a separate cutover
   (`SCHEDULING_PUBLIC_ADMISSION=true`); see [operations](operations.md).

7. **Prove stored notification fields on the authorized account** (GET, not
   insert parameters). This writes one throwaway event on a test calendar,
   inspects attendees / Meet / reminders as stored, then deletes it:
   ```bash
   npm run calendars:verify-booking -- --calendar <test-calendar-id>
   ```
   It refuses the `primary` alias unless you pass `--allow-primary`. After a
   real telephone booking, also confirm the account inbox received no
   invitation, update email, or email reminder.

On the host, credential and selection files live under
`/var/lib/scheduling-agent` (`google-client.json`, `google-refresh`,
`scheduling-calendars.json`, all mode `0600`, owned by
`scheduling-agent`). The same values may instead be supplied as
`GOOGLE_CALENDAR_CLIENT_ID`, `GOOGLE_CALENDAR_CLIENT_SECRET`,
`GOOGLE_CALENDAR_REFRESH_TOKEN`, `SCHEDULING_PRIMARY_CALENDAR`,
`SCHEDULING_CONFLICT_CALENDARS`, and `SCHEDULING_ALLOW_CALENDAR_WRITES` in
`/etc/scheduling-agent/scheduling-agent.env`.

## Availability rules now enforced from real data

- Starts Monday–Friday on the hour or half-hour; each 30-minute appointment
  fits inside 10:00–17:00 America/New_York (latest start 16:30).
- At least 72 elapsed hours of notice and at most 14 days ahead, weekends
  included in the elapsed notice. A Monday 14:00 call first offers Thursday
  14:00.
- Busy intervals from every selected calendar block slots, including all-day
  busy events. Events marked free never block (free/busy omits them).
- The agent offers at most four options per date, names the timezone, and
  converts to a requested timezone on demand. Ambiguous dates are clarified,
  never guessed. Existing event names and details are never exposed.
- No slot produces an honest no-availability answer. A required-calendar read
  error or revoked authorization produces an unavailable answer, never an
  empty-calendar assumption.

## Notes and limits

- An OAuth app left in **Testing** gets refresh tokens that expire after
  seven days. Complete the applicable consent-screen publishing configuration
  for persistent operation.
- If authorization is revoked or Google cannot be reached, callers hear an
  unavailable response. Re-authorize from step 2; no code change is needed.
- Refresh credentials stay outside source control (`.gitignore` covers
  `.env*` and `.scratch/`), model context, and logs. Error messages carry
  bounded categories only, never secrets or caller contact data.
- The HTTPS vhost for `scheduler.stephens.page` writes
  `/var/log/apache2/scheduler.stephens.page-access.log` and leaves
  `/calendar/auth/` requests out of that log.
- Booking confirmation is tied to the current proposal on that call.
  `confirm_appointment` creates the appointment only when the caller has
  explicitly agreed (`confirmed: true`), the `proposalId` is the current one,
  and a completed assistant response has already read that proposal back.
  Otherwise it returns `readback_incomplete` with missing field names and
  creates no appointment. `propose_appointment` returns a spoken `readback`
  string and the structured `fields`. The agent says the string word for
  word. After an incomplete confirmation it gives one fresh complete
  Readback and asks for agreement again before retrying. After a second
  incomplete confirmation of that proposal it invites the caller to try later.
  The readback counts as finished only when `response.done` reports status
  `completed` and one copy of that response's assistant speech contains every
  returned field in spoken form. The check requires the full callback
  digits, the date with weekday and any required year, both times with
  AM/PM, Eastern Time or Eastern, and every word of the name and optional
  purpose in order. A field inside a longer word or number does not count.
  The last statement of the date, times, timezone and callback number must be
  the correct one. If either copy of the response goes on to state a different
  value, those fields are reported missing until the agent states them in full
  again. Values mentioned before the Readback, and values inside the caller's
  name or purpose, are not corrections. A change to the name or purpose, or a
  bare number such as "make it three", is not detected.
  The transcript is taken from that response's `response.output_audio_transcript`
  events and from the completed response payload. Those are two sources of
  that response. Each source is retained only up to 2,000 characters.
  Text that would put its source over that limit is refused before it is
  retained. The response then covers no Readback field, and no further text
  from it is retained. A done transcript that only restates the retained
  text is not stored again when the extra copy would pass 2,000 characters.
  An equal transcript, a done transcript that contains the retained text, or
  a small edit of it still counts. They are compared in
  memory and not written to the appointment ledger, operational evidence, or
  logs. An Appointment proposal whose caller name or purpose would make the
  spoken Readback longer than 2,000 characters is rejected and does not
  replace the current proposal. Distinct fragments of
  one source are joined. A later fragment is appended unless it already
  contains the text held for that source, in which case the fragment is
  kept. The provider may stream the Readback one word at a time, and speech
  repeats its own words ("two PM to two thirty PM"), so a streamed fragment of
  at most one word is always the next piece of speech, even when that word was
  already said. A longer repeated fragment may be earlier text sent again. It
  can extend a field that already ends where it is appended. A field that
  appears only across that join, or only inside or at the leading edge of the
  repeated fragment, does not count. It does count once an unbroken done
  transcript or completed response payload states exactly the joined text,
  ignoring outer whitespace.
  An output-audio done transcript that is a small edit of the
  streamed deltas is appended even when one string contains the other, and
  that join is a repeated-fragment join. When that appended copy contains
  the streamed deltas, a later fragment that contains the copy replaces
  the appended copy instead of joining onto the doubled text. The edit is
  small when the code-point edits are at most one eighth of the shorter
  text. A done transcript that continues the deltas rather than restating
  them, and distinct delta fragments of that streamed source, stay ordinary
  joins.
  A source that already contains the other is not appended, except for that
  small-edit done transcript. When the
  two sources are near-copies and neither contains the
  other, each source is compared on its own and they are not concatenated.
  The readback is finished only when one of those sources contains every
  returned field as its own value. A field in one source does not supply a
  field missing from the other, and a field cannot be formed by gluing the
  end of one source to the start of the other.
  The response and the assistant item that earned that finished Readback are
  remembered. A Telephone session forwards `output_audio_buffer.cleared` and
  `conversation.item.truncated` to Readback observation. The finished Readback
  is withdrawn only when one of those notices cuts that earning item off
  before its end: a cleared output buffer for the earning response, or a
  truncation of the earning item. Booking confirmation of the current
  Appointment proposal then needs a fresh complete Readback and writes no
  appointment. The Readback stays finished when caller speech starts and that
  item is not cut off. It stays finished when a later response is cancelled
  or does not cover the Readback.
  Input transcription stays off. A response that is not a completed readback
  of the current proposal does not create an appointment. Replacing the
  proposal clears the finished readback and requires a new completed readback
  of the replacement. Unclear assent, an interrupted readback, a stale
  proposal, or a refusal creates no event. Disconnecting before explicit
  agreement creates no event. Repeating the same completed confirmation
  returns that operation's outcome and does not insert a second event.
- The synthetic availability module from the previous slice is retired from
  the call path but kept under test as regression history.
