# Appointment Scheduling

People call Jacob's scheduling agent to learn when he is available and book an appointment with him.

## Language

**Caller**:
The person speaking with the scheduling agent over the phone.
_Avoid_: Customer, user

**Scheduling agent**:
The voice assistant that helps callers find availability and book appointments with Jacob.
_Avoid_: Server agent, administrative agent

**Scheduling call**:
The inbound phone conversation in which a caller discusses availability and arranges an appointment with the scheduling agent.

**Telephone session**:
The realtime control connection for a Scheduling call. It exchanges provider events and scheduling tool messages, owns the duration warning and cutoff, and produces one terminal outcome. Accepted Appointment booking work can continue after it ends.

**Scheduling call admission**:
The process that validates an incoming Scheduling call delivery, provisionally holds a concurrency slot during readiness, operator pause, and budget checks, and holds that slot for an admitted Scheduling call until provider hangup succeeds, or until a call_end_unconfirmed pause is stored and the slot is released. Scheduling call recovery still releases that slot when the process dies before the pause is stored.

**Scheduling call recovery**:
The process-owned protocol that validates restored scheduling state, preserves usage for interrupted Scheduling calls, and reconciles unresolved Appointment ledger identities before new Scheduling calls proceed. It owns the durable active-call claim that identifies an interrupted Scheduling call and releases its place after a restart.

**Scheduling call evidence**:
The scheduler's bounded operational record of a Scheduling call, containing identifiers, a masked caller number, the called number, outcome, timing, estimated usage and bounded error categories. It includes the model the provider reported and model and reasoning verification when available. It excludes names, raw callback numbers and speech, and is retained for 30 days.

**Appointment**:
A scheduled 30-minute phone conversation that Jacob initiates by calling the other person's callback number.
_Avoid_: Meeting, booking

**Availability**:
Times Jacob permits callers to book and when he has no conflicting commitments.
_Avoid_: Empty calendar time

**Callback number**:
The phone number the caller supplies and confirms for Jacob to call at appointment time.
_Avoid_: Caller ID, verified identity

**Booking window**:
The period during which an appointment may start, bounded by the required advance notice and the maximum time into the future that callers may book.
_Avoid_: Working hours

**Booking confirmation**:
The caller's explicit agreement to the appointment details read back by the scheduling agent, authorizing the appointment to be created.
_Avoid_: Booking success

**Appointment proposal**:
The current Scheduling call's chosen Appointment details awaiting complete Readback and Booking confirmation; a valid replacement receives a new identity and resets Readback completion. Its transient details belong to one Scheduling call and are released when that call ends, after any confirmation requests accepted before the end have settled.

**Readback**:
The scheduling agent's complete spoken repetition of the current Appointment proposal's returned fields, in natural spoken form (for example "Friday, December fourth, two PM to two thirty PM Eastern Time"), before asking for Booking confirmation. Each field counts as read back only when the agent's speech states that field's value; how it is phrased does not matter.

**Appointment ledger**:
The scheduler's durable record of each attempt to create an appointment and its outcome. It holds identities, start time, status and a salted callback-number hash, never caller speech, names or raw numbers.
_Avoid_: Booking store

## Trip line language

The trip line is a separate service in this repository. It does not book Appointments.

**Trip line**:
The separate phone line on which a caller plans a group trip and hears an estimated price during the call.

**Trip planner**:
The private module that supplies every date, place and price the Trip line says. It is not in this repository.
_Avoid_: Pricing engine, quote bot

**Trip record**:
A plan the caller agreed to, or a request for a call back, kept for a person to finish. It holds the caller's name and contact, never speech.
_Avoid_: Booking, lead
