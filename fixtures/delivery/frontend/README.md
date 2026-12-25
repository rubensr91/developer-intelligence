# Synthetic frontend QA fixture (not the product UI)

The trusted reference is a separate, static expected frontend-filter view.
The candidate contains a controlled switch: fixed `retryPreservesFilter = true`;
the deliberately defective disposable commit changes only this literal to
false. Do not copy candidate output into the reference. The test harness owns
the data, assertions, recipe, case inventory and reference outside the
disposable candidate repository. It blocks other network destinations,
captures actual Git manifest and serves only the exact frozen HTML bytes.
The screenshot comparison uses same browser version, viewport, font/CSS,
locale and color scheme, stabilized focus/hover/font readiness and exact decoded pixels (no tolerance/masks); a synthetic local reference approval is constructed
from the independent reference before the candidates run. This demonstrates
the approval mechanism, not a human visual approval. No real data, screenshot
uploads, model calls, shared browser sessions or external URLs.

The synthetic visual contract is version 2 (square, pixel-aligned borders)
because browser compositing of rounded border corners proved nondeterministic
in CI on otherwise equal layouts. Both the independently specified target
design and fixture use square corners; no candidate screenshot replaces the
reference and no pixels are masked or tolerated. The independent static
reference must reproduce itself exactly in two fresh context captures
before testing either candidate. This is only test instrumentation, not
the design system or UX of the actual DI dashboard.
