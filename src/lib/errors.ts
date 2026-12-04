/** Base class for errors the API maps to a specific HTTP status. */
export class AppError extends Error {
  constructor(
    message: string,
    readonly statusCode = 500,
    readonly code = 'INTERNAL',
    readonly details?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class NotFoundError extends AppError {
  constructor(what: string) {
    super(`${what} not found`, 404, 'NOT_FOUND');
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 400, 'VALIDATION', details);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 409, 'CONFLICT', details);
  }
}

export class NotImplementedError extends AppError {
  constructor(what: string) {
    super(`${what} is not implemented yet`, 501, 'NOT_IMPLEMENTED');
  }
}

/** The request is well-formed but the target is in a state that does not allow it. */
export class PreconditionError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 409, 'PRECONDITION_FAILED', details);
  }
}
