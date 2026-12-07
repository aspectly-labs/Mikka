import { CodedError } from '@mikka/protocol/coded-error'
import type { UserErrorCode } from '@mikka/protocol/user-error-codes'

/** A validated RPC action's conflict with current state. */
export class RpcConflictError extends CodedError<UserErrorCode> {
  constructor(code: UserErrorCode, cause: unknown) {
    super(code, { cause })
    this.name = 'RpcConflictError'
  }
}
