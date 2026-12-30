import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { endSession, requireAuth, startSession } from '../middleware/auth.js';
import { HttpError, parse } from '../middleware/errors.js';
import { User } from '../models/index.js';

const HASH_ROUNDS = 12;
const email = z.string().trim().toLowerCase().pipe(z.email());
const registerSchema = z.object({
  name: z.string().trim().min(1).max(80),
  email,
  // bcrypt ignores everything after 72 bytes, so longer passwords are refused.
  password: z.string().min(10, 'Use at least 10 characters')
    .refine((p) => Buffer.byteLength(p) <= 72, 'Use at most 72 bytes'),
});
const loginSchema = z.object({ email, password: z.string().min(1).max(200) });

const publicUser = (u) => ({ id: u._id, name: u.name, email: u.email });

export function authRoutes({ config, engine, authLimit }) {
  const router = Router();
  const limiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: authLimit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many attempts. Try again in 15 minutes.' },
  });
  // Compared against when the email is unknown, so response time does not reveal accounts.
  const dummyHash = bcrypt.hash('no such account', HASH_ROUNDS);

  router.post('/register', limiter, async (req, res) => {
    const { name, email, password } = parse(registerSchema, req.body);
    // Outside the simulator, an account can run code on this computer or on AWS, so strangers must not sign up.
    if (engine.driver.name !== 'simulated' && await User.exists({})) {
      throw new HttpError(403, 'Registration is closed, because DeployHub already has an owner');
    }
    try {
      const user = await User.create({ name, email, passwordHash: await bcrypt.hash(password, HASH_ROUNDS) });
      startSession(res, user, config);
      res.status(201).json({ user: publicUser(user) });
    } catch (err) {
      if (err.code === 11000) throw new HttpError(409, 'An account with this email already exists');
      throw err;
    }
  });

  router.post('/login', limiter, async (req, res) => {
    const { email, password } = parse(loginSchema, req.body);
    const user = await User.findOne({ email }).select('+passwordHash');
    const matches = await bcrypt.compare(password, user?.passwordHash ?? await dummyHash);
    if (!user || !matches) throw new HttpError(401, 'Email or password is incorrect');
    startSession(res, user, config);
    res.json({ user: publicUser(user) });
  });

  router.post('/logout', (req, res) => {
    endSession(res, config);
    res.status(204).end();
  });

  router.get('/me', requireAuth(config), (req, res) => res.json({ user: publicUser(req.user) }));

  return router;
}
