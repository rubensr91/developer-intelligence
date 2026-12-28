import { z } from 'zod';
import { GITHUB_RELAY_MAILBOX_LIMIT, type GitHubRelayWire } from './relay-github';
import { createRelayConversationObserver } from './relay-conversation-history-observer';

const invalid = (): never => {
  throw new Error('Relay destination preflight: unverified private empty destination or response');
};

const resultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal('relay-destination-preflight'),
  state: z.literal('observed'),
  checkedAt: z.string().refine(v => Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v),
  reportedSource: z.enum(['github-provider-observation', 'synthetic-http-fixture']),
  readOnly: z.literal(true),
  executionAuthorized: z.literal(false),
  automaticActivation: z.literal(false),
  writeCapabilityVerified: z.literal(false),
  credentialScope: z.literal('installation-read-only'),
  identity: z.strictObject({
    app: z.literal(true),
    installation: z.literal(true),
    repository: z.literal(true),
    privateRepository: z.literal(true),
    pullRequest: z.literal(true),
    draft: z.literal(true),
    refs: z.literal(true),
  }),
  capacity: z.strictObject({
    limit: z.literal(GITHUB_RELAY_MAILBOX_LIMIT),
    used: z.literal(0),
    remaining: z.literal(GITHUB_RELAY_MAILBOX_LIMIT),
    fullCapacity: z.literal(true),
    completePagination: z.literal(true),
  }),
});
export type RelayDestinationPreflight = z.infer<typeof resultSchema>;

/** Read-only destination preflight through the existing GitHub App observer.
 * The installation credential is restricted to pull_requests:read and the only
 * POST is token authentication. No message is published and this result never
 * proves write permission or activates a mailbox/worker. */
export function createRelayDestinationPreflight(
  input: unknown,
  refsInput: unknown,
  pem: Uint8Array,
  options: { wire?: GitHubRelayWire; clock?: () => Date } = {},
) {
  const observer = createRelayConversationObserver(input, refsInput, pem, options);
  async function run(signal: AbortSignal = new AbortController().signal): Promise<RelayDestinationPreflight> {
    const snapshot = await observer.read(signal);
    if (snapshot.state !== 'observed' || !snapshot.history) return invalid();
    const used = snapshot.history.entries.length + snapshot.history.ignored;
    if (used !== 0) return invalid();
    return resultSchema.parse({
      schemaVersion: 1,
      kind: 'relay-destination-preflight',
      state: 'observed',
      checkedAt: snapshot.checkedAt,
      reportedSource: snapshot.reportedSource,
      readOnly: true,
      executionAuthorized: false,
      automaticActivation: false,
      writeCapabilityVerified: false,
      credentialScope: 'installation-read-only',
      identity: {
        app: true,
        installation: true,
        repository: true,
        privateRepository: true,
        pullRequest: true,
        draft: true,
        refs: true,
      },
      capacity: {
        limit: GITHUB_RELAY_MAILBOX_LIMIT,
        used: 0,
        remaining: GITHUB_RELAY_MAILBOX_LIMIT,
        fullCapacity: true,
        completePagination: true,
      },
    });
  }
  return { run };
}
