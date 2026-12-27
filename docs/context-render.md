# Compact local context rendering (#201 phase A)

The existing [Context Pack v1](context-pack.md) is the authoritative local
input for this pure preview. The full pack intentionally carries detailed
provenance and audit metadata. A compact render reduces repeated metadata
without rewriting source or summarizing mandatory task facts.

`renderContextPack(pack, maxRenderBytes)` in
`apps/api/src/delivery/context-render.ts` returns two distinct values:

- `rendered`: deterministic UTF-8 compact JSON plus LF. The caller-declared
  task ID, objective, every requirement ID/text and all focus paths are
  retained exactly. The task authority is unverified and
  `executionAuthorized` is false. Optional data rows use the documented
  `untrustedDataFormat` tuple order: stable reference, source path, first
  line, last line, exact text. The JSON string escaping is reversible; HTML
  significant characters, Unicode separators and bidi overrides are also
  escaped. This protects the JSON boundary, not the model from semantic prompt
  injection. No fragment carries authority to override requirements.
- `sidecar`: separate local audit mapping for **all** fragments selected in
  the original pack, including omitted render rows. Each stable F01–F64
  reference maps to full source revision, range, digest, kind, priority and
  trust, plus inclusion status. The original task revision, original pack
  metrics, both SHA-256 digests, exact byte metrics, rough estimate, and
  omission counts are retained here, not in the compact render. The sidecar
  is not included in the render or intended for model input.

The original pack must pass its existing strict serializer validation,
including exact provenance, ranking, hash and byte measurements. The render
budget is an integer 1–65536 UTF-8 bytes **including LF and all escaping**.
If mandatory facts and envelope don't fit, fail closed. Otherwise iterate in
original pack rank order, retaining only complete optional rows that fit; a
later shorter row may fit after an earlier omission. References remain
stable even across such gaps. The render shows pack duplicate omissions,
pack budget omissions, and further render-budget omissions separately; it
cannot reconstruct source snippets absent from the original pack.

`verifyContextRender(pack, rendered, sidecar)` recomputes both artifacts
from the original validated pack. Exact render equality and strict canonical
sidecar equality reject missing or extra references, changed source metadata,
hashes, bytes or text. This binding detects changes relative to the supplied
pack; it is not cryptographic authorship, a signature, approval or execution
permission. A caller changing the pack must validate its provenance separately.

No network, repository/FS reads, automatic transfer, model inference, CLI
or IDE integration is introduced by this phase. Keep pack and sidecar local
and private; the operator must separately approve any subsequent release of
rendered source text. Rendering never makes potentially sensitive code safe
to share.

## Synthetic byte comparison

Run:

```bash
cd apps/api
node --import tsx --test src/delivery-context-render.test.ts
```

A fixed synthetic menu fixture contains three relevant snippets and two
unrelated features. The test compares four measures independently:

| Measure | UTF-8 bytes |
| --- | ---: |
| Eligible fixture raw baseline | 275 |
| Selected snippet content | 141 |
| Full serialized JSON pack | 1818 |
| Compact render (all three snippets) | 676 |

The compact render removes about 62.8% of full serialized pack bytes while
retaining all mandatory facts/snippets; it is still larger than the entire
tiny raw fixture (535 bytes of render overhead). The rough output estimate
(169 from UTF-8 bytes divided by four) is not an actual provider token count,
net prompt savings, quality measure, context-window fit or cost. No paid
inference is run. Real-world comparisons need representative fixtures and
provider-observed token telemetry with explicit authorization.
