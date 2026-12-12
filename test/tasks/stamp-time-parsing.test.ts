import { describe, expect, it } from 'vitest';
import { parseTaskLineSourceModel } from '../../src/tasks/domain/taskLineSourceModel';

function parse(line: string) {
  const model = parseTaskLineSourceModel(line);
  if (model === null) throw new Error('not a task line');
  const text = (kind: string) =>
    model.spans.filter((span) => span.kind === kind).map((span) => line.slice(span.from, span.to));
  return { model, text };
}

describe('lifecycle stamp time', () => {
  it.each([
    ['➕ 2026-12-12', '➕ 2026-12-12'],
    ['➕ 2026-12-12 17:43', '➕ 2026-12-12 17:43'],
    ['➕ 2026-12-12 17:43:45', '➕ 2026-12-12 17:43:45'],
    ['➕ 2026-12-12 9:05', '➕ 2026-12-12 9:05'],
  ])('reads %s as one created token', (token, span) => {
    const { model, text } = parse(`- [ ] Buy milk #home ${token}`);
    expect(text('created')).toEqual([span]);
    expect(model.planning.created).toBe('2026-12-12');
    expect(model.markdownTitle).toBe('Buy milk');
  });

  it('reads completion and cancellation times without leaking into the title', () => {
    const done = parse('- [x] Task ✅ 2026-12-12 17:43:45');
    expect(done.text('completion')).toEqual(['✅ 2026-12-12 17:43:45']);
    expect(done.model.planning.completion).toBe('2026-12-12');
    expect(done.model.markdownTitle).toBe('Task');
    const cancelled = parse('- [-] Task ❌ 2026-12-12 08:00');
    expect(cancelled.text('cancelled')).toEqual(['❌ 2026-12-12 08:00']);
    expect(cancelled.model.planning.cancelled).toBe('2026-12-12');
    expect(cancelled.model.markdownTitle).toBe('Task');
  });

  it('keeps later metadata intact after a timed stamp', () => {
    const { model, text } = parse('- [ ] Task ➕ 2026-12-12 09:15 📅 2026-12-20 #tag 🔼');
    expect(text('created')).toEqual(['➕ 2026-12-12 09:15']);
    expect(model.planning.due).toBe('2026-12-20');
    expect(model.tags).toEqual(['#tag']);
    expect(model.priority).toBe('C');
    expect(model.markdownTitle).toBe('Task');
  });

  it.each(['25:00', '14:30:5', '14:305', '14:60'])(
    'leaves invalid time %s as title text and keeps the date',
    (bad) => {
      const { model, text } = parse(`- [ ] Task ➕ 2026-12-12 ${bad}`);
      expect(text('created')).toEqual(['➕ 2026-12-12']);
      expect(model.planning.created).toBe('2026-12-12');
      expect(model.markdownTitle).toBe(`Task ${bad}`);
    },
  );

  it('does not treat a time after start, scheduled or due as part of the date', () => {
    const { model } = parse('- [ ] Task 📅 2026-12-20 10:00');
    expect(model.planning.due).toBe('2026-12-20');
    expect(model.markdownTitle).toBe('Task 10:00');
  });
});
