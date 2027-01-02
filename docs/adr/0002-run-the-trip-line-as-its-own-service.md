# Run the trip line as its own service

The trip line plans and prices a group trip while the caller is on the phone. It shares this repository's telephone session, admission, budget and evidence code, and runs as a separate process with its own number, credentials, caller allowlist, spending limit and data directory. It is off unless `TRIP_LINE_ENABLED=true`, and a merge to master does not install or start it. This follows [ADR 0001](0001-isolate-the-scheduling-service.md): a different purpose and different callers get a different service.

The planner, with its prices, costs and trip plans, is loaded from a private file named by `TRIP_PLANNER_MODULE`, because this repository is public.

The line asks the provider for the text of the caller's speech, which the scheduling line does not. Code can then check the caller's own yes instead of trusting the voice model's report of it. The text stays in memory for that call and is never written down.
