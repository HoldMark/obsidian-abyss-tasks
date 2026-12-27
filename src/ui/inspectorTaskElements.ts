import { setTooltip } from 'obsidian';

export function inspectorTaskHeader(parent: HTMLElement): HTMLElement {
  return parent.createDiv({ cls: 'abyss-right-header' });
}

export function inspectorTitleEditor(header: HTMLElement, startHeight = 0): HTMLTextAreaElement {
  const field = header.createEl('textarea', { cls: 'abyss-right-title abyss-right-title-edit' });
  field.rows = 1;
  if (startHeight > 0) field.setCssStyles({ height: `${startHeight}px` });
  field.addEventListener('input', () => {
    field.style.removeProperty('height');
    field.setCssStyles({ height: `${Math.max(field.scrollHeight, startHeight)}px` });
  });
  return field;
}

export function inspectorDependencyRow(
  parent: HTMLElement,
  state: string,
  unavailable = false,
): HTMLElement {
  return parent.createDiv({
    cls: `abyss-subtask-row abyss-dep-row${unavailable ? ' is-unavailable' : ''}`,
    attr: { 'data-state': state },
  });
}

export function inspectorDependencyTitle(
  row: HTMLElement,
  presentation: { done: boolean; title: string },
  tag: 'span' | 'button',
): void {
  const title = row.createEl(tag, {
    cls: `abyss-subtask-label abyss-dep-title${presentation.done ? ' is-done' : ''}`,
    text: presentation.title,
    attr: tag === 'button' ? { type: 'button' } : {},
  });
  setTooltip(title, presentation.title);
}
