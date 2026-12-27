import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/settings/defaults';
import { TaskModal } from '../src/ui/TaskModal';
import { expectDefined, flushMicrotasks, testStatusRegistry, useRealMoment } from './helpers';
import {
  inspectorCleanups as cleanups,
  inspectorHarness as harness,
} from './support/inspectorHarness';
import { prepareTaskPanelViewport, useTaskPanelViewport } from './support/taskPanelViewport';
import { searchUiCompleted } from './support/taskSearchUiHarness';

const RELATED = '[data-dependency-direction="related"]';

useRealMoment();
useTaskPanelViewport();
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  activeDocument.body.empty();
  vi.restoreAllMocks();
});

function button(el: HTMLElement, selector: string): HTMLButtonElement {
  return expectDefined(el.querySelector<HTMLButtonElement>(selector), selector);
}

function sectionOrder(el: HTMLElement): string[] {
  return [...el.querySelectorAll<HTMLElement>(':scope > .abyss-right-section')].map(
    (section) =>
      section.dataset['dependencyDirection'] ??
      (section.classList.contains('abyss-subtask-section') ? 'subtasks' : 'other'),
  );
}

function relatedTitles(el: HTMLElement): string[] {
  return [...el.querySelectorAll(`${RELATED} .abyss-dep-row`)].map(
    (row) => row.querySelector('.abyss-dep-title')?.textContent ?? '',
  );
}

async function search(el: HTMLElement, query: string): Promise<HTMLElement> {
  if (!Reflect.has(el.ownerDocument, 'fonts')) prepareTaskPanelViewport(el);
  const input = expectDefined(el.querySelector<HTMLInputElement>('.abyss-dep-search input'));
  input.value = query;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const picker = expectDefined(input.closest<HTMLElement>('.abyss-dep-search'));
  await searchUiCompleted(picker);
  return picker;
}

function option(picker: HTMLElement, title: string): HTMLButtonElement {
  return expectDefined(
    [...picker.querySelectorAll<HTMLButtonElement>('.abyss-dep-search-option[role="option"]')].find(
      (candidate) => candidate.querySelector('.abyss-dep-search-title')?.textContent === title,
    ),
    title,
  );
}

describe('related section', () => {
  it('renders after sub-tasks and before blocked-by, with a single count', async () => {
    const h = await harness(
      '- [ ] Current 🆔 c 🧷 x, y\n  - [ ] Child\n- [ ] X 🆔 x\n- [ ] Y 🆔 y 🧷 c\n',
    );
    const order = sectionOrder(h.el);
    const subtasks = order.indexOf('subtasks');
    expect(subtasks).toBeGreaterThanOrEqual(0);
    expect(order.slice(subtasks + 1, subtasks + 4)).toEqual(['related', 'blocked-by', 'blocks']);
    expect(h.el.querySelector(`${RELATED} .abyss-dep-section-count`)?.textContent).toBe('2');
    expect(h.el.querySelector(`${RELATED} .abyss-right-section-label`)?.textContent).toBe(
      'Related',
    );
    expect(relatedTitles(h.el)).toEqual(['X', 'Y']);
  });

  it('shows an empty related section with a zero count and the add button', async () => {
    const h = await harness('- [ ] Current\n');
    expect(h.el.querySelector(`${RELATED} .abyss-dep-section-count`)?.textContent).toBe('0');
    expect(button(h.el, `${RELATED} .abyss-dep-add`).textContent).toContain('Add related task');
  });

  it('shows the reverse of a one-sided link on the other task', async () => {
    const h = await harness('- [ ] Current 🆔 c\n- [ ] X 🆔 x 🧷 c\n');
    expect(relatedTitles(h.el)).toEqual(['X']);
  });

  it('collapses and expands like blocked-by', async () => {
    const h = await harness('- [ ] Current 🆔 c 🧷 x\n- [ ] X 🆔 x\n');
    const section = button(h.el, RELATED);
    const toggle = button(h.el, `${RELATED} .abyss-dep-section-toggle`);
    toggle.click();
    expect(section.classList.contains('is-collapsed')).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(button(h.el, `${RELATED} .abyss-dep-section-body`).hidden).toBe(true);
    toggle.click();
    expect(section.classList.contains('is-collapsed')).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('adds through the picker, leaving out the task itself and existing links', async () => {
    const h = await harness('- [ ] Current 🆔 c 🧷 x\n- [ ] X 🆔 x\n- [ ] Fresh\n');
    button(h.el, `${RELATED} .abyss-dep-add`).click();
    const picker = await search(h.el, '');
    expect(picker.querySelector('.abyss-dep-search-direction')).toBeNull();
    expect(picker.querySelector<HTMLElement>('.abyss-dep-search-create')?.hidden ?? true).toBe(
      true,
    );
    // Like the blocker pickers, the task itself and existing links are left out entirely.
    const titles = [
      ...picker.querySelectorAll('.abyss-dep-search-option[role="option"] .abyss-dep-search-title'),
    ].map((title) => title.textContent);
    expect(titles).toEqual(['Fresh']);
    expect(option(picker, 'Fresh').getAttribute('aria-disabled')).toBe('false');
    option(picker, 'Fresh').click();
    await flushMicrotasks(40);
    expect(await h.read()).toBe(
      '- [ ] Current 🆔 c 🧷 x, generate\n- [ ] X 🆔 x\n- [ ] Fresh 🆔 generate 🧷 c\n',
    );
    expect(relatedTitles(h.el)).toEqual(['X', 'Fresh']);
  });

  it('removes the link from both tasks and offers Undo', async () => {
    const markdown = '- [ ] Current 🆔 c 🧷 x\n- [ ] X 🆔 x 🧷 c\n';
    const h = await harness(markdown);
    button(h.el, `${RELATED} .abyss-dep-remove`).click();
    await flushMicrotasks(40);
    expect(await h.read()).toBe('- [ ] Current 🆔 c\n- [ ] X 🆔 x\n');
    expect(relatedTitles(h.el)).toEqual([]);
    button(h.el, '.abyss-undo-row button').click();
    await flushMicrotasks(40);
    expect(await h.read()).toBe(markdown);
  });

  it('removes a missing related id from the current line only', async () => {
    const h = await harness('- [ ] Current 🆔 c 🧷 gone\n');
    expect(h.el.querySelector(`${RELATED} .abyss-dep-row .abyss-dep-id`)?.textContent).toBe('gone');
    button(h.el, `${RELATED} .abyss-dep-remove`).click();
    await flushMicrotasks(40);
    expect(await h.read()).toBe('- [ ] Current 🆔 c\n');
  });

  it('renders the same section inside the task modal', async () => {
    const h = await harness('- [ ] Current 🆔 c 🧷 x\n- [ ] X 🆔 x\n');
    const modal = new TaskModal({
      app: h.app,
      statusRegistry: testStatusRegistry(),
      settings: DEFAULT_SETTINGS,
      queries: h.index,
      tasks: h.api,
      search: h.search,
    });
    cleanups.unshift(() => {
      modal.close();
    });
    modal.open(h.node('Current').root);
    const body = button(activeDocument.body, '.abyss-modal-body');
    expect(body.querySelector(`${RELATED} .abyss-dep-section-count`)?.textContent).toBe('1');
    expect(relatedTitles(body)).toEqual(['X']);
  });
});
