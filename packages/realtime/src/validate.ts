import type { StandardSchemaV1 } from '@standard-schema/spec';
import { OutgoingValidationError } from './types/core';
import type { InvalidHandler } from './types/core';

/**
 * Reports an incoming message that failed validation. Uses `onInvalid` when
 * given, otherwise logs a warning.
 */
export function reportInvalid(
  onInvalid: InvalidHandler | undefined,
  type: string,
  issues: ReadonlyArray<StandardSchemaV1.Issue>,
  raw: unknown
): void {
  if (onInvalid) onInvalid(type, issues, raw);
  else {
    console.warn(`realtime: invalid '${type}' message dropped`, issues);
  }
}

/**
 * Validates an outgoing payload against a schema and resolves with the
 * schema's output (transforms and defaults applied). Without a schema the
 * value is returned unchanged. Rejects with `OutgoingValidationError` when
 * the value is invalid or the validator throws.
 */
export async function validateOutgoing(
  type: string,
  schema: StandardSchemaV1 | undefined,
  value: unknown
): Promise<unknown> {
  if (!schema) return value;
  let result: StandardSchemaV1.Result<unknown>;
  try {
    result = await schema['~standard'].validate(value);
  } catch (error) {
    throw new OutgoingValidationError(
      type,
      [{ message: String(error) }],
      value
    );
  }
  if (result.issues) {
    throw new OutgoingValidationError(type, result.issues, value);
  }
  return result.value;
}

/**
 * Builds a function that validates a value against an optional schema and
 * hands the schema's output to `dispatch`, or the issues to `reject`.
 * Without a schema it dispatches synchronously. Async validations are queued
 * so messages are still dispatched in the order they arrived.
 */
function isThenable(
  value: unknown
): value is PromiseLike<StandardSchemaV1.Result<unknown>> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

export function createValidator(onInvalid?: InvalidHandler) {
  let tail: Promise<void> | undefined;

  return (
    type: string,
    schema: StandardSchemaV1 | undefined,
    value: unknown,
    raw: unknown,
    dispatch: (value: unknown) => void,
    reject?: (issues: ReadonlyArray<StandardSchemaV1.Issue>) => void
  ): void => {
    const settle = (result: StandardSchemaV1.Result<unknown>): void => {
      if (!result.issues) return dispatch(result.value);
      reportInvalid(onInvalid, type, result.issues, raw);
      reject?.(result.issues);
    };
    const thrown = (error: unknown) =>
      settle({ issues: [{ message: String(error) }] });
    const run = (): void | Promise<void> => {
      if (!schema) return dispatch(value);
      let result: ReturnType<StandardSchemaV1['~standard']['validate']>;
      try {
        result = schema['~standard'].validate(value);
      } catch (error) {
        return thrown(error);
      }
      return isThenable(result)
        ? Promise.resolve(result).then(settle, thrown)
        : settle(result);
    };

    if (!tail) {
      const pending = run();
      if (!pending) return;
      tail = pending;
    } else {
      tail = tail.then(run);
    }
    const mine: Promise<void> = (tail = tail
      .catch((error) => console.error('realtime: handler error:', error))
      .then(() => {
        if (tail === mine) tail = undefined;
      }));
  };
}
