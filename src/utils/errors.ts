/** The user said no to a question. Not a failure: no error message, and no error in the log. */
export class UserCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserCancelledError";
  }
}
