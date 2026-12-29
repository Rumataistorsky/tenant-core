export class AppError extends Error {
  constructor(status, code, message) {
    super(message);
    this.statusCode = status;
    this.code = code;
  }
}
// The same answer for "does not exist" and "belongs to another club", so nobody can tell them apart.
export const notFound = (what) => new AppError(404, 'not_found', `${what} not found`);
export const conflict = (code, message) => new AppError(409, code, message);
