# Telephone path setup

This records the isolated scheduling telephone path for GitHub issue #2.

## Isolation

Per [ADR 0001](../adr/0001-isolate-the-scheduling-service.md), the scheduler is a separate service from the existing voice agent:

- System user: `scheduling-agent`
- Loopback port: `3531`
- HTTPS edge: `https://scheduler.stephens.page`
- Credentials: `/etc/scheduling-agent/scheduling-agent.env`
- Durable state: `/var/lib/scheduling-agent`
- Unit: `scheduling-agent.service`

The existing voice agent's number and runtime are unchanged.

## Connection route

Direct SIP is the evaluated production route for this slice:

1. Dedicated Telnyx number
2. Telnyx FQDN SIP connection to `sip.voice.x.ai`
3. xAI `realtime.call.incoming` webhook to `https://scheduler.stephens.page/xai/sip-webhook`
4. Application joins `wss://api.x.ai/v1/realtime?call_id=...&reasoning.effort=high`

The SIP control WebSocket ignores the `model` query parameter when `call_id` is present. The service checks the model reported in `session.created` and `session.updated`. It requires Grok Voice 3.0 (`grok-voice-3.0`) and accepts `grok-voice-latest` as its documented alias. The service requests high reasoning with `reasoning.effort=high` and verifies it in `session.updated`. [xAI Realtime API](https://docs.grok.com/developers/rest-api-reference/inference/voice), [xAI model selection](https://docs.grok.com/developers/model-capabilities/audio/speech-to-speech#model-selection)

A different reported model ends the call with `model_mismatch`. The line stays down for that model until the required model is deliberately updated. A LiveKit worker would still call the same xAI voice generation and require the same model update. Rerun the [production acceptance campaign](production-acceptance.md) on the new model after changing the requirement.

## Public admission

Public callers stay off until the [production acceptance campaign](production-acceptance.md) passes. `ALLOWED_CALLER_NUMBERS` must contain the authorized smoke-call number unless `SCHEDULING_PUBLIC_ADMISSION=true`. Public start also requires calendar writes and Jacob's explicit calendar selection. Calendar event writes stay off unless `SCHEDULING_ALLOW_CALENDAR_WRITES=true`; keep the selected destination on a test calendar until that campaign's event-shape and inbox checks pass (see [calendar setup](calendar-setup.md) and [operations](operations.md)).

## Call bounds and monthly usage (issue #7)

One active caller, 10 minutes per scheduling call, and a $25/month
additional-provider-cost target (the already-paid server is excluded).

### Validated rates

Telnyx list prices were checked on 2026-09-07 and the Grok Voice 3.0 audio
rate on 2026-12-01. Account rates, geography, taxes, and billing granularity
can change the actual bill.

| Component | Rate | Source |
| --- | --- | --- |
| xAI Grok Voice 3.0 audio | $0.08/minute | [xAI pricing](https://docs.grok.com/developers/models/speech-to-speech) |
| Telnyx local inbound SIP | from $0.0032/minute | [Telnyx SIP pricing](https://telnyx.com/pricing/elastic-sip) |
| Dedicated Telnyx number | from $1/month fixed | [Telnyx SIP pricing](https://telnyx.com/pricing/elastic-sip) |

The application estimates each call at the combined $0.0832/minute rate.
The $25 amount is an operating target, not a guarantee that no carrier
fee can arise after an application cutoff. When rates are unconfigured or
invalid, the service pauses admissions with a bounded `budget_unavailable`
response instead of guessing.

### Admission accounting

- Each admitted call reserves one full 10-minute estimate plus a 25%
  margin for delayed billing (`SCHEDULING_RESERVE_MARGIN`).
- Fixed monthly charges (default $1 number rental via
  `SCHEDULING_FIXED_MONTHLY_MICRO_USD`) count against the $25 target
  (`SCHEDULING_MONTHLY_TARGET_MICRO_USD`) before any call is admitted.
- New admissions pause with a bounded `budget_exhausted` response (and the
  PSTN leg hung up for retry) before the estimated allowance is exhausted.
- When provider hangup succeeds, the reservation settles to the duration
  observed at the decision to end the Telephone session. A hangup that fails,
  or is still pending after 10 seconds, is the exception: the service spends
  the full outstanding reservation instead of that observed duration, stores
  a `call_end_unconfirmed` pause in the budget ledger, and only then releases
  the slot and the one-caller claim. A later hangup result does not replace
  that spend with observed duration or clear the pause.
- Accounting persists in `<dataDir>/budget-ledger.json` alongside the
  one-caller claim (`active-call.json`); a restart cannot reset spend or
  reservations. A reservation left by a crashed process counts as spent,
  and its stale caller slot is freed, so the service neither admits two
  callers nor stays permanently occupied. A stored `call_end_unconfirmed`
  pause survives restart and keeps Scheduling call admission paused until
  maintenance resume.

### Billing period and reset

The billing period is the UTC calendar month (`YYYY-MM`). Recorded spend
resets on the 1st at 00:00 UTC, and fixed charges re-apply to the new
period. A reservation for a Scheduling call that is still in progress is
not part of that reset: a live ledger operation that opens the new period
carries every other in-flight reservation. Hangup that succeeds across the
boundary settles this call to the observed duration in the new period.
Hangup that fails or is still pending spends this call's full reservation
in the new period and stores `call_end_unconfirmed` there. A restart still
resets the previous period. A reservation left in the current period by a
crashed process counts as spent.

### Duration warning and cutoff

The agent warns briefly about a minute before the limit
(`CALL_DURATION_WARNING_MS`, default 60000). At the cutoff, the Telephone
session sends its final notice and ends the call. When provider hangup
succeeds, Scheduling call evidence records `duration_limit_reached`. When
hangup fails or is still pending after 10 seconds, evidence is status
`failed`, error `call_end_unconfirmed`, and the estimated cost is the spent
reservation rather than the observed duration. The session ignores
subsequent tool deliveries.
An accepted Booking confirmation can still complete its Calendar write
after the session ends. Startup refuses to run when
`CALL_DURATION_WARNING_MS` is not shorter than `MAX_CALL_DURATION_MS`.

### Bounded real telephone check

With public admission still allowlisted, place an authorized call and
verify: a second simultaneous caller hears the unavailable response and
can retry; a long call hears the warning and ends at 10 minutes; `/evidence`
shows structured usage (duration, estimated micro-USD, warning flag) with
no audio, transcripts, or raw caller contact data. `GET /health` also
reports `admissionsPaused` for budget monitoring.

## Privacy and retention

Application storage keeps structured operational records for 30 days: call id, masked caller number, called number, status, duration, verified model/reasoning, tool round-trip count, estimated micro-USD, and bounded error categories. When the provider supplies a model identifier, `modelReported` preserves its spelling up to 64 characters, including on mismatches. The service does not persist live audio, transcripts, recordings, names, or raw caller contact data. Durable booking identities and the usage ledger are kept only while they are needed for unresolved work, upcoming appointments, and accurate limits. Log cleanup never deletes Calendar appointments.

The process does not set `audio.input.transcription.model` on the xAI session, so it does not request live input transcripts. That application setting does not change provider-side retention:

- xAI: realtime audio is session-scoped; account retention settings in the xAI console govern provider logs.
- Telnyx: carrier CDRs are retained for billing. Call recording must stay disabled on the SIP connection and voice profile.

Restart, backup, restore, and cleanup procedures are in [maintenance.md](maintenance.md).

## Commands

```bash
# Isolated host setup (idempotent)
bash ops/setup-scheduling-service.sh

# Build, ship, and restart (also runs automatically on merge into master)
bash ops/deploy-release.sh

# Authorized inbound PSTN smoke call
SCHEDULER_URL=https://scheduler.stephens.page \
EVIDENCE_TOKEN=... \
SMOKE_TIMEOUT_MS=300000 \
npm run smoke:pstn
```

During an availability smoke run, dial the dedicated number from the allowlisted caller, confirm the agent identifies itself as Jacob's scheduling assistant, ask for next Friday availability, hang up, and keep the structured pass/fail output. For a booking smoke run, continue through name, confirmed callback number, readback, and explicit confirmation, then check the test calendar for one matching event.
