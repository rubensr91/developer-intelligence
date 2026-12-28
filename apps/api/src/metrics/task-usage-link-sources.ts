import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { agentManifestSchema, openAgentRegistryRoot, readAgentRegistryFile } from '../delivery/agent-registry';
import type { ExecutionEventV1 } from '../delivery/execution';
import { PrivateDeliveryStore } from '../delivery/private-store';
import type { VerifiedPlanBundleV1 } from '../delivery/snapshots';
import {
  taskLinkSelectionSchema, type TaskLinkContext, type TaskLinkReason, type TaskLinkSelection,
} from '../delivery/task-usage-link';
import type { MetricsImportV1 } from './contract';
import { opencodeMetricsAdapter } from './opencode';

export interface TaskUsageLinkSourceConfig {
  readonly metricsDir: string | undefined;
  readonly registryDir: string | undefined;
  readonly deliveryDataDir: string | undefined;
  readonly deliveryAuthorityDir: string | undefined;
}
export type TaskUsageLinkContextLoad =
  | { readonly ok: true; readonly context: TaskLinkContext }
  | { readonly ok: false; readonly reason: TaskLinkReason };

const inside = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
};

// Same canonicality/containment policy as task-usage-http checkDirectory:
// absolute, resolve-normalized, realpath-canonical, disjoint from the project
// root. The adapter independently rechecks realpath, ownership and 0700/0600,
// so this early check never widens the accepted directory set.
function metricsDirectory(directory: string, root: string): string {
  const canonicalRoot = realpathSync(root);
  if (!isAbsolute(directory) || resolve(directory) !== directory || realpathSync(directory) !== directory ||
    inside(canonicalRoot, directory) || inside(directory, canonicalRoot)) {
    throw new Error('Invalid local metrics directory');
  }
  return directory;
}

/**
 * Reads the selected protected local sources without trusting caller-supplied
 * snapshots, events or registry dumps. All failures collapse to safe reasons.
 */
export function loadTaskUsageLinkContext(
  selectionInput: unknown, config: TaskUsageLinkSourceConfig, projectRoot: string,
  now: string, sourceReadAt = now,
): TaskUsageLinkContextLoad {
  const parsed = taskLinkSelectionSchema.safeParse(selectionInput);
  if (!parsed.success) return { ok: false, reason: 'selection-invalid' };
  const selection: TaskLinkSelection = parsed.data;
  if (!config.metricsDir || !config.registryDir || !config.deliveryDataDir || !config.deliveryAuthorityDir) {
    return { ok: false, reason: 'source-unavailable' };
  }

  let source: MetricsImportV1;
  try {
    source = opencodeMetricsAdapter.import(metricsDirectory(config.metricsDir, projectRoot));
  } catch { return { ok: false, reason: 'source-unavailable' }; }

  let delivery: { bundle: VerifiedPlanBundleV1; events: ExecutionEventV1[] };
  try {
    const store = new PrivateDeliveryStore({
      dataRoot: config.deliveryDataDir,
      authorityRoot: config.deliveryAuthorityDir,
      projectRoot,
    });
    delivery = store.readTaskUsageExecution(selection.binding.taskId);
  } catch { return { ok: false, reason: 'execution-invalid' }; }

  let registryRegistration: unknown;
  let registrySnapshot: unknown;
  try {
    const registryRoot = openAgentRegistryRoot(config.registryDir);
    const manifest = agentManifestSchema.parse(readAgentRegistryFile(registryRoot, 'registry.json'));
    const registration = manifest.sources.find((item) => item.instanceId === selection.registryInstanceId);
    if (!registration || registration.adapter !== selection.registryAdapter ||
      registration.version !== selection.registryVersion) {
      return { ok: false, reason: 'registry-mismatch' };
    }
    registryRegistration = registration;
    registrySnapshot = readAgentRegistryFile(registryRoot, selection.registryInstanceId + '.json');
  } catch { return { ok: false, reason: 'registry-invalid' }; }

  return {
    ok: true,
    context: {
      source, sourceReadAt, bundle: delivery.bundle, executionEvents: delivery.events,
      registryRegistration, registrySnapshot, now,
    },
  };
}
