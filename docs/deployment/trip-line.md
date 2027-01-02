# Trip line setup

A second telephone line that plans and prices a group trip during the call. It is off by default and separate from the scheduling line. See [ADR 0002](../adr/0002-run-the-trip-line-as-its-own-service.md).

## What it does on a call

- The voice model collects facts and calls tools. The private planner supplies every date, place and price.
- A plan is saved only after the agent was heard stating every key fact of the plan, the caller's own words answer the save question with a yes, and there is a name and contact. An answer with words still missing, or a yes to some other question, does not count.
- If the agent says a dollar amount no tool gave it, or says something is booked, it is told to correct itself aloud. This happens after the words are spoken; it cannot stop them.
- If the caller answers the save question twice and the provider returns no words either time, the plan is kept with `yesChecked: false`, so a person asks again.
- Nothing is booked and no message is sent. A person reads the saved trips and takes it from there.

## Set up a test number

1. Get a new number from the carrier. Do not reuse the scheduling number.
2. Register it with xAI as its own number, with its own webhook address. Keep the signing secret it returns; it is shown once.
3. On the server, create the user and folders:
   ```bash
   sudo useradd --system --user-group --shell /usr/sbin/nologin --home-dir /var/lib/trip-line trip-line
   sudo install -d -o trip-line -g trip-line -m 0700 /var/lib/trip-line
   sudo install -d -o root -g root -m 0700 /etc/trip-line
   sudo install -d -o root -g trip-line -m 0750 /opt/trip-line /opt/trip-line/current /opt/trip-line/planner
   sudo install -o root -g root -m 0600 ops/trip-line.env.example /etc/trip-line/trip-line.env
   ```
4. Run `npm ci && npm run build`, copy `dist/`, `package.json` and `package-lock.json` to `/opt/trip-line/current`, and run `npm ci --omit=dev` there. Unpack the private planner folder to `/opt/trip-line/planner`, so that `/opt/trip-line/planner/planner.mjs` exists. Both must be readable by the `trip-line` group and by nobody else.
5. Fill in `/etc/trip-line/trip-line.env`. Put only your own test phones in `TRIP_ALLOWED_CALLER_NUMBERS`.
6. Point an HTTPS address at `127.0.0.1:3532`, for example a new virtual host. Only `/xai/sip-webhook` and `/health` need to be reachable from outside.
7. Install the unit, set `TRIP_LINE_ENABLED=true`, and start it:
   ```bash
   sudo install -o root -g root -m 0644 ops/systemd/trip-line.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now trip-line
   curl -fsS --retry 5 --retry-connrefused http://127.0.0.1:3532/health
   ```

## Turn it off

`sudo systemctl disable --now trip-line`. Clear `TRIP_LINE_ENABLED` too, so that a manual start does nothing.

## Read the saved trips

```bash
sudo bash -c '. /etc/trip-line/trip-line.env; curl -fsS -H "Authorization: Bearer $TRIP_STAFF_TOKEN" http://127.0.0.1:3532/trips'
```

Each row has the caller's name and contact, the plan or the reason to call back, `yesChecked` and `changedAfterYes`. Rows are hidden after 90 days and deleted at the next start. They hold no speech, recording or student names unless a caller's request was written down with one.

## Cost

A call costs about $0.08 a minute, so a 10-minute call is about $0.83. Calls end at 15 minutes. The line stops taking calls near $25 a month until `TRIP_MONTHLY_TARGET_MICRO_USD` is raised.

## Check on the first real calls

These depend on the providers and cannot be tested without a number:

- The text of the caller's speech arrives (`yesChecked` is true on saved plans).
- The agent reads the plan out closely enough to be accepted the first time.
- Talking over the agent stops it, and answering at the very end of the read-back still counts.

## Before real customers call

The line has no public mode. Opening it needs a decision on who confirms prices, any promise that a person answers every call, and legal review of the price wording.
