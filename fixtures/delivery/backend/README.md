# Synthetic backend contract fixture

The trusted test harness below uses a known, disposable Node HTTP candidate,
not the DI production API. It pins the baseline contract and tests through
real loopback HTTP. It creates 101 ordered fictitious records, one field
that must not be exposed and a simulated storage failure. Candidate only
receives the repository stub in a separate process; the parent oracle
owns the data, observes exact query calls and makes HTTP assertions. No
external service, DB, credentials, real data or model.

**Contract fixed before either candidate**: GET /example/items, default
limit=20, integer 1..100, exact ordered id/label projection; invalid,
duplicate/missing value, malformed or unknown params -> 400 with a minimal
error and no repository call; unsupported method/path -> 405/404; storage
failure -> sanitized 503 and later recovery. Cache-Control: no-store; no
raw data or error marker in body/logs. A single local request must complete
within the synthetic 3-second deadline (not a production SLA/load test).
The defect accepts limit=0, corrected version rejects it. A known negative
case and the repository invariant must fail on the defective candidate and
the entire fixture oracle is repeated on the corrected candidate.

The wrapper is a test-only process using controlled code/inputs, not an
OS sandbox for untrusted agents. It has a clean environment, binds only
to loopback, and is closed/checked by the parent via exact child identity.
The normalized result can satisfy only the gates actually measured;
security and architecture audit still require separate evidence.
