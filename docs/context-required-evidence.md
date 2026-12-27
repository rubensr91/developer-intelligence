# Required context evidence (#213)

Fewer bytes are not useful if a developer loses a necessary test, contract,
or definition. The existing [offline retrieval](context-retrieval.md),
[pack](context-pack.md) and [compact render](context-render.md) now support
an explicit, optional evidence requirement. Omitting `task.requiredEvidence`
retains the previous lexical retrieval and pack/render behavior.

## Declare and verify before use

In an operator-selected private retrieval request, optionally set
`task.requiredEvidence` to 1–24 declarations of the following form:

```json
{
  "path": "src/example.test.ts",
  "revision": {"algorithm": "sha1", "hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
  "startLine": 2,
  "endLine": 4,
  "contentSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
}
```

The example digests are placeholders, not actual approvals. Replace them
with the exact selected committed revision and SHA-256 of the precise
reviewed UTF-8 bytes for the inclusive line interval, including original
LF/CRLF terminators. Every declaration's revision must match the request's
task revision and exact checkout HEAD. Declare only evidence the programmer
has reviewed and needs; no automatic inference of required files or scope
expansion. A digest certifies byte equality, not semantic trust or authority.
All source remains labelled untrusted, even when required.

Retrieval checks literal allowed prefixes and existing path/text policies,
reads required regular blobs first via the fixed committed-object Git
adapter, validates object identity and each declared interval/digest.
Overlapping declarations on the same path are unioned without repeated
lines; repeated declarations for the same exact range are refused. Disjoint
ranges remain independent. Identical required content at distinct
path/range provenance remains distinct; optional overlapping or duplicate
snippets are omitted rather than displacing or repeating required evidence.
In required paths the retrieval produces only the exact required unions,
not the surrounding optional full-file/window context. Other paths retain
ordinary bounded lexical selection. Required unions must fit the existing
8 KiB snippet limit; file/scan/time limits remain unchanged.

The pack stores the exact declarations and selected unions, prioritizes
required unions before optional candidates and uses the existing complete
JSON byte budget. The pure pack API expects snippets supplied for the exact
normalized unions; it does not fetch or reconstruct absent lines. The
serializer revalidates every required declaration against an exact selected
range and digest, not a caller's count or priority claim.

The compact render retains every required union before optional rows,
with `requiredEvidenceRefs` referring to its existing untrusted-data rows.
Full declarations/digests and ref mapping stay in the local audit sidecar.
Render verification recomputes the original pack and byte-exact artifact.
The source is still untrusted and may contain semantic prompt injection.
No execution, IDE/provider transfer, credentials or automatic model calls
are authorized by declaring or preserving evidence.

## Fail closed

- Invalid/out-of-scope/sensitive paths, missing entries, denied modes,
  stale revision, wrong digest, invalid range, unsafe text, exhausted read
  limits or oversized required blob/span: reject the request; no pack
  content emitted. Retrieval CLI prints only a bounded blocked status.
- If mandatory task facts alone exceed the pack/render budget, return
  `mandatory-over-budget`; if required whole evidence cannot fit, return
  `required-evidence-over-budget`. Neither selects a truncated required
  fragment nor reports success.
- A successful required pack can still have partial ordinary scope coverage
  when optional evidence was omitted. The retrieval report identifies the
  declared and merged required ranges as complete independently of the
  ordinary scan coverage. This is not a claim that the declared ranges
  suffice to solve the task.
- Any future reviewed export must bind the exact original selection and
  verify the required pack/render under its intended budget before releasing
  bytes; a blocked stage has no releasable artifact. No new export service
  or IDE/MCP content grant is introduced here.

## Nine original #211 fixture cases, now with explicit gold declarations

Run the original and extended synthetic benchmark:

```bash
cd apps/api
node --import tsx --test src/delivery-context-render-benchmark.test.ts \
  src/delivery-context-required.test.ts
```

Same original nine tasks, files, labels and budgets (16 KiB pack, 8 KiB
render, except the ninth 720-byte render). The eight admissible cases
receive their existing manually labeled gold paths/ranges as operator
declarations, with SHA-256 of exact fixture lines. This is an **oracle-assisted
opt-in** experiment, not evidence that automatic lexical selection became
more accurate without review. Actual UTF-8 serialized bytes:

| Case | Pack old → required | Pack Δ | Render old → required | Render Δ | Exact gold line recall old → required |
| --- | ---: | ---: | ---: | ---: | --- |
| Frontend small subtotal | 3008 → 3550 | +542 | 1348 → 1247 | −101 | 5/5 → 5/5 |
| Frontend small menu | 2580 → 3179 | +599 | 1200 → 1160 | −40 | 4/4 → 4/4 |
| Backend small quantity | 3023 → 3589 | +566 | 1360 → 1266 | −94 | 6/6 → 6/6 |
| Backend small shipping | 2133 → 2681 | +548 | 986 → 880 | −106 | 6/6 → 6/6 |
| Frontend large subtotal | 16266 → 16377 | +111 | 8142 → 7889 | −253 | 5/5 → 5/5 |
| Frontend large menu | 16220 → 16260 | +40 | 8123 → 7906 | −217 | 3/4 → 4/4 |
| Backend large quantity | 3420 → 3986 | +566 | 1514 → 1420 | −94 | 6/6 → 6/6 |
| Backend large shipping | 2541 → 3089 | +548 | 1131 → 1025 | −106 | 6/6 → 6/6 |
| Backend partial quantity | 3023 → blocked | n/a | 683 → blocked | n/a | 2/7 → unavailable |

The eight successful comparisons preserve all 42 gold lines; the missing
frontend large menu test line is recovered. Pack metadata adds 40–599
bytes in these trials. Compact render bytes fall because only the explicit
required intervals replace full/window snippets at those paths; this can
remove useful surrounding optional context. The ninth remains part of the
benchmark but blocks at retrieval for the oversized gold source, with no
output or invented recall. Independently declaring its six otherwise
available gold lines still blocks a 720-byte render: we do not average that
subset as a ninth success.

Previous raw eligible, naive JSON, and local sidecar costs remain documented
in [#211's full benchmark](context-render-benchmark.md); this extension
reports each case's exact measured pack/render delta and new sidecar bytes.
No real repository, model or provider used. `actualTokenSavings:null`.
The benchmark measures fidelity to declared source lines only, not task
correctness, actual tokens, costs or productivity.
