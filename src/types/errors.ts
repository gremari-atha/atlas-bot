/**
 * Shared Error Classes
 */

export class ElementNotFoundError extends Error {
  name = "ElementNotFoundError";
}

export class TaskAbortedError extends Error {
  name = "AbortError";
}
