import { describe, expect, it } from 'vitest';
import { localDate, stampTime } from '../../src/tasks/domain/validation';
import { createTaskBlock } from '../../src/tasks/infrastructure/markdown/createTaskBlock';
import { createLinkedTaskLines } from '../../src/tasks/infrastructure/markdown/createTaskLine';
import { TaskMarkdownCodec } from '../../src/tasks/infrastructure/markdown/TaskMarkdownCodec';
import { canonicalStatusCatalog } from '../helpers';

const codec = new TaskMarkdownCodec(canonicalStatusCatalog());
const today = localDate('2026-12-12');
const time = stampTime('09:15:02');

describe('created stamp time', () => {
  it('stamps a new root task with seconds', () => {
    expect(
      createTaskBlock(codec, {
        markdownBody: 'Buy milk #home',
        today,
        stampTime: time,
        addCreatedDate: true,
      }),
    ).toEqual({ type: 'created', content: '- [ ] Buy milk #home ➕ 2026-12-12 09:15:02' });
  });

  it('inserts the timed stamp before later dates', () => {
    expect(
      createTaskBlock(codec, {
        markdownBody: 'Task 📅 2026-12-20',
        today,
        stampTime: time,
        addCreatedDate: true,
      }),
    ).toEqual({ type: 'created', content: '- [ ] Task ➕ 2026-12-12 09:15:02 📅 2026-12-20' });
  });

  it('keeps an authored created stamp untouched', () => {
    expect(
      createTaskBlock(codec, {
        markdownBody: 'Task ➕ 2026-12-01 08:00',
        today,
        stampTime: time,
        addCreatedDate: true,
      }),
    ).toEqual({ type: 'created', content: '- [ ] Task ➕ 2026-12-01 08:00' });
  });

  it('stays date-only without a stamp time', () => {
    expect(createTaskBlock(codec, { markdownBody: 'Task', today, addCreatedDate: true })).toEqual({
      type: 'created',
      content: '- [ ] Task ➕ 2026-12-12',
    });
  });

  it('stamps a linked dependency task with seconds', () => {
    const lines = createLinkedTaskLines(codec, '- [ ] Parent 🆔 abc', {
      text: 'Child',
      direction: 'blocks',
      createdDate: today,
      createdTime: time,
    });
    expect(lines?.child).toContain('➕ 2026-12-12 09:15:02');
  });
});
