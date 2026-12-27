import type { TaskCommandResult } from '../domain/commands';
import { taskNodeAtSourcePath, taskNodeRootRef } from '../domain/taskCommandTargets';
import {
  enumerateTaskNodes,
  validDependencyAdditions,
  type DependencyEdge,
  type RelatedEdge,
  type TaskDependencyRelation,
  type TaskNodeSnapshot,
} from '../domain/taskDependencies';
import {
  sameTaskTreeExceptDependencies,
  type RootReconciliationBasis,
} from '../domain/taskReconciliation';
import { taskNodeAddress } from '../domain/timeTracking';
import { sameTaskNodeRef, type TaskNodeRef, type TaskSnapshot } from '../domain/types';
import { invalidTaskTarget } from '../domain/validation';
import type {
  TaskApplicationApi,
  TaskDependencyQueryApi,
  TaskQueryApi,
} from './TaskApplicationApi';
import type { TaskDependencyIdGenerator, TaskDiagnosticSink } from './TaskDependencyService';
import type {
  TaskEditBatchRequest,
  TaskEditRequest,
  TaskRepository,
  TaskRepositoryResult,
} from './TaskRepository';

const undoSource = Symbol('dependency undo');

interface DependencyGuard {
  readonly target: TaskNodeRef;
  readonly blockers: readonly TaskNodeRef[];
  readonly dependents: readonly TaskNodeRef[];
}

export interface TaskDependencyEdit {
  /** A reviewed external batch must still have its original read basis when dequeued. */
  readonly checkBasis?: () => boolean;
  readonly remove: readonly DependencyEdge[];
  readonly add: readonly DependencyEdge[];
  /** Symmetric related links; each pair writes `🧷` on both endpoints. */
  readonly relate?: {
    readonly add: readonly RelatedEdge[];
    readonly remove: readonly RelatedEdge[];
    /** Exact lists put back on the named lines only; never allocates an ID or touches a peer. */
    readonly restore?: readonly RelatedListRestore[];
  };
  /** Complete incident links for nodes whose neighbors determined the proposed change. */
  readonly guard?: readonly DependencyGuard[];
  /** The inverse alone cannot recover ID allocation, declaration order or repeated tokens. */
  readonly [undoSource]?: ReadonlyMap<string, TaskNodeSnapshot['node']>;
}

/** One line's `🧷` list, back from `from` to `to`, when its source still reads `after`. */
export interface RelatedListRestore {
  readonly target: TaskNodeRef;
  readonly from: readonly string[];
  readonly to: readonly string[];
  readonly source: { readonly before: string; readonly after: string };
}

type Rejection = Exclude<TaskCommandResult, { type: 'ok' }>;
export type TaskDependencyEditResult =
  | {
      readonly type: 'ok';
      readonly changed: boolean;
      readonly current: (original: TaskNodeRef) => TaskNodeRef | undefined;
      readonly rebase: (edit: TaskDependencyEdit) => TaskDependencyEdit;
      readonly undo: TaskDependencyEdit;
    }
  | {
      readonly type: 'failed' | 'partial';
      readonly result: Rejection;
      readonly files: readonly string[];
    };

export interface DependencyEditContext {
  readonly queries: TaskQueryApi & TaskDependencyQueryApi;
  readonly repository: TaskRepository;
  readonly generateId: TaskDependencyIdGenerator;
  readonly diagnostics: TaskDiagnosticSink;
}

interface Endpoint {
  readonly before: TaskNodeSnapshot;
  readonly basis: RootReconciliationBasis;
  readonly original: TaskNodeSnapshot['node'] | undefined;
  id: string | undefined;
  ids: string[];
  related: string[];
  restoreSource?: string;
}

interface Plan {
  readonly endpoints: Map<string, Endpoint>;
  readonly edges: readonly DependencyEdge[];
  readonly guard: readonly DependencyGuard[];
  readonly add: DependencyEdge[];
  readonly remove: DependencyEdge[];
  readonly relateAdd: RelatedEdge[];
  readonly relateRemove: RelatedEdge[];
  readonly relateRestore: RelatedListRestore[];
}

function relatedEdges(change: TaskDependencyEdit): readonly RelatedEdge[] {
  return [...(change.relate?.remove ?? []), ...(change.relate?.add ?? [])];
}

function endpointTargets(
  edges: readonly DependencyEdge[],
  related: readonly RelatedEdge[],
  restore: readonly RelatedListRestore[] = [],
): TaskNodeRef[] {
  return [
    ...edges.flatMap(({ blocker, dependent }) => [blocker, dependent]),
    ...related.flatMap(({ a, b }) => [a, b]),
    ...restore.map(({ target }) => target),
  ];
}

function failed(result: Rejection, files: readonly string[] = []): TaskDependencyEditResult {
  const unknown = result.type === 'io-error' && result.contentState === 'unknown';
  return { type: unknown ? 'partial' : 'failed', result, files };
}

export async function editTaskDependencies(
  api: TaskApplicationApi,
  change: TaskDependencyEdit,
): Promise<TaskDependencyEditResult> {
  if (api.editDependencies === undefined) return failed(invalidTaskTarget('dependency-write'));
  return await api.editDependencies(change);
}

export function allocateDependencyId(
  generate: TaskDependencyIdGenerator,
  reserved: ReadonlySet<string>,
): string | undefined {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const id = generate(reserved);
    if (/^[a-z0-9]{8}$/u.test(id) && !reserved.has(id)) return id;
  }
  return undefined;
}

function resolveEndpoints(
  queries: TaskQueryApi,
  indexed: readonly TaskNodeSnapshot[],
  targets: readonly TaskNodeRef[],
  originals: TaskDependencyEdit[typeof undoSource],
): Map<string, Endpoint> | Rejection {
  const available = new Map(indexed.map((node) => [taskNodeAddress(node.target), node]));
  const endpoints = new Map<string, Endpoint>();
  for (const target of targets) {
    const key = taskNodeAddress(target);
    const before = available.get(key);
    if (before === undefined) return { type: 'not-found', target };
    if (!sameTaskNodeRef(before.target, target)) return { type: 'conflict', current: before.root };
    if (endpoints.has(key)) continue;
    const resolution = queries.resolve(before.root.ref);
    if (resolution.type !== 'exact') return { type: 'conflict', current: before.root };
    endpoints.set(key, {
      before,
      original: originals?.get(key),
      basis: resolution.basis,
      id: before.node.dependencyId,
      ids: [...before.node.dependsOn],
      related: [...before.node.relatedTo],
    });
  }
  return endpoints;
}

export function reservedDependencyIds(indexed: readonly TaskNodeSnapshot[]): Set<string> {
  return new Set(
    indexed.flatMap(({ node }) => [
      ...(node.dependencyId === undefined ? [] : [node.dependencyId]),
      ...node.dependsOn,
      ...node.relatedTo,
    ]),
  );
}

function removeEdges(plan: Plan, edges: readonly DependencyEdge[]): Rejection | undefined {
  for (const edge of edges) {
    const id = plan.endpoints.get(taskNodeAddress(edge.blocker))?.id;
    const dependent = plan.endpoints.get(taskNodeAddress(edge.dependent));
    if (id === undefined || dependent?.ids.includes(id) !== true)
      return invalidTaskTarget('dependency');
    dependent.ids = dependent.ids.filter((value) => value !== id);
    plan.remove.push(edge);
  }
  return undefined;
}

/** Give an endpoint its undo-recovered or a freshly generated ID, never one already in use. */
function ensureId(
  endpoint: Endpoint,
  reserved: Set<string>,
  generate: TaskDependencyIdGenerator,
): Rejection | undefined {
  if (endpoint.id !== undefined) return undefined;
  const id = endpoint.original?.dependencyId ?? allocateDependencyId(generate, reserved);
  if (id === undefined || reserved.has(id)) return invalidTaskTarget('dependency-id');
  endpoint.id = id;
  reserved.add(id);
  return undefined;
}

function addEdges(
  plan: Plan,
  edges: readonly DependencyEdge[],
  reserved: Set<string>,
  generate: TaskDependencyIdGenerator,
): Rejection | undefined {
  for (const edge of edges) {
    const blocker = plan.endpoints.get(taskNodeAddress(edge.blocker));
    const dependent = plan.endpoints.get(taskNodeAddress(edge.dependent));
    if (blocker === undefined || dependent === undefined) return invalidTaskTarget('dependency');
    const issue = ensureId(blocker, reserved, generate);
    if (issue !== undefined) return issue;
    const id = blocker.id;
    if (id === undefined || dependent.ids.includes(id)) continue;
    dependent.ids.push(id);
    plan.add.push(edge);
  }
  return undefined;
}

function relatedPair(plan: Plan, edge: RelatedEdge): readonly [Endpoint, Endpoint] | undefined {
  const a = plan.endpoints.get(taskNodeAddress(edge.a));
  const b = plan.endpoints.get(taskNodeAddress(edge.b));
  return a === undefined || b === undefined || a === b ? undefined : [a, b];
}

/** Either side may hold the `🧷` entry: a hand-written link can be one-sided. */
function removeRelated(plan: Plan, edges: readonly RelatedEdge[]): Rejection | undefined {
  for (const edge of edges) {
    const pair = relatedPair(plan, edge);
    if (pair === undefined) return invalidTaskTarget('related');
    const [a, b] = pair;
    const aHas = b.id !== undefined && a.related.includes(b.id);
    const bHas = a.id !== undefined && b.related.includes(a.id);
    if (!aHas && !bHas) return invalidTaskTarget('related');
    a.related = a.related.filter((id) => id !== b.id);
    b.related = b.related.filter((id) => id !== a.id);
    plan.relateRemove.push(edge);
  }
  return undefined;
}

function restoreRelated(
  plan: Plan,
  restores: readonly RelatedListRestore[],
): Rejection | undefined {
  for (const restore of restores) {
    const endpoint = plan.endpoints.get(taskNodeAddress(restore.target));
    if (endpoint === undefined) return invalidTaskTarget('related');
    if (
      !sameDependencyIds(endpoint.related, restore.from) ||
      dependencySourceLine(endpoint.before.node) !== restore.source.after
    )
      return { type: 'conflict', current: endpoint.before.root };
    endpoint.related = [...restore.to];
    endpoint.restoreSource = restore.source.before;
    plan.relateRestore.push(restore);
  }
  return undefined;
}

function addRelated(
  plan: Plan,
  edges: readonly RelatedEdge[],
  reserved: Set<string>,
  generate: TaskDependencyIdGenerator,
): Rejection | undefined {
  for (const edge of edges) {
    const pair = relatedPair(plan, edge);
    if (pair === undefined) return invalidTaskTarget('related');
    const [a, b] = pair;
    const issue = ensureId(a, reserved, generate) ?? ensureId(b, reserved, generate);
    if (issue !== undefined) return issue;
    if (linkRelated(a, b)) plan.relateAdd.push(edge);
  }
  return undefined;
}

/** Write the missing side(s) of a pair whose endpoints both have IDs; false if already linked. */
function linkRelated(a: Endpoint, b: Endpoint): boolean {
  const aId = a.id;
  const bId = b.id;
  if (aId === undefined || bId === undefined) return false;
  const aHas = a.related.includes(bId);
  const bHas = b.related.includes(aId);
  if (!aHas) a.related.push(bId);
  if (!bHas) b.related.push(aId);
  return !aHas || !bHas;
}

export function dependencySourceLine(node: TaskNodeSnapshot['node']): string {
  const source = 'source' in node ? node.source.originalMarkdown : node.ref.originalBlock;
  const end = source.search(/[\r\n]/u);
  return end === -1 ? source : source.slice(0, end);
}

function restoreMetadata(plan: Plan, indexed: readonly TaskNodeSnapshot[]): void {
  const used = new Set(
    indexed.flatMap(({ node, target }) => {
      const edit = plan.endpoints.get(taskNodeAddress(target));
      return edit === undefined
        ? [...node.dependsOn, ...node.relatedTo]
        : [...edit.ids, ...edit.related];
    }),
  );
  for (const edit of plan.endpoints.values()) {
    const previous = edit.original;
    if (previous === undefined) continue;
    if (previous.dependencyId === undefined && edit.id !== undefined && !used.has(edit.id))
      edit.id = undefined;
    if (edit.id === previous.dependencyId) {
      edit.ids = [...previous.dependsOn];
      edit.related = [...previous.relatedTo];
      edit.restoreSource = dependencySourceLine(previous);
    }
  }
}

function projectedNode(plan: Plan, entry: TaskNodeSnapshot): TaskNodeSnapshot {
  const edit = plan.endpoints.get(taskNodeAddress(entry.target));
  if (edit === undefined) return entry;
  const node = { ...entry.node, dependsOn: edit.ids, relatedTo: edit.related };
  if (edit.id === undefined) delete node.dependencyId;
  else node.dependencyId = edit.id;
  return { ...entry, node };
}

function sameBindings(
  expected: readonly TaskNodeRef[],
  actual: readonly TaskDependencyRelation[],
): boolean {
  if (actual.length !== expected.length) return false;
  const refs = new Map(expected.map((ref) => [taskNodeAddress(ref), ref]));
  return actual.every((link) => {
    if (link.type !== 'resolved') return false;
    const ref = refs.get(taskNodeAddress(link.task.target));
    return ref !== undefined && sameTaskNodeRef(ref, link.task.target);
  });
}

function currentBindings(
  queries: DependencyEditContext['queries'],
  owners: ReadonlyMap<string, number>,
  { target, blockers, dependents }: DependencyGuard,
): boolean {
  const root = queries.resolve(taskNodeRootRef(target));
  if (root.type !== 'exact') return false;
  const node = taskNodeAtSourcePath(root.task, target);
  if (
    node === undefined ||
    (node.dependencyId !== undefined && owners.get(node.dependencyId) !== 1)
  )
    return false;
  const links = queries.dependencies(target);
  return sameBindings(blockers, links.blockedBy) && sameBindings(dependents, links.blocks);
}

function uniqueRelatedEndpoints(
  plan: Plan,
  { a, b }: RelatedEdge,
  owners: ReadonlyMap<string, number>,
  declared: ReadonlySet<string>,
): boolean {
  return [a, b].every((ref) => {
    const endpoint = plan.endpoints.get(taskNodeAddress(ref));
    if (endpoint === undefined) return false;
    const id = endpoint.before.node.dependencyId;
    if (id !== undefined) return owners.get(id) === 1;
    return endpoint.id === undefined || (!owners.has(endpoint.id) && !declared.has(endpoint.id));
  });
}

/**
 * Dropping an endpoint's ID from its peer's list also unlinks every other task with that ID, so
 * only an ID the peer actually lists must be unique. A copied line with a duplicate 🆔 can still
 * drop the peer from its own list.
 */
function unlinksOnlyThisPair(
  plan: Plan,
  { a, b }: RelatedEdge,
  owners: ReadonlyMap<string, number>,
): boolean {
  const left = plan.endpoints.get(taskNodeAddress(a));
  const right = plan.endpoints.get(taskNodeAddress(b));
  if (left === undefined || right === undefined) return false;
  const listed = (endpoint: Endpoint, peer: Endpoint): boolean => {
    const id = endpoint.before.node.dependencyId;
    return id === undefined || !peer.before.node.relatedTo.includes(id) || owners.get(id) === 1;
  };
  return listed(left, right) && listed(right, left);
}

/** Recheck ID ownership and incident links at publication. Another note can start
 * waiting on a node while the operation queues or writes, leaving its own ref unchanged. */
function validPlan(
  plan: Plan,
  indexed: readonly TaskNodeSnapshot[],
  queries: DependencyEditContext['queries'],
): boolean {
  const owners = new Map<string, number>();
  const declared = new Set<string>();
  const retained = new Set<string>();
  const projected = indexed.map((entry) => {
    const id = entry.node.dependencyId;
    if (id !== undefined) owners.set(id, (owners.get(id) ?? 0) + 1);
    for (const reference of [...entry.node.dependsOn, ...entry.node.relatedTo])
      declared.add(reference);
    const after = projectedNode(plan, entry);
    for (const reference of after.node.dependsOn) retained.add(reference);
    return after;
  });
  const uniqueRelatedIds =
    plan.relateAdd.every((edge) => uniqueRelatedEndpoints(plan, edge, owners, declared)) &&
    plan.relateRemove.every((edge) => unlinksOnlyThisPair(plan, edge, owners));
  const valid =
    uniqueRelatedIds &&
    plan.edges.every(({ blocker }) => {
      const endpoint = plan.endpoints.get(taskNodeAddress(blocker));
      if (endpoint === undefined) return false;
      const id = endpoint.before.node.dependencyId;
      if (id === undefined)
        return endpoint.id !== undefined && !owners.has(endpoint.id) && !declared.has(endpoint.id);
      return owners.get(id) === 1 && (endpoint.id !== undefined || !retained.has(id));
    });
  return (
    valid &&
    plan.guard.every((guard) => currentBindings(queries, owners, guard)) &&
    (plan.add.length === 0 || validDependencyAdditions(projected, plan.add))
  );
}

export function sameDependencyIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, i) => right[i] === id);
}

function editsFor(edit: Endpoint): TaskEditRequest[] {
  const { root, target, node } = edit.before;
  const request = { baseRoot: root, baseTarget: target, reconciliation: edit.basis };
  const edits: TaskEditRequest[] = [];
  const changed = !sameDependencyIds(node.dependsOn, edit.ids);
  const relatedChanged = !sameDependencyIds(node.relatedTo, edit.related);
  const restore = edit.restoreSource === undefined ? {} : { restoreSource: edit.restoreSource };
  // Even an existing blocker ID must be confirmed against the live source inside the transaction.
  if (!(changed || relatedChanged) || edit.id !== node.dependencyId)
    edits.push({ ...request, command: { type: 'set-dependency-id', target, id: edit.id ?? '' } });
  if (changed)
    edits.push({
      ...request,
      command: { type: 'set-depends-on', target, ids: edit.ids, ...restore },
    });
  if (relatedChanged)
    edits.push({
      ...request,
      command: { type: 'set-related-to', target, ids: edit.related, ...restore },
    });
  return edits;
}

function groupEdits(plan: Plan): TaskEditBatchRequest[] {
  const batches = new Map<string, TaskEditBatchRequest & { edits: TaskEditRequest[] }>();
  for (const endpoint of plan.endpoints.values()) {
    const filePath = endpoint.before.root.ref.filePath;
    const batch = batches.get(filePath) ?? {
      filePath,
      edits: [],
      outcomeTarget: endpoint.before.target,
    };
    batch.edits.push(...editsFor(endpoint));
    batches.set(filePath, batch);
  }
  // Insert the new links before replacing old ones, with a single write inside each note.
  const replacing = new Set(
    plan.remove.map(({ dependent }) => taskNodeRootRef(dependent).filePath),
  );
  return [...batches.values()].sort((a, b) => {
    const order = Number(replacing.has(a.filePath)) - Number(replacing.has(b.filePath));
    return order === 0 ? a.filePath.localeCompare(b.filePath) : order;
  });
}

type Continuations = Map<string, { before: TaskNodeRef; after: TaskNodeRef }>;

function matchesEndpoint(entry: TaskNodeSnapshot, { id, ids, related }: Endpoint): boolean {
  return (
    entry.node.dependencyId === id &&
    sameDependencyIds(entry.node.dependsOn, ids) &&
    sameDependencyIds(entry.node.relatedTo, related)
  );
}
function prove(
  plan: Plan,
  roots: readonly TaskSnapshot[],
  queries: DependencyEditContext['queries'],
): Continuations | undefined {
  const fresh = new Map(
    enumerateTaskNodes(roots).map((node) => [taskNodeAddress(node.target), node]),
  );
  const checked = new Set<TaskSnapshot>();
  for (const [key, endpoint] of plan.endpoints) {
    const entry = fresh.get(key);
    if (entry === undefined || !matchesEndpoint(entry, endpoint)) return;
    const { before } = endpoint;
    if (!checked.has(before.root) && !sameTaskTreeExceptDependencies(before.root, entry.root))
      return;
    checked.add(before.root);
  }
  if (!validPlan(plan, queries.listNodes(), queries)) return;
  const refs: Continuations = new Map();
  for (const node of enumerateTaskNodes([...checked])) {
    const key = taskNodeAddress(node.target);
    const entry = fresh.get(key);
    if (entry === undefined) return;
    refs.set(key, { before: node.target, after: entry.target });
  }
  return refs;
}

function success(plan: Plan, refs: Continuations, queries: TaskQueryApi): TaskDependencyEditResult {
  const successor = (original: TaskNodeRef): TaskNodeRef | undefined => {
    const pair = refs.get(taskNodeAddress(original));
    return pair !== undefined && sameTaskNodeRef(pair.before, original) ? pair.after : undefined;
  };
  const current = (original: TaskNodeRef): TaskNodeRef | undefined => {
    if (refs.has(taskNodeAddress(original))) return successor(original);
    const root = queries.resolve(taskNodeRootRef(original));
    return root.type === 'exact' && taskNodeAtSourcePath(root.task, original) !== undefined
      ? original
      : undefined;
  };
  const updated = (edge: DependencyEdge): DependencyEdge => ({
    blocker: successor(edge.blocker) ?? edge.blocker,
    dependent: successor(edge.dependent) ?? edge.dependent,
  });
  const updatedPair = (edge: RelatedEdge): RelatedEdge => ({
    a: successor(edge.a) ?? edge.a,
    b: successor(edge.b) ?? edge.b,
  });
  // Only this write's proven transitions can advance history. Leave stale refs intact
  // so undo still rejects a manual change, even if a later edit touched the same line.
  const rebase = (edit: TaskDependencyEdit): TaskDependencyEdit => ({
    ...edit,
    remove: edit.remove.map(updated),
    add: edit.add.map(updated),
    ...(edit.relate === undefined
      ? {}
      : {
          relate: {
            add: edit.relate.add.map(updatedPair),
            remove: edit.relate.remove.map(updatedPair),
          },
        }),
  });
  return {
    type: 'ok',
    changed: refs.size > 0,
    current,
    rebase,
    undo: rebase({
      remove: plan.add,
      add: plan.remove,
      ...(plan.relateAdd.length === 0 && plan.relateRemove.length === 0
        ? {}
        : { relate: { add: plan.relateRemove, remove: plan.relateAdd } }),
      [undoSource]: new Map([...plan.endpoints].map(([key, { before }]) => [key, before.node])),
    }),
  };
}

export function dependencyFailure(result: TaskRepositoryResult): Rejection {
  if (result.type === 'rebased') return { type: 'conflict', current: result.current };
  if (result.type === 'uncertain') return { type: 'not-found', target: result.target };
  if (result.type === 'strict-rejected') return invalidTaskTarget('target');
  if (result.type === 'committed')
    return { type: 'io-error', cause: 'repository-error', contentState: 'unknown' };
  return result;
}

async function commit(
  context: DependencyEditContext,
  plan: Plan,
  checkBasis: TaskDependencyEdit['checkBasis'],
): Promise<TaskDependencyEditResult> {
  const { repository, queries, diagnostics } = context;
  if (repository.editDependencies === undefined)
    return failed(invalidTaskTarget('dependency-write'));
  const batches = groupEdits(plan);
  let refs: Continuations | undefined;
  const result = await repository.editDependencies({
    ...(checkBasis === undefined ? {} : { checkBasis }),
    batches,
    prove: (roots) => {
      refs = prove(plan, roots, queries);
      const task = roots[0];
      return refs !== undefined && task !== undefined ? { type: 'task', task } : undefined;
    },
    diagnostic: (phase, cause) => {
      diagnostics({ operation: 'edit-dependencies', phase: `dependency-${phase}`, cause });
    },
  });
  if (result.type === 'committed' && refs !== undefined) return success(plan, refs, queries);
  return failed(
    dependencyFailure(result),
    batches.map(({ filePath }) => filePath),
  );
}

function planChanges(
  plan: Plan,
  change: TaskDependencyEdit,
  reserved: Set<string>,
  generate: TaskDependencyIdGenerator,
): Rejection | undefined {
  const relate = change.relate ?? { add: [], remove: [] };
  return (
    removeEdges(plan, change.remove) ??
    addEdges(plan, change.add, reserved, generate) ??
    removeRelated(plan, relate.remove) ??
    addRelated(plan, relate.add, reserved, generate) ??
    restoreRelated(plan, relate.restore ?? [])
  );
}

function prepareDependencyEdit(
  context: DependencyEditContext,
  change: TaskDependencyEdit,
): Plan | Rejection {
  const edges = [...change.remove, ...change.add];
  const indexed = context.queries.listNodes();
  const targets = endpointTargets(edges, relatedEdges(change), change.relate?.restore);
  const endpoints = resolveEndpoints(context.queries, indexed, targets, change[undoSource]);
  if ('type' in endpoints) return endpoints;
  const plan: Plan = {
    endpoints,
    edges,
    guard: change.guard ?? [],
    add: [],
    remove: [],
    relateAdd: [],
    relateRemove: [],
    relateRestore: [],
  };
  const issue = planChanges(plan, change, reservedDependencyIds(indexed), context.generateId);
  if (issue !== undefined) return issue;
  if (change[undoSource] !== undefined) restoreMetadata(plan, indexed);
  if (!validPlan(plan, indexed, context.queries)) return invalidTaskTarget('dependency');
  return plan;
}

/** Validate the final projected graph without writing or reserving generated IDs. */
export function canEditDependencies(
  context: DependencyEditContext,
  change: TaskDependencyEdit,
): boolean {
  const plan = prepareDependencyEdit(context, change);
  if (
    'type' in plan ||
    plan.add.length !== change.add.length ||
    plan.relateAdd.length !== (change.relate?.add.length ?? 0)
  )
    return false;
  for (const endpoint of plan.endpoints.values()) {
    const source = dependencySourceLine(endpoint.before.node);
    if (context.repository.canEditDependencyLine?.(source, editsFor(endpoint)) !== true)
      return false;
  }
  return true;
}

function plansWrite(plan: Plan): boolean {
  return [plan.add, plan.remove, plan.relateAdd, plan.relateRemove, plan.relateRestore].some(
    (changes) => changes.length > 0,
  );
}

export async function applyDependencyEdit(
  context: DependencyEditContext,
  change: TaskDependencyEdit,
): Promise<TaskDependencyEditResult> {
  const edges = [...change.remove, ...change.add];
  try {
    if (change.checkBasis?.() === false) return failed(invalidTaskTarget('dependency-basis'));
    const plan = prepareDependencyEdit(context, change);
    if ('type' in plan) return failed(plan);
    if (!plansWrite(plan)) return success(plan, new Map(), context.queries);
    return await commit(context, plan, change.checkBasis);
  } catch (error) {
    context.diagnostics(
      { operation: 'edit-dependencies', phase: 'unexpected', cause: 'repository-error' },
      error,
    );
    const files = endpointTargets(edges, relatedEdges(change), change.relate?.restore).map(
      (target) => taskNodeRootRef(target).filePath,
    );
    return failed({ type: 'io-error', cause: 'repository-error', contentState: 'unknown' }, [
      ...new Set(files),
    ]);
  }
}
