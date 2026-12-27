import type { TaskCommand, TaskCommandResult } from '../tasks';

/** Recovery is derived only from the committed mutation's exact source evidence. */
export function taskRemovalInverse(result: TaskCommandResult): TaskCommand | undefined {
  if (result.type !== 'ok' || !result.changed) return undefined;
  const { outcome } = result;
  if (outcome.type === 'task' && outcome.subtaskRemovalRecovery !== undefined)
    return { type: 'restore-subtask', ...outcome.subtaskRemovalRecovery };
  if (
    outcome.type === 'dependency' &&
    outcome.change === 'removed' &&
    outcome.removalRecovery !== undefined
  )
    return {
      type: 'restore-dependency',
      dependent: outcome.dependent.target,
      recovery: outcome.removalRecovery,
    };
  return relatedRemovalInverse(outcome);
}

type TaskCommandOutcome = Extract<TaskCommandResult, { type: 'ok' }>['outcome'];

/** A removed pair is restored by linking it again; a dropped dangling ID has no inverse. */
function relatedRemovalInverse(outcome: TaskCommandOutcome): TaskCommand | undefined {
  if (outcome.type !== 'related' || outcome.change !== 'removed' || outcome.b === undefined)
    return undefined;
  return { type: 'add-related', a: outcome.a.target, b: outcome.b.target };
}
