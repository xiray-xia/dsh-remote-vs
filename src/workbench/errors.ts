/**
 * Error vocabulary shared by the workbench services and the route that serves
 * them.
 *
 * The route family answers HTTP codes, the services answer domain outcomes, and
 * the mapping between them has to live somewhere both can import. `routes.ts`
 * keeps its own `BadRequestError` for the host-facing routes (it is local to
 * that file and its callers are all remote-host operations); these two are the
 * SESSION-domain equivalents, so a caller mistake and a stale lookup stay
 * distinguishable at the status line instead of collapsing into 502.
 */

/**
 * The request itself was wrong (a missing field, an unknown method).
 *
 * `code` is a stable machine string the client may branch on; it is not the
 * same thing as the HTTP status, which is always 400 here.
 */
export class WorkbenchBadRequest extends Error {
  readonly code: string

  constructor(message: string, code = 'bad-request') {
    super(message)
    this.name = 'WorkbenchBadRequest'
    this.code = code
  }
}

/**
 * The request was well-formed but named something that is no longer there.
 *
 * A cross-agent message row rotates out of the log window; a background job
 * settles and leaves the registry. Both are normal endings, so the client keeps
 * what it already renders and shows a hint — collapsing them into a failure
 * would report a transport error for something that simply aged out.
 */
export class WorkbenchNotFound extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkbenchNotFound'
  }
}
