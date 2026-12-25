/**
 * The one error type services throw. The HTTP layer turns it into the standard error envelope
 * ({ success: false, error: { code, type, message } }), so a message here is shown to people and
 * must never contain internal detail.
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = 'invalid_request') {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
  }
}

/** 422 with the validation code the patient, care and doctor APIs have always used. */
export function invalid(message: string, code = 'VALIDATION_ERROR'): AppError {
  return new AppError(message, 422, code);
}


export function notFound(message = 'Not found.', code = 'NOT_FOUND'): AppError {
  return new AppError(message, 404, code);
}


export function conflict(message: string, code = 'CONFLICT'): AppError {
  return new AppError(message, 409, code);
}


export function forbidden(message: string, code = 'FORBIDDEN'): AppError {
  return new AppError(message, 403, code);
}


export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
