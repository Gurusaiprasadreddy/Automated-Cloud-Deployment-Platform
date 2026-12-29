import jwt from 'jsonwebtoken';
import { User } from '../models/index.js';
import { HttpError } from './errors.js';

const COOKIE = 'deployhub_session';
const LIFETIME_MS = 12 * 60 * 60 * 1000;

// httpOnly keeps the token away from page scripts; SameSite=Strict blocks cross-site requests.
const cookieOptions = (config) => ({
  httpOnly: true,
  sameSite: 'strict',
  secure: config.NODE_ENV === 'production',
  path: '/api',
});

export function startSession(res, user, config) {
  const token = jwt.sign({}, config.JWT_SECRET, { subject: String(user._id), expiresIn: LIFETIME_MS / 1000, algorithm: 'HS256' });
  res.cookie(COOKIE, token, { ...cookieOptions(config), maxAge: LIFETIME_MS });
}

export const endSession = (res, config) => res.clearCookie(COOKIE, cookieOptions(config));

export const requireAuth = (config) => async (req, res, next) => {
  let userId;
  try {
    userId = jwt.verify(req.cookies[COOKIE], config.JWT_SECRET, { algorithms: ['HS256'] }).sub;
  } catch {
    throw new HttpError(401, 'Please sign in');
  }
  req.user = await User.findById(userId);
  if (!req.user) throw new HttpError(401, 'Please sign in');
  next();
};
