# Committed context retrieval (offline, #173)

Use local, explicitly authorized repository context to suggest a compact pack
for an AI coding task. This delivery does not connect to a model or IDE, does
not send or persist anything, and does not authorize actions. It uses
[Context Pack v1](context-pack.md) to keep requirements and bound the output.

## Local usage

From the repository containing Developer Intelligence:

```bash
cd apps/api
node --import tsx src/context-retrieval-cli.ts --help
node --import tsx src/context-retrieval-cli.ts --stdin < private-request.json > private-pack.json
node --import tsx src/context-retrieval-cli.ts --stdin --summary < private-request.json
```

The operator chooses the checkout **and individual literal file/directory
prefixes** before running the command. No implicit whole-repository or global
scan. Set restricted permissions (for example `umask 077`) on the request
and pack; never commit them. The operator must explicitly review and approve
any later transfer to a model. The default CLI emits only the byte-budgeted
pack (including LF); summary mode instead emits aggregate counts, revision
and limits, with no source paths, checkout or snippet text.

Sample synthetic input (substitute a deliberately selected fixture checkout
and its exact HEAD SHA before using it):

```json
{
  "schemaVersion": 1,
  "checkout": "/absolute/selected/fixture",
  "allowedPrefixes": ["src", "tests"],
  "maxOutputBytes": 4096,
  "task": {
    "taskId": "TASK-DEMO",
    "revision": {"algorithm": "sha1", "hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
    "objective": "Review validateOrder and its callers",
    "requirements": [
      {"id": "REQ-LOCAL", "text": "No external calls"}
    ],
    "focusPaths": ["src/validator.ts"]
  }
}
```

## Boundary and provenance

- Accept a canonical operator-owned standalone Git checkout, Linux/POSIX,
  with normal local metadata and no concurrent Git/object-store writers.
  Linked worktrees, symlink/hardlink metadata, external object stores,
  promisor/partial clones, replace refs, config includes/filters/helpers and
  unusual configuration are deliberately refused. Repository selection cannot
  be the home directory, its ancestor or a sensitive global/system location.
  Checkout metadata admission is conservative and bounded (20,000
  entries), so unsupported/very large stores fail closed rather than widening
  access.
- The task revision must equal the checkout's HEAD at both entry and exit.
  A historic revision can be selected in a distinct standalone detached
  checkout. Context is from the **committed** revision even if the working
  directory has uncommitted changes. No working tree/index source bytes are
  read, no checkout/update/indexing is performed and no untracked source file
  appears in the pack. Do not confuse this view with unsaved edits.
- Invoke only the fixed local Git executable with a minimal environment,
  no shell, global configuration, lazy fetch, replacement objects, hooks,
  filters, text conversion or remote operations. Read commit/tree/blob
  objects by validated hash with fixed arguments and verify Git object
  identities over their type, size and original bytes. Recheck checkout/
  metadata directory identities and configuration digest before every Git call.
  Traverse only tree
  objects related to allowed prefixes (segment boundary, no glob expansion).
  Only regular blob modes are eligible; tracked symlinks and gitlinks
  (submodules) are never dereferenced.
- Apply the same sensitive/generated path and text admission policy as the
  pack builder before offering candidates. Denied paths are never read;
  known binary paths, invalid UTF-8/control characters and common credential
  markers are refused. This is not a comprehensive secret scanner; a user
  must select and redact safe data, and malicious instructions inside code or
  documents remain untrusted. Source metadata certifies the exact revision,
  line range and content digest, not permission to execute commands. No
  sandbox guarantees are made against a concurrent hostile process with
  the operator's own filesystem permissions.

## Bounds and ranking

The scan guard allows 5,000 visited tree entries, 1 MiB of tree objects,
bounded tree depth, 128 blob read attempts, 32 KiB maximum per blob,
512 KiB cumulative blob bytes and 20 seconds of wall time, all fixed in the
adapter. Each Git call also has a bounded timeout. A large/partial/unsafe
tree or time exhaustion blocks; oversized blobs or exhausted file/byte
capacity omit candidates and visibly mark bounded-partial coverage.

Rank by exact focus path, then lexical path/symbol matches, then stable
lexicographic path. Query words come from the task, requirements and focus
basename, with bounded Unicode normalization, camel-case splitting,
case-folding and a small stopword list. Read only eligible candidates within
the fixed limits; score whole admitted text by term occurrence and relevance
to source names and import/call lines (lexical only, no AST/dependency claim).
For small relevant files retain exact bytes; for larger ones select at most
two disjoint, bounded line windows around strongest matches. Preserve LF or
CRLF and exact bytes when calculating provenance. Zero-relevance candidates
are omitted. Stable score/path/range order determines the 64 bounded
candidate fragments; the existing pack builder applies focus/priority,
deduplication and exact output-byte budgeting.

Summary counts unsafe paths/subtrees, non-regular entries, read/byte limits,
oversized and invalid text, irrelevant files and candidate omissions.
`consideredTextBytes` is the raw admitted committed text actually read and
considered, including irrelevant text. `selectedContentBytes` is raw text
selected by the pack; the difference is a **local byte comparison** for this
scan, not a whole-repository baseline, token spend or quality claim. Pack
serialization bytes are measured including all metadata and LF. The token
estimate remains explicitly rough, not an actual provider measurement.

This slice has deterministic synthetic Git regressions for focus/path/content
ranking, exact committed provenance, byte ceilings, untracked and dirty
worktree exclusion, forbidden path and symlink/gitlink handling, config
hazards, stale revision, corrupted object identity and inert malicious input.
## Reproducible gold benchmark (slice B)

Run the synthetic-only fixture benchmark from this checkout:

```bash
cd apps/api
node --import tsx --test src/delivery-context-benchmark.test.ts
```

It creates and removes two small standalone Git repositories with a fixed
commit date, plus a bounded-partial window fixture. Four tasks cover frontend
currency formatting/catalog filtering and backend quantity validation/shipping;
cross-file code and tests have manually labeled relevant paths and inclusive
line ranges. Two requests intentionally have no focus path. Distractor files
include shared names and unrelated features. A fifth case checks distant
windows and deliberately unavailable gold evidence.

Each result is rerun and compared byte-for-byte; the test independently
counts baseline raw bytes from the known eligible in-scope fixture files,
verifies exact spans against original fixture bytes and reports:

- path and line recall = distinct gold paths or gold lines covered divided by
  gold paths or lines, respectively;
- raw-byte reduction = 1 − selected raw content bytes / admitted tracked raw
  bytes (null for zero baseline);
- actual serialized pack bytes including metadata and rough output token
  estimate separately. Actual provider token savings remain null.

The acceptance gates are at least 90% macro path recall, 90% macro line
recall and 50% macro raw-byte reduction, across the four complete-coverage
tasks only. Current fixture observations:

| Synthetic task | Gold paths | Gold lines | Selected / eligible raw bytes | Raw reduction |
| --- | ---: | ---: | ---: | ---: |
| Frontend currency | 3/3 | 5/5 | 505 / 1468 | 65.6% |
| Frontend catalog | 3/3 | 6/6 | 663 / 1468 | 54.8% |
| Backend quantity | 3/3 | 6/6 | 706 / 1469 | 51.9% |
| Backend shipping | 3/3 | 6/6 | 416 / 1469 | 71.7% |
| Macro | 100% | 100% | — | 61.0% |

The partial case reports only 1/2 gold paths, 2/3 gold lines; its baseline
excludes the oversized unread blob and does not enter the macro results.
For these tiny complete cases, serialized pack bytes (2134–3055) actually
exceed the admitted raw-byte baseline; metadata has a meaningful cost.
A reduction in raw content is **not** evidence of net prompt-token savings,
model reasoning quality, latency, or billing savings. This deliberately
small fixture is a regression target, not a representative benchmark of real
repositories, and uses no model or external service. No real-code transfer
is needed.

Background: [Aider repository maps](https://aider.chat/docs/repomap.html),
[RepoCoder](https://arxiv.org/abs/2303.12570),
[RepoBench](https://arxiv.org/abs/2306.03091),
[Git cat-file](https://git-scm.com/docs/git-cat-file),
[Git object format](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects).
