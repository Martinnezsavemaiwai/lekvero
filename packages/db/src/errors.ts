export class LekveroDbError extends Error {
  override readonly name: string = 'LekveroDbError';
}
export class PayloadTooLargeError extends LekveroDbError {
  override readonly name = 'PayloadTooLargeError';
}
export class SensitiveDataError extends LekveroDbError {
  override readonly name = 'SensitiveDataError';
}
export class UnstorableResultError extends LekveroDbError {
  override readonly name = 'UnstorableResultError';
}
export class NotFoundError extends LekveroDbError {
  override readonly name = 'NotFoundError';
}
export class EnvironmentNotAllowedError extends LekveroDbError {
  override readonly name = 'EnvironmentNotAllowedError';
}
/** Operator identity / reason missing or malformed. */
export class InvalidOperatorInputError extends LekveroDbError {
  override readonly name = 'InvalidOperatorInputError';
}
/** The result set is not in a state the requested operator action can start from. */
export class InvalidStateError extends LekveroDbError {
  override readonly name = 'InvalidStateError';
}
/** What the operator inspected is no longer what would be approved (newer version, moved pointer). */
export class StaleCandidateError extends LekveroDbError {
  override readonly name = 'StaleCandidateError';
}
/** Recorded evidence does not meet the bar for approval. */
export class InsufficientEvidenceError extends LekveroDbError {
  override readonly name = 'InsufficientEvidenceError';
}
