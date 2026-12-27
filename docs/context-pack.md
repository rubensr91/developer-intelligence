# Context Pack (offline, IDE-agnostic)

Context Pack v1 helps choose a bounded amount of explicitly supplied task context
before a developer sends it to an agent. It has no repository indexing, provider,
IDE connection, embedding model, network, automatic prompt injection or account
access. All requirements are mandatory; code and documents remain **untrusted
data** even when their source metadata is coherent. No output is an authorization
to execute or transmit anything.

The contract accepts a plain JSON data tree of at most 256 KiB (no cycles, shared object aliases or accessors in its direct JavaScript API). It includes a caller
declared task revision (`sha1` or `sha256`), objective, 1–24 requirement IDs and
text, 0–24 exact focus file paths, a hard output budget of 256–65536 bytes, and up
to 64 snippets (each at most 8 KiB UTF-8). Each snippet has a relative literal
file path, revision equal to the task revision, inclusive line range, SHA-256
of its exact content bytes, explicit `high|normal|low` priority and a kind.

The digest and revision are verified for internal consistency, not verified
against Git or evidence of file existence. Source path conflicts or inconsistent
overlapping lines are rejected, even when an optional snippet would not fit.
Known binary suffixes, unsafe locations and common credential indicators are
rejected conservatively; this is **not a secret scanner**, nor does it remove
prompt injection. The caller must select and redact the input with care.
Nothing is read from the paths supplied in the JSON.

## Local CLI

Run from the project root using an installed development checkout:

```bash
cd apps/api
node --import tsx src/context-pack-cli.ts --help
node --import tsx src/context-pack-cli.ts --stdin < private-input.json > private-pack.json
```

Files in this example are supplied by the operator via shell redirection. The
CLI opens only stdin and writes one canonical JSON document plus its trailing
LF to stdout. It accepts no input-file path, command or network argument.
Use restricted local files (e.g. `umask 077`) and do not commit, upload or log
real context packs. Failed validation returns a fixed error code on stderr
without any fragment or path.

Here is an example of a **synthetic** input with one fragment (the digest is
SHA-256 of the UTF-8 string `hello`):

```json
{
  "schemaVersion": 1,
  "maxOutputBytes": 2048,
  "task": {
    "taskId": "TASK-DEMO",
    "revision": {"algorithm": "sha1", "hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
    "objective": "Review the example.",
    "requirements": [{"id": "REQ-LOCAL", "text": "No external calls."}],
    "focusPaths": ["src/example.ts"]
  },
  "fragments": [
    {
      "source": {
        "path": "src/example.ts",
        "revision": {"algorithm": "sha1", "hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
        "startLine": 1,
        "endLine": 1,
        "contentSha256": "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
      },
      "priority": "high",
      "kind": "code",
      "content": "hello"
    }
  ]
}
```

## Selection and measurement

- Always retain task objective, revision, mandatory requirements and focus
  anchors; if that metadata cannot fit the requested budget, fail explicitly.
  Sort requirement IDs and focus paths so input reordering cannot change the
  output.
- Rank optional fragments by exact focus-path match, then caller priority,
  then lexicographic path, line range and content digest. Identical content
  yields one deterministic representative and preserves its full source.
  Duplicated sources are counted rather than expanding metadata with aliases.
  Reject inconsistent source references before omission.
- Greedily include entire fragments that fit, continuing to smaller fragments
  after skipping a large one. `metrics.omitted.duplicate` and
  `metrics.omitted.budget` are aggregate omission reasons. Counts are limited
  to avoid making the omitted-fragment manifest itself consume the budget.
  Selected fragments retain their exact text, one source range, digest and
  `trust: "untrusted-data"`.
- `budget.serializedBytes` is measured on the entire canonical JSON plus LF,
  including metadata, escaping, non-ASCII text and printed metric digits.
  It is never larger than `budget.maxOutputBytes`. Content-byte counts are
  separately reported for supplied and selected snippets.
- `approximateSerializedTextTokens = ceil(serializedBytes / 4)` is **a rough
  estimate only**, not an upper bound, tokenizer count, provider request
  count, real spend or saving. Model, language, tool schemas, system
  instructions and formatting affect the actual count. The byte ceiling is
  enforceable, the token estimate is not. Any future provider tokenizer must
  be explicitly identified and must not silently transmit private context.

This pure package is a foundation for a later opt-in repo map and retrieval
benchmark. Evaluate relevant-context recall against labeled offline fixtures
before claiming quality or cost savings. References: [Aider repository map](https://aider.chat/docs/repomap.html),
[Lost in the Middle](https://arxiv.org/abs/2307.03172),
[RepoBench retrieval and code-completion benchmark](https://arxiv.org/abs/2306.03091),
[OpenAI token-counting guide](https://developers.openai.com/api/docs/guides/token-counting),
and [OWASP prompt injection](https://genai.owasp.org/llm2026/llm012026-prompt-injection/).
