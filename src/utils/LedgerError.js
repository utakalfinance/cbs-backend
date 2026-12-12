export class LedgerError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "LedgerError";
    this.statusCode = statusCode;
  }
}
