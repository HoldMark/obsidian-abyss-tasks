import { setIcon } from 'obsidian';
import type { AppState, TaskNodeDragPayload } from '../../app/AppState';
import { uiText } from '../../languages/messages';
import type { StatusRegistry } from '../../status/StatusRegistry';
import {
  sameTaskNodeRef,
  type DependencyDirection,
  type TaskCommand,
  type TaskDependencyProjection,
  type TaskDependencyQueryApi,
  type TaskDependencyRelation,
  type TaskNodeRef,
  type TaskRelatedProjection,
  type TaskRelatedRelation,
  type TaskSearchApi,
} from '../../tasks';
import {
  focusWithoutScroll,
  mountDependencySearch,
  type DependencyPickerCommitResult,
  type DependencySearchHandle,
  type DependencySearchKind,
} from '../../ui/dependencySearch';
import type { InlineUndoPosition } from '../../ui/inlineTaskUndo';
import { inspectorDependencyRow, inspectorDependencyTitle } from '../../ui/inspectorTaskElements';
import type { InteractionOwnershipPort } from '../../ui/interactionOwnership';
import type { LocalSearchScopeHost } from '../../ui/localSearchKeys';
import { runAsyncAction } from '../../ui/runAsyncAction';
import { renderStatusMarker } from '../../ui/StatusMarker';
import {
  dependencyDirectionLabel,
  dependencyRelationPresentation,
  relatedRelationPresentation,
} from '../../ui/taskDependencyPresentation';
import type { TaskDependencySearchProvider } from '../../ui/TaskDependencySearchProvider';
import { startTaskNodeDrag } from '../../ui/taskNodeDrag';
import { taskNodeRef } from '../../ui/taskSelection';
import type { InspectorPlanningSurfaces } from './InspectorPlanningSurfaces';
import { renderRowRemove } from './inspectorRowRemove';
import type { TaskLike } from './inspectorTypes';

interface InspectorDependenciesOptions {
  readonly localSearchScope?: LocalSearchScopeHost | undefined;
  readonly state: AppState;
  readonly queries: TaskDependencyQueryApi | undefined;
  readonly search: TaskSearchApi | undefined;
  readonly provider: TaskDependencySearchProvider | undefined;
  readonly statusRegistry: StatusRegistry;
  readonly interactionOwnership: InteractionOwnershipPort;
  readonly surfaces: Pick<
    InspectorPlanningSurfaces,
    | 'clearPopovers'
    | 'positionAnchoredSurface'
    | 'releasePlacement'
    | 'openDependencyStatusMenu'
    | 'refreshStatusMarkers'
    | 'closeDependencyStatusMenu'
  >;
  readonly host: {
    readonly root: () => HTMLElement;
    readonly mounted: () => boolean;
    readonly dependencyTask: (stack?: readonly TaskLike[]) => TaskLike | undefined;
    readonly preview: () => { task: TaskLike; dependencies: TaskDependencyProjection } | undefined;
    readonly isBlocked: (task: TaskLike) => boolean;
    readonly detachUndo: () => void;
    readonly renderUndo: () => void;
    readonly refreshTimeBadge: () => void;
    readonly finishTaskDrag: () => void;
    readonly setTaskDragCleanup: (cleanup: () => void) => void;
  };
  readonly commands: {
    readonly executeDependencyCommand: (
      command: InspectorLinkCommand,
      position?: InlineUndoPosition,
    ) => Promise<boolean>;
    readonly createDependencySubtask: (
      text: string,
      direction: DependencyDirection,
    ) => Promise<DependencyPickerCommitResult>;
  };
}
/** Commands the inspector's link sections issue: blocker edges and symmetric related links. */
export type InspectorLinkCommand = Extract<
  TaskCommand,
  {
    type:
      | 'add-dependency'
      | 'remove-dependency'
      | 'reverse-dependency'
      | 'add-related'
      | 'remove-related'
      | 'remove-related-id';
  }
>;

/** Collapsed sections for the selected task; transient and expanded again for a new task. */
interface DependencyDisclosureState {
  readonly selectionKey: string;
  readonly collapsed: ReadonlySet<DependencySearchKind>;
}

function dependencyAddSelector(kind: DependencySearchKind): string {
  return `[data-dependency-direction="${kind}"] .abyss-dep-add`;
}

/**
 * Saved tasks always show Related, Blocked by and Blocks. A creation preview has no saved line to
 * relate yet, so it shows only blocker sections, and only once linked.
 */
function dependencySectionDirections(
  projection: TaskDependencyProjection,
  preview: boolean,
): readonly DependencySearchKind[] {
  if (!preview) return ['related', 'blocked-by', 'blocks'];
  const linked = projection.blockedBy.length > 0 || projection.blocks.length > 0;
  return linked ? ['blocked-by', 'blocks'] : [];
}

const NO_RELATED: TaskRelatedProjection = { related: [] };

interface DependencySectionInputs {
  readonly current: TaskNodeRef;
  readonly projection: TaskDependencyProjection;
  readonly related: TaskRelatedProjection;
  readonly directions: readonly DependencySearchKind[];
  readonly key: string;
}
interface RenderedDependencySections {
  readonly root: HTMLElement;
  readonly key: string;
  readonly sections: readonly HTMLElement[];
}

export class InspectorDependencies {
  readonly #localSearchScope: LocalSearchScopeHost | undefined;
  readonly #state: AppState;
  readonly #searchApi: TaskSearchApi | undefined;
  readonly #provider: TaskDependencySearchProvider | undefined;
  readonly #queries: TaskDependencyQueryApi | undefined;
  readonly #statusRegistry: StatusRegistry;
  readonly #interactionOwnership: InteractionOwnershipPort;
  readonly #surfaces: InspectorDependenciesOptions['surfaces'];
  readonly #host: InspectorDependenciesOptions['host'];
  readonly #commands: InspectorDependenciesOptions['commands'];
  #search: DependencySearchHandle | undefined;
  #searchAnchor = '.abyss-dep-add';
  #disclosure: DependencyDisclosureState | undefined;
  #renderedSections: RenderedDependencySections | undefined;
  #dependencyPreviewGeneration = 0;
  #retainedSearch: DependencySearchHandle | undefined;
  #retainedFocus: HTMLElement | null = null;
  constructor(options: InspectorDependenciesOptions) {
    this.#localSearchScope = options.localSearchScope;
    this.#state = options.state;
    this.#queries = options.queries;
    this.#searchApi = options.search;
    this.#provider = options.provider;
    this.#statusRegistry = options.statusRegistry;
    this.#interactionOwnership = options.interactionOwnership;
    this.#surfaces = options.surfaces;
    this.#host = options.host;
    this.#commands = options.commands;
  }
  clearDisclosure(): void {
    this.#renderedSections = undefined;
    this.#disclosure = undefined;
  }
  cancelSearch(): void {
    if (this.#search !== undefined) this.#surfaces.releasePlacement(this.#search.element);
    this.#search?.destroy();
    this.#search = undefined;
    this.#retainedSearch = undefined;
    this.#retainedFocus = null;
  }
  closeAttachedSearch(): void {
    if (this.#search?.element.parentElement != null) this.#search.close(false);
  }
  closeSearchSurface(surface: HTMLElement): void {
    if (surface === this.#search?.element) this.#search.close(false);
  }
  detachSearchForRender(): void {
    const search = this.#search;
    const focused = this.#host.root().ownerDocument.activeElement as HTMLElement | null;
    this.#retainedSearch = search;
    this.#retainedFocus = search?.element.contains(focused) === true ? focused : null;
    if (search !== undefined) {
      this.#surfaces.releasePlacement(search.element);
      search.detach({ forRender: true });
      search.element.remove();
    }
  }
  reattachSearchAfterRender(): void {
    const search = this.#retainedSearch;
    const focused = this.#retainedFocus;
    this.#retainedSearch = undefined;
    this.#retainedFocus = null;
    if (search !== undefined && search === this.#search) {
      this.#host.root().append(search.element);
      search.refresh();
      this.#positionDependencySearch(search.element, focused);
      search.attach();
    }
  }
  updateDisclosureSelection(stack: readonly TaskLike[], preserveCollapse: boolean): void {
    const selected = stack[stack.length - 1];
    if (selected === undefined) {
      this.#disclosure = undefined;
      return;
    }
    this.#disclosure = {
      selectionKey: JSON.stringify(taskNodeRef(selected)),
      collapsed: preserveCollapse ? (this.#disclosure?.collapsed ?? new Set()) : new Set(),
    };
  }

  #collapsed(direction: DependencySearchKind): boolean {
    return this.#disclosure?.collapsed.has(direction) === true;
  }

  #toggleCollapsed(section: HTMLElement, direction: DependencySearchKind): void {
    const disclosure = this.#disclosure;
    if (disclosure === undefined) return;
    const collapsed = new Set(disclosure.collapsed);
    if (collapsed.has(direction)) collapsed.delete(direction);
    else {
      collapsed.add(direction);
      if (this.#searchAnchor === dependencyAddSelector(direction)) this.#search?.close(false);
    }
    this.#disclosure = { ...disclosure, collapsed };
    this.#applyCollapsed(section, collapsed.has(direction));
  }

  #applyCollapsed(section: HTMLElement, collapsed: boolean): void {
    section.toggleClass('is-collapsed', collapsed);
    const toggle = section.querySelector<HTMLElement>('.abyss-dep-section-toggle');
    toggle?.setAttribute('aria-expanded', String(!collapsed));
    const chevron = section.querySelector<HTMLElement>('.abyss-dep-section-chevron');
    if (chevron !== null) setIcon(chevron, collapsed ? 'chevron-right' : 'chevron-down');
    section
      .querySelector<HTMLElement>('.abyss-dep-section-body')
      ?.toggleAttribute('hidden', collapsed);
  }

  renderSections(): void {
    this.#renderedSections = undefined;
    const inputs = this.#sectionInputs();
    if (inputs !== undefined) this.#renderSections(inputs);
  }

  #referenceKey(target: TaskNodeRef): readonly unknown[] {
    return target.type === 'task'
      ? ['task', target.ref.filePath, target.ref.line, target.ref.revision]
      : [
          'subtask',
          this.#referenceKey(target.ref.parent),
          target.ref.relativeLine,
          target.ref.originalBlock,
        ];
  }

  #relationKey(relation: TaskDependencyRelation): readonly unknown[] {
    if (relation.type === 'unavailable')
      return [relation.type, relation.dependencyId, relation.reason];
    if (relation.type === 'ambiguous')
      return [
        relation.type,
        relation.dependencyId,
        relation.state,
        relation.candidates.map((candidate) => this.#referenceKey(candidate.target)),
      ];
    const task = relation.task.node;
    return [
      relation.type,
      relation.dependencyId,
      relation.state,
      this.#referenceKey(relation.task.target),
      task.title,
      task.status,
      task.statusSymbol,
      task.priority,
    ];
  }

  #sectionInputs(): DependencySectionInputs | undefined {
    const preview = this.#host.preview();
    const task = preview?.task ?? this.#host.dependencyTask();
    if (task === undefined) return undefined;
    const current = taskNodeRef(task);
    const projection = preview?.dependencies ?? this.#queries?.dependencies(current);
    if (projection === undefined) return undefined;
    const related = this.#relatedFor(current, preview !== undefined);
    const directions = dependencySectionDirections(projection, preview !== undefined);
    const key = JSON.stringify([
      this.#referenceKey(current),
      directions,
      ['related', related.related.map((relation) => this.#relatedKey(relation))],
      ['blocked-by', projection.blockedBy.map((relation) => this.#relationKey(relation))],
      ['blocks', projection.blocks.map((relation) => this.#relationKey(relation))],
      this.#statusRegistry
        .all()
        .map((definition) => [
          definition.id,
          definition.symbol,
          definition.name,
          definition.type,
          definition.icon,
          definition.core,
        ]),
    ]);
    return { current, projection, related, directions, key };
  }

  /** A creation preview has no saved line to relate yet. */
  #relatedFor(current: TaskNodeRef, preview: boolean): TaskRelatedProjection {
    if (preview) return NO_RELATED;
    return this.#queries?.related(current) ?? NO_RELATED;
  }

  #relatedKey(relation: TaskRelatedRelation): readonly unknown[] {
    if (relation.type === 'unavailable') return [relation.type, relation.dependencyId];
    if (relation.type === 'ambiguous')
      return [
        relation.type,
        relation.dependencyId,
        relation.candidates.map((candidate) => this.#referenceKey(candidate.target)),
      ];
    const task = relation.task.node;
    return [
      relation.type,
      relation.dependencyId,
      this.#referenceKey(relation.task.target),
      task.title,
      task.status,
      task.statusSymbol,
      task.priority,
    ];
  }

  #canReuseSections(inputs: DependencySectionInputs): boolean {
    const rendered = this.#renderedSections;
    const root = this.#host.root();
    if (rendered?.root !== root || !root.isConnected || rendered.key !== inputs.key) return false;
    const current = [...root.querySelectorAll('.abyss-dep-section')];
    return (
      rendered.sections.length === inputs.directions.length &&
      current.length === rendered.sections.length &&
      rendered.sections.every(
        (section, index) =>
          section.isConnected &&
          section.parentElement === root &&
          current[index] === section &&
          section.dataset['dependencyDirection'] === inputs.directions[index],
      )
    );
  }

  #renderSections(inputs: DependencySectionInputs): void {
    const sections = inputs.directions.map((direction) => {
      if (direction === 'related')
        return this.#renderRelatedSection(inputs.related.related, inputs.current);
      return this.#renderDependencySection(
        direction,
        direction === 'blocked-by' ? inputs.projection.blockedBy : inputs.projection.blocks,
        inputs.current,
      );
    });
    const root = this.#host.root();
    // Dependencies close the inspector, after the task's own description, comments and sub-tasks.
    const subtasks = root.querySelector(':scope > .abyss-subtask-section');
    if (subtasks !== null) subtasks.after(...sections);
    this.#renderedSections = { root, key: inputs.key, sections };
  }

  #renderDependencySection(
    direction: DependencyDirection,
    relations: readonly TaskDependencyRelation[],
    current: TaskNodeRef,
  ): HTMLElement {
    const section = this.#host.root().createDiv({
      cls: 'abyss-right-section abyss-dep-section',
      attr: { 'data-dependency-direction': direction },
    });
    this.#bindDependencyDrop(section, direction);
    const label = dependencyDirectionLabel(direction);
    const done = relations.filter((relation) => dependencyRelationPresentation(relation).done);
    const toggle = section.createEl('button', {
      cls: 'abyss-right-section-header abyss-dep-section-toggle',
      attr: {
        type: 'button',
        'aria-label': uiText('dependencySectionProgress', {
          label,
          done: done.length,
          total: relations.length,
        }),
      },
    });
    toggle.createSpan({ cls: 'abyss-dep-section-chevron', attr: { 'aria-hidden': 'true' } });
    toggle.createSpan({ cls: 'abyss-right-section-label', text: label });
    toggle.createSpan({
      cls: 'abyss-right-section-count abyss-dep-section-count',
      text: `${done.length}/${relations.length}`,
      attr: { 'aria-hidden': 'true' },
    });
    toggle.addEventListener('click', () => {
      this.#toggleCollapsed(section, direction);
    });
    const body = section.createDiv({ cls: 'abyss-dep-section-body' });
    const list = body.createDiv({ cls: 'abyss-subtask-list abyss-dep-list' });
    for (const relation of relations) this.#renderDependencyRow(list, relation, direction, current);
    const add = body.createEl('button', {
      cls: 'abyss-subtask-add-row abyss-dep-add',
      attr: {
        type: 'button',
        'aria-label': uiText('addDependencyValue', { value: dependencyDirectionLabel(direction) }),
        'aria-haspopup': 'dialog',
      },
    });
    add.createSpan({ cls: 'abyss-subtask-add-icon', text: '+' });
    add.createSpan({ cls: 'abyss-subtask-add-label', text: uiText('addDependency') });
    add.addEventListener('click', () => {
      this.showSearch(direction);
    });
    this.#applyCollapsed(section, this.#collapsed(direction));
    return section;
  }

  /** Same disclosure, list and add control as a dependency section, with a single total count. */
  #renderRelatedSection(
    relations: readonly TaskRelatedRelation[],
    current: TaskNodeRef,
  ): HTMLElement {
    const section = this.#host.root().createDiv({
      cls: 'abyss-right-section abyss-dep-section',
      attr: { 'data-dependency-direction': 'related' },
    });
    const label = uiText('related');
    const toggle = section.createEl('button', {
      cls: 'abyss-right-section-header abyss-dep-section-toggle',
      attr: {
        type: 'button',
        'aria-label': uiText('relatedSectionCount', { label, total: relations.length }),
      },
    });
    toggle.createSpan({ cls: 'abyss-dep-section-chevron', attr: { 'aria-hidden': 'true' } });
    toggle.createSpan({ cls: 'abyss-right-section-label', text: label });
    toggle.createSpan({
      cls: 'abyss-right-section-count abyss-dep-section-count',
      text: String(relations.length),
      attr: { 'aria-hidden': 'true' },
    });
    toggle.addEventListener('click', () => {
      this.#toggleCollapsed(section, 'related');
    });
    const body = section.createDiv({ cls: 'abyss-dep-section-body' });
    const list = body.createDiv({ cls: 'abyss-subtask-list abyss-dep-list' });
    for (const relation of relations) this.#renderRelatedRow(list, relation, current);
    const add = body.createEl('button', {
      cls: 'abyss-subtask-add-row abyss-dep-add',
      attr: { type: 'button', 'aria-label': uiText('addRelated'), 'aria-haspopup': 'dialog' },
    });
    add.createSpan({ cls: 'abyss-subtask-add-icon', text: '+' });
    add.createSpan({ cls: 'abyss-subtask-add-label', text: uiText('addRelated') });
    add.addEventListener('click', () => {
      this.showSearch('related');
    });
    this.#applyCollapsed(section, this.#collapsed('related'));
    return section;
  }

  #renderRelatedRow(
    container: HTMLElement,
    relation: TaskRelatedRelation,
    current: TaskNodeRef,
  ): void {
    const presentation = relatedRelationPresentation(relation);
    const row = inspectorDependencyRow(container, presentation.state, presentation.unavailable);
    if (relation.type === 'resolved') {
      renderStatusMarker(row, {
        task: relation.task.node,
        registry: this.#statusRegistry,
        interactive: 'menu',
        onLeftClick: () => {},
        onContextMenu: (event) => {
          this.#surfaces.openDependencyStatusMenu(event, relation.task.node);
        },
      });
      row.addEventListener('click', (event) => {
        event.stopPropagation();
        const previous = this.#state.get('taskStack');
        this.#state.openInspectorDependency(relation.task);
        if (this.#state.get('taskStack') !== previous)
          this.#host.root().querySelector<HTMLElement>('.abyss-inspector-back')?.focus();
      });
    }
    inspectorDependencyTitle(row, presentation, relation.type === 'resolved' ? 'button' : 'span');
    if (presentation.unavailable)
      row.createSpan({
        cls: 'abyss-dep-id',
        text: relation.dependencyId,
        attr: { 'aria-label': relation.dependencyId },
      });
    const command: InspectorLinkCommand =
      relation.type === 'resolved'
        ? { type: 'remove-related', a: current, b: relation.task.target }
        : { type: 'remove-related-id', target: current, id: relation.dependencyId };
    renderRowRemove(
      row,
      'abyss-dep-remove',
      {
        label: presentation.removeLabel,
        title: presentation.removeLabel,
        failure: uiText('couldNotUpdateRelated'),
      },
      () =>
        this.#commands.executeDependencyCommand(command, {
          list: '[data-dependency-direction="related"] .abyss-subtask-list',
          index: [...container.querySelectorAll('.abyss-dep-row')].indexOf(row),
          title: relation.type === 'resolved' ? presentation.title : relation.dependencyId,
        }),
    );
  }

  #dependencyDropCommand(
    direction: DependencyDirection,
  ): Extract<TaskCommand, { type: 'add-dependency' | 'reverse-dependency' }> | undefined {
    const payload = this.#state.get('draggingTaskNode');
    const current = this.#host.dependencyTask();
    if (payload === null || current === undefined) return undefined;
    if (payload.source === 'inspector-relation') {
      const { relation } = payload;
      if (
        relation.direction === direction ||
        !sameTaskNodeRef(
          taskNodeRef(current),
          relation.direction === 'blocked-by' ? relation.dependent : relation.blocker,
        )
      )
        return undefined;
      return {
        type: 'reverse-dependency',
        blocker: relation.blocker,
        dependent: relation.dependent,
        dependencyId: relation.dependencyId,
      };
    }
    return {
      type: 'add-dependency',
      blocker: direction === 'blocked-by' ? payload.task.target : taskNodeRef(current),
      dependent: direction === 'blocked-by' ? taskNodeRef(current) : payload.task.target,
    };
  }

  #dependencyDropAllowed(
    command: Extract<TaskCommand, { type: 'add-dependency' | 'reverse-dependency' }> | undefined,
  ): boolean {
    if (command === undefined) return false;
    return (
      (command.type === 'reverse-dependency'
        ? this.#queries?.dependencyEligibility(command.dependent, command.blocker, {
            without: command,
          })
        : this.#queries?.dependencyEligibility(command.blocker, command.dependent)
      )?.type === 'allowed'
    );
  }

  clearDropClasses(): void {
    this.#host
      .root()
      .querySelectorAll('.abyss-dep-section')
      .forEach((section) => {
        section.removeClass('is-drop-target', 'is-drop-disabled');
      });
  }

  #bindDependencyDrop(section: HTMLElement, direction: DependencyDirection): void {
    let checked: TaskNodeDragPayload | null = null;
    let checkedGeneration = -1;
    let allowed = false;
    const preview = (event: DragEvent): void => {
      this.clearDropClasses();
      const command = this.#dependencyDropCommand(direction);
      if (command === undefined || this.#queries === undefined) return;
      const payload = this.#state.get('draggingTaskNode');
      if (checked !== payload || checkedGeneration !== this.#dependencyPreviewGeneration) {
        checked = payload;
        checkedGeneration = this.#dependencyPreviewGeneration;
        allowed = this.#dependencyDropAllowed(command);
      }
      section.addClass(allowed ? 'is-drop-target' : 'is-drop-disabled');
      if (allowed) event.preventDefault();
    };
    section.addEventListener('dragenter', preview);
    section.addEventListener('dragover', preview);
    section.addEventListener('dragleave', (event) => {
      if (!section.contains(event.relatedTarget as Node | null))
        section.removeClass('is-drop-target', 'is-drop-disabled');
    });
    section.addEventListener('drop', (event) => {
      const command = this.#dependencyDropCommand(direction);
      this.clearDropClasses();
      if (command !== undefined && this.#dependencyDropAllowed(command)) {
        event.preventDefault();
        event.stopPropagation();
        runAsyncAction(this.#commitDependencyDrop(command), uiText('couldNotUpdateDependency'));
      }
      if (this.#state.get('draggingTaskNode') !== null) this.#state.set('draggingTaskNode', null);
    });
  }

  async #commitDependencyDrop(
    command: Extract<TaskCommand, { type: 'add-dependency' | 'reverse-dependency' }>,
  ): Promise<void> {
    const selection = this.#state.get('taskStack');
    const committed = await this.#commands.executeDependencyCommand(command);
    if (!committed || !this.#host.mounted()) return;
    const submitted = this.#host.dependencyTask(selection);
    const current = this.#host.dependencyTask();
    if (
      submitted === undefined ||
      current === undefined ||
      !sameTaskNodeRef(taskNodeRef(submitted), taskNodeRef(current))
    )
      return;
    this.refresh();
  }

  #renderDependencyRow(
    container: HTMLElement,
    relation: TaskDependencyRelation,
    direction: DependencyDirection,
    current: TaskNodeRef,
  ): void {
    const presentation = dependencyRelationPresentation(relation);
    const row = inspectorDependencyRow(container, presentation.state, presentation.unavailable);
    if (relation.type === 'resolved') {
      this.#bindRelationDrag(row, relation, direction, current);
      renderStatusMarker(row, {
        task: relation.task.node,
        registry: this.#statusRegistry,
        interactive: 'menu',
        onLeftClick: () => {},
        onContextMenu: (event) => {
          this.#surfaces.openDependencyStatusMenu(event, relation.task.node);
        },
      });
      row.addEventListener('click', (event) => {
        event.stopPropagation();
        const previous = this.#state.get('taskStack');
        this.#state.openInspectorDependency(relation.task);
        if (this.#state.get('taskStack') !== previous)
          this.#host.root().querySelector<HTMLElement>('.abyss-inspector-back')?.focus();
      });
    }
    inspectorDependencyTitle(row, presentation, relation.type === 'resolved' ? 'button' : 'span');
    if (presentation.unavailable)
      row.createSpan({
        cls: 'abyss-dep-id',
        text: relation.dependencyId,
        attr: { 'aria-label': relation.dependencyId },
      });
    const dependent =
      direction === 'blocks' && relation.type === 'resolved' ? relation.task.target : current;
    renderRowRemove(
      row,
      'abyss-dep-remove',
      {
        label: presentation.removeLabel,
        title: presentation.removeLabel,
        failure: uiText('couldNotRemoveDependency'),
      },
      () =>
        this.#commands.executeDependencyCommand(
          {
            type: 'remove-dependency',
            dependent,
            dependencyId: relation.dependencyId,
          },
          {
            list: `[data-dependency-direction="${direction}"] .abyss-subtask-list`,
            index: [...container.querySelectorAll('.abyss-dep-row')].indexOf(row),
            title: relation.type === 'resolved' ? presentation.title : relation.dependencyId,
          },
        ),
    );
  }

  #bindRelationDrag(
    row: HTMLElement,
    relation: Extract<TaskDependencyRelation, { type: 'resolved' }>,
    direction: DependencyDirection,
    current: TaskNodeRef,
  ): void {
    row.draggable = true;
    row.addEventListener('dragstart', (event) => {
      event.stopPropagation();
      this.#host.finishTaskDrag();
      row.addClass('is-dragging');
      this.#host.setTaskDragCleanup(
        startTaskNodeDrag(this.#state, this.#host.root(), row, {
          payload: {
            source: 'inspector-relation',
            task: relation.task,
            relation: {
              direction,
              dependencyId: relation.dependencyId,
              blocker: direction === 'blocked-by' ? relation.task.target : current,
              dependent: direction === 'blocked-by' ? current : relation.task.target,
            },
          },
          onEnd: () => {
            row.removeClass('is-dragging');
          },
        }),
      );
    });
  }

  refresh(): void {
    this.#dependencyPreviewGeneration += 1;
    this.#host.detachUndo();
    this.#surfaces.refreshStatusMarkers((task) => this.#host.isBlocked(task));
    this.#host.refreshTimeBadge();
    const inputs = this.#sectionInputs();
    if (inputs === undefined || !this.#canReuseSections(inputs)) {
      this.#surfaces.closeDependencyStatusMenu();
      this.#renderedSections = undefined;
      this.#host
        .root()
        .querySelectorAll('.abyss-dep-section')
        .forEach((section) => {
          section.remove();
        });
      if (inputs !== undefined) this.#renderSections(inputs);
    }
    this.clearDropClasses();
    this.#search?.refresh();
    this.#host.renderUndo();
    this.#positionDependencySearch();
  }

  showSearch(direction: DependencySearchKind): void {
    this.#surfaces.clearPopovers();
    const provider = this.#provider,
      search = this.#searchApi;
    if (provider === undefined || search === undefined) return;
    this.#searchAnchor = dependencyAddSelector(direction);
    this.#search = mountDependencySearch(this.#host.root(), {
      direction,
      canChangeDirection: false,
      provider,
      search,
      current: () => {
        const current = this.#host.dependencyTask();
        return this.#host.mounted() && current !== undefined ? taskNodeRef(current) : undefined;
      },
      selectExisting: async (option, chosen) => {
        const current = this.#host.dependencyTask();
        if (current === undefined)
          return { type: 'validation-error', message: uiText('theCurrentTaskIsNoLongerAvailable') };
        const command = this.#pickedLinkCommand(chosen, taskNodeRef(current), option.task.target);
        if (command === undefined)
          return { type: 'validation-error', message: uiText('taskChangedSelectAgainOrEditText') };
        const committed = await this.#commands.executeDependencyCommand(command);
        return { type: committed ? 'committed' : 'failed' };
      },
      // A related link joins two existing tasks; it never creates a sub-task.
      ...(direction === 'related'
        ? {}
        : {
            createNew: (text: string) => this.#commands.createDependencySubtask(text, direction),
          }),
      onClose: (restoreFocus) => {
        const surface = this.#search?.element;
        if (surface !== undefined) this.#surfaces.releasePlacement(surface);
        this.#search = undefined;
        if (restoreFocus) focusWithoutScroll(this.#dependencyAnchor());
      },
      ownership: this.#interactionOwnership,
      localSearchScope: this.#localSearchScope,
      position: (element) => {
        this.#positionDependencySearch(element);
      },
    });
  }

  /** The link a picked candidate would add, or nothing when the index no longer allows it. */
  #pickedLinkCommand(
    chosen: DependencySearchKind,
    current: TaskNodeRef,
    picked: TaskNodeRef,
  ): InspectorLinkCommand | undefined {
    if (chosen === 'related')
      return this.#queries?.relatedEligibility(current, picked).type === 'allowed'
        ? { type: 'add-related', a: current, b: picked }
        : undefined;
    const blocker = chosen === 'blocked-by' ? picked : current;
    const dependent = chosen === 'blocked-by' ? current : picked;
    return this.#queries?.dependencyEligibility(blocker, dependent).type === 'allowed'
      ? { type: 'add-dependency', blocker, dependent }
      : undefined;
  }

  #dependencyAnchor(): HTMLElement | null {
    return this.#host.root().querySelector<HTMLElement>(this.#searchAnchor);
  }

  #positionDependencySearch(element = this.#search?.element, focused?: HTMLElement | null): void {
    if (element === undefined) return;
    const anchor = this.#dependencyAnchor();
    if (anchor !== null) this.#surfaces.positionAnchoredSurface(element, anchor, 'below-start');
    if (focused != null) {
      focusWithoutScroll(
        element.contains(focused) && !focused.matches(':disabled,[hidden]')
          ? focused
          : element.querySelector<HTMLElement>('input'),
      );
    }
  }
}
