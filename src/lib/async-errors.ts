import { createRequire } from "node:module";
import type { NextFunction, Request, Response } from "express";

/**
 * Express 4 ignores the promise an async route returns, so an error in one (a malformed id, a lost database) would
 * stop the whole server. This passes such errors to the error handler instead, for every route.
 */
const Layer = createRequire(import.meta.url)("express/lib/router/layer.js");

Layer.prototype.handle_request = function handle(req: Request, res: Response, next: NextFunction) {
  const fn = this.handle;
  if (fn.length > 3) return next();
  try {
    const result = fn(req, res, next);
    if (typeof result?.catch === "function") result.catch((e: unknown) => next(e ?? new Error("Request failed")));
  } catch (e) {
    next(e);
  }
};
