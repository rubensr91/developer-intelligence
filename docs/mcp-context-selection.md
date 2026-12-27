# Optional context selection metadata and reviewed local compact export (#197)

The existing local [MCP server](mcp.md) can optionally expose **one
historical context selection summary** to any stdio MCP client, including
OpenCode. It is not a repository browser. The client cannot request a
checkout, set a path/prefix, task, query, revision, budget, source file,
refresh, run or export. No automatic context injection, prompt transfer,
model calls or execution are enabled.

## Operator-only preparation, review and export

Prepare a private request using the strict
[committed context retrieval](context-retrieval.md) schema. Explicitly choose
the standalone local checkout, literal permitted prefixes, exact HEAD
revision, task objective/requirements/focus and byte budget. No defaults or
whole repository scan. Then run the following outside the IDE's agent tools
in a local operator terminal, from Developer Intelligence's `apps/api`:

```bash
umask 077
mkdir -p -m 700 ~/.local/state/di-context-share
D="$(realpath ~/.local/state/di-context-share)"
node --import tsx src/context-retrieval-cli.ts --stdin \
  < private-request.json > private-preview.json
node --import tsx src/mcp-cli.ts --prepare-context-selection \
  < private-request.json > "$D/context-selection.json"
```

The request and preview must be owner-only local files, never committed,
shared, included in diagnostic logs or placed in an IDE working context.
The directory itself must be canonical, owned by the operator and have no
group/other permission bits. Its fixed file must be regular, owner-only,
single-link, and not a symlink.

Inspect the full preview and summary locally; involve the operator to decide
whether these exact bytes may be shared. Verify the preview digest against
`packSha256`, then pin the reviewed **summary's** exact SHA-256:

```bash
sha256sum private-preview.json
cat "$D/context-selection.json"
PIN="$(sha256sum "$D/context-selection.json" | awk '{print $1}')"
```

The pin binds the summary's exact UTF-8 bytes including LF, which in turn
contains a hash of the canonical full request (including checkout, scope,
revision and task) and hash of the exact selected pack. Neither the request
itself nor snippets are in the summary. If you choose to export the approved
pack locally, repeat exactly the selected request with the approved pin:

```bash
node --import tsx src/mcp-cli.ts --export-reviewed-context "$PIN" \
  < private-request.json > private-export.json
```

This rechecks the exact HEAD and selection, regenerates the same summary and
compares its hash before returning any pack bytes. Changed task, scope,
revision, budget or selected contents fail closed. Export remains private
local output, not a transfer and not automatic approval to send to a model.
A hash demonstrates integrity/binding relative to a local selection; it
does not authenticate a user or make code safe to disclose.

## Enable metadata-only MCP

After review, use an explicit local MCP stdio launch configuration:

```bash
DI_MCP_ENABLED=true DI_MCP_CONTEXT_DIR="$D" DI_MCP_CONTEXT_SHA256="$PIN" \
  node --import tsx src/mcp-cli.ts --serve
```

Configure any IDE to launch that command from Developer Intelligence's
`apps/api` (use an explicit working directory or absolute paths in your
client configuration). Pass only the metadata directory and reviewed pin in
the context-specific environment; never pass the raw request, pack, or
checkout path. Existing radar and learning tools remain independently
opt-in via their original configuration. Do not expose this service over
HTTP or allow untrusted users to manage the process.

The server refuses startup on an invalid/missing pin or summary. The
`context_selection` tool accepts **zero arguments** and only reads the same
fixed name `context-selection.json` in the operator-configured directory.
It verifies the exact reviewed hash, canonical strict metadata schema and
private file conditions on every call; deletion, replacement, permission
changes or tampering make calls fail. The fixed metadata file is at most
2048 UTF-8 bytes and the server permits at most 32 valid context tool calls
per process (responses include both structured content and text; no
unbounded query loop or content expansion). Stop the MCP server to revoke its
session. Reconfiguration and a new process with a new approved pin are
needed to share a new summary. A server may still have the user's process
permissions; this adapter is not a sandbox for hostile same-user programs.

Only aggregate selection/omission counts, covered raw/serialized bytes,
rough byte-based token estimate, historical coverage and exact commit and
selection/pack hashes are returned. No source path, task ID, requirement
text, snippet, full request, raw artifact or checkout root is exposed.
Commit/digest metadata itself may identify a project or task and is
therefore explicitly pinned and shared by the operator, not anonymous.
The result is a historical snapshot, not evidence that HEAD is still
current. It cannot prove actual token savings, model quality or spend.
The MCP host might forward metadata to its model provider; review before
enabling. Compact render/checkpoint content remains local-only, as described below.

## Phase B: explicit compact mode and optional checkpoint

The original raw-pack mode above remains unchanged. For a smaller local
payload, create a **different** private input document:

```json
{
  "schemaVersion": 1,
  "selection": { "schemaVersion": 1, "...": "the complete private retrieval request" },
  "maxExportBytes": 8192
}
```

The example is illustrative, not directly runnable. Supply a complete valid
retrieval request under `selection` (including private checkout, allowed
prefixes, exact task and revision, pack budget), and optionally add
`checkpoint` as a complete already-built
[checkpoint v1](context-checkpoint.md) document. To omit it, leave the
field absent. The checkpoint must pass its existing digest, reference and
byte validation; its task ID, exact revision, objective and all requirement
IDs/text must match the selection (requirement order may differ). No raw
session conversation/history is accepted.

If the task declares [required evidence](context-required-evidence.md),
the committed reader and pack validate each reviewed path, range, revision
and digest and prioritize evidence before optional content. The compact
renderer must preserve whole required ranges or refuse the export; no
partial required evidence can be approved. The checkpoint's reviewed notes
(restrictions, decisions, failures, open questions, next step and evidence
IDs/kinds) are retained as complete caller-declared unverified data, with
no authority to execute or override the task. The original verified
checkpoint, opaque evidence references/revisions/digests and full source
provenance stay in a private audit artifact, not the compact payload.

Use private operator-only files with restrictive permissions:

```bash
umask 077
node --import tsx src/mcp-cli.ts --preview-compact-context \
  < private-compact-request.json > private-compact-preview.json
node --import tsx src/mcp-cli.ts --preview-compact-context-audit \
  < private-compact-request.json > private-compact-audit.json
node --import tsx src/mcp-cli.ts --prepare-compact-context \
  < private-compact-request.json > "$D/context-selection.json"
```

Review all three artifacts locally. The summary contains only the original
pack/selection metadata, required-evidence counts/status if declared, and
compact export digest, bytes, ceiling, omission counts, checkpoint presence
flag and rough byte-based estimate. Compare the preview SHA-256 with the
summary's `compactExport.outputSha256`. Compare the audit SHA bindings with
the summary and preview before deciding whether to release the selected
payload. Once the operator explicitly approves those exact bytes:

```bash
PIN="$(sha256sum "$D/context-selection.json" | awk '{print $1}')"
node --import tsx src/mcp-cli.ts --export-reviewed-compact-context "$PIN" \
  < private-compact-request.json > private-compact-export.json
```

The output is made available only as a **private local file**. Recompute the
original committed selection, checkpoint validation, rendered evidence and
summary; changed mode, selection, budget, checkpoint, HEAD or digest blocks.
Raw pack and compact pins cannot be interchanged. The preview and summary
alone do not establish human approval; pin the summary only after explicit
operator review. The pin is a local integrity binding, not authentication.

The compact ceiling (1–65536 UTF-8 bytes) is the combined serialized
envelope, all checkpoint notes, nested compact render, extra escaping and
final LF. Reserve envelope/checkpoint bytes before calling the renderer,
not afterwards. Mandatory notes, objective, requirements and required
source are not truncated. If they cannot fit, refuse the output; otherwise
only optional source rows may be omitted. Prepare and reviewed export
produce no stdout on blocked requests, and emit a small closed error code
without task/source text. The summary states actual serialized sizes and
rough byte/4 estimates; no actual token count or savings.

The existing MCP tool may opt into this **summary** using the same fixed
filename and new exact reviewed pin; it never exposes the compact payload,
checkpoint content, source, full audit or refresh/export actions. Its
schema version and optional `compactExport` capability distinguish the
two summary modes. Missing grant means the tool is not configured;
invalid configured grant blocks. The actual OpenCode installation pilot
or any provider transfer needs independent explicit local activation.

Synthetic tests use only temporary local Git fixtures and real MCP stdio
handshake; no real user repository, external model or provider requests.
