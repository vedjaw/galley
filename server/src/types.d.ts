import type { User } from './auth.ts';

declare global {
  namespace Express {
    interface Request {
      user?: User;
    }
  }
}

export {};
