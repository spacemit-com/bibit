import i18n from '@/i18n/setup'
import { getRuntimeErrorCode, runtimeErrorSummary } from './runtime-contract'

const operationFailureMarker = Symbol('operationFailure')

/** Store only this descriptor in display state so language changes retranslate it. */
export type OperationFailure = {
  readonly [operationFailureMarker]: true
  fallback: string
  code?: ReturnType<typeof getRuntimeErrorCode>
}

export function isOperationFailure(value: unknown): value is OperationFailure {
  return typeof value === 'object' && value !== null && operationFailureMarker in value
}

/** Tag copy originating in BiBit, not arbitrary errors from the bridge. */
export class LocalizedOperationError extends Error {
  constructor(readonly translationKey: string) { super(i18n.t(translationKey)) }
}

export function operationFailure(fallback: string, cause?: unknown): OperationFailure {
  return cause instanceof LocalizedOperationError
    ? { [operationFailureMarker]: true, fallback: cause.translationKey }
    : { [operationFailureMarker]: true, fallback, code: getRuntimeErrorCode(cause) }
}

export function failureSummary(failure: OperationFailure): string {
  return failure.code ? runtimeErrorSummary(failure.code) : i18n.t(failure.fallback)
}
