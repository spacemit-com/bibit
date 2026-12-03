import { operationFailure, type OperationFailure } from './operation-failure'
import { getRuntimeErrorCode } from './runtime-contract'
import { modelRequirement, modelRequirementHint } from './runtimeAgentSelection'

function commandErrorDetails(cause: unknown) {
  return cause && typeof cause === 'object'
    ? (cause as { details?: { backendCode?: unknown; httpStatus?: unknown } }).details
    : undefined
}

/** Runtime rejects an unconfigured model before accepting a prompt. */
export function sessionMissingModelReason(cause: unknown) {
  const details = commandErrorDetails(cause)
  return details?.httpStatus === 409 ? modelRequirement(details.backendCode) : undefined
}

/** Only interpret not_found this way for the established session prompt endpoint. */
export function isSessionSubmitNotFound(cause: unknown): boolean {
  const details = commandErrorDetails(cause)
  return details?.httpStatus === 404 && (details.backendCode === 'not_found' || details.backendCode === 'session_not_found')
}

export function sessionCommandFailure(command: 'send' | 'history', cause: unknown): OperationFailure {
  const fallback = command === 'send' ? 'chat:sessionSendFailed' : 'chat:sessionHistoryActionFailed'
  if (command === 'send' && isSessionSubmitNotFound(cause)) {
    return operationFailure('chat:sessionSendNotFound')
  }
  const requirement = command === 'send' ? sessionMissingModelReason(cause) : undefined
  if (requirement) {
    return operationFailure(requirement === 'global_model_required' ? 'chat:sessionGlobalModelRequired' : modelRequirementHint(requirement))
  }
  if (getRuntimeErrorCode(cause) === 'session_conflict' || commandErrorDetails(cause)?.httpStatus === 409) {
    return operationFailure(fallback)
  }
  return operationFailure(fallback, cause)
}

const timelineErrors = new WeakSet<object>()

/** The timeline already owns the feedback for this submit attempt. */
export function markSessionTimelineError(cause: unknown): object {
  const error = cause && typeof cause === 'object' ? cause : new Error(typeof cause === 'string' ? cause : 'Session submission failed')
  timelineErrors.add(error)
  return error
}

export function isSessionTimelineError(cause: unknown): boolean {
  return Boolean(cause && typeof cause === 'object' && timelineErrors.has(cause))
}
