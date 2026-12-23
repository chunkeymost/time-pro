const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const JsonStorage = require('./src/storage/JsonStorage');
const MysqlStorage = require('./src/storage/MysqlStorage');
const config = require('./src/config');
const { AuthStore } = require('./src/auth/AuthStore');
const {
  signToken,
  setSessionCookie,
  clearSessionCookie,
  securityHeaders,
  createAuthGuards,
} = require('./src/auth/session');
const { createLoginRateLimiter } = require('./src/auth/rateLimit');

const app = express();
app.disable('x-powered-by');

const storage = process.env.STORAGE === 'mysql'
  ? new MysqlStorage(config.mysql)
  : new JsonStorage(config.dataPath);

const authStore = new AuthStore({
  filePath: config.auth.filePath,
  encryptionKey: config.auth.encryptionKey,
});

const authGuards = createAuthGuards({ authStore, authConfig: config.auth });

const loginLimiter = createLoginRateLimiter({
  maxAttempts: config.auth.login.maxAttempts,
  windowMs: config.auth.login.windowMs,
  blockMs: config.auth.login.blockMs,
});

/* ---------- Global Middleware ---------- */

app.use(securityHeaders);

app.use(cors({
  credentials: true,
  origin(origin, callback) {
    // Request tanpa Origin (curl, same-origin GET) selalu diizinkan.
    if (!origin) return callback(null, true);
    if (config.auth.allowedOrigins.length > 0) {
      return callback(null, config.auth.allowedOrigins.indexOf(origin) !== -1);
    }
    // Default: hanya origin lokal (development).
    const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin);
    return callback(null, isLocal);
  },
}));

app.use(express.json({ limit: '256kb' }));
app.use(authGuards.requireSameOrigin);

/* ---------- Authentication API ---------- */

const LOGIN_MIN_DURATION_MS = 350;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

app.post('/api/auth/login', async (req, res, next) => {
  const startedAt = Date.now();
  const body = req.body || {};
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';

  if (!username || !password) {
    return res.status(400).json({
      error: 'Username dan password wajib diisi.',
      code: 'MISSING_CREDENTIALS',
    });
  }

  const limiterKey = (req.ip || 'unknown') + '|' + username.toLowerCase();
  const limit = loginLimiter.check(limiterKey);
  if (!limit.allowed) {
    res.setHeader('Retry-After', String(limit.retryAfterSeconds));
    return res.status(429).json({
      error:
        'Terlalu banyak percobaan login. Coba lagi dalam ' +
        Math.max(1, Math.ceil(limit.retryAfterSeconds / 60)) +
        ' menit.',
      code: 'TOO_MANY_ATTEMPTS',
      retryAfterSeconds: limit.retryAfterSeconds,
    });
  }

  try {
    const user = await authStore.verifyCredentials(username, password);

    // Samakan durasi respons agar keberadaan username tidak bisa ditebak.
    const elapsed = Date.now() - startedAt;
    if (elapsed < LOGIN_MIN_DURATION_MS) await sleep(LOGIN_MIN_DURATION_MS - elapsed);

    if (!user) {
      loginLimiter.fail(limiterKey);
      return res.status(401).json({
        error: 'Username atau password salah.',
        code: 'INVALID_CREDENTIALS',
      });
    }

    loginLimiter.reset(limiterKey);

    const remember = body.remember === true;
    const ttl = remember ? config.auth.rememberTtlSeconds : config.auth.tokenTtlSeconds;
    const token = signToken(
      { sub: user.id, un: user.username, role: user.role, ver: user.tokenVersion },
      config.auth.secret,
      ttl
    );

    setSessionCookie(res, token, {
      name: config.auth.cookieName,
      maxAge: ttl,
      secure: config.auth.cookieSecure,
    });

    return res.json({
      user: { username: user.username, role: user.role },
      expiresIn: ttl,
    });
  } catch (err) {
    return next(err);
  }
});

app.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(res, {
    name: config.auth.cookieName,
    secure: config.auth.cookieSecure,
  });
  res.json({ success: true });
});

app.get('/api/auth/me', async (req, res, next) => {
  try {
    const user = await authGuards.resolveUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Belum login.', code: 'UNAUTHENTICATED' });
    }
    res.json({ user: { username: user.username, role: user.role } });
  } catch (err) {
    next(err);
  }
});

/* ---------- Page Guard & Static Files ---------- */

app.get('/login', (req, res) => res.redirect(302, '/login.html'));

app.use(authGuards.pageGuard);

app.use(express.static(path.join(__dirname, '..', 'frontend')));

/* ---------- File Upload (Evidence Images) ---------- */

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const multerStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    const name = crypto.randomBytes(12).toString('hex') + ext;
    cb(null, name);
  },
});
const upload = multer({
  storage: multerStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowed.includes(ext)) return cb(new Error('Format file tidak didukung. Gunakan: ' + allowed.join(', ')), false);
    cb(null, true);
  },
});

app.use('/uploads', authGuards.requireAuth, express.static(uploadDir));

/* ---------- Protect remaining API routes ---------- */

app.use('/api', authGuards.requireAuth);

/* ---------- Tasks ---------- */

const CAT_LABELS = {
  desain: 'Desain',
  pengembangan: 'Pengembangan',
  pengujian: 'Pengujian',
  peluncuran: 'Peluncuran',
  lainnya: 'Lainnya',
  research: 'RnD (Research & Development)',
  operasional: 'Operasional',
};

function catLabel(slug) { return CAT_LABELS[slug] || slug; }

app.get('/api/tasks', async (req, res) => {
  try {
    const data = await storage.getAll();
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/tasks/:id', async (req, res) => {
  try {
    const task = await storage.getById(parseInt(req.params.id, 10));
    if (!task) return res.status(404).json({ error: 'Task not found' });
    res.json({ task });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/tasks/:id/changelog', async (req, res) => {
  try {
    const taskId = parseInt(req.params.id, 10);
    const logs = await storage.getTaskLogs(taskId);
    res.json({ logs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/tasks/:id/evidence-changelog', async (req, res) => {
  try {
    const taskId = parseInt(req.params.id, 10);
    const logs = await storage.getEvidenceLogs(taskId);
    res.json({ logs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tasks', async (req, res) => {
  try {
    const { name, start, end, cat, assignee, progress, notes } = req.body;
    if (!name || !start || !end) {
      return res.status(400).json({ error: 'name, start, and end are required' });
    }
    const task = await storage.create({ name, start, end, cat, assignee, progress, notes });
    res.status(201).json({ task });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tasks/:id/duplicate', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const source = await storage.getById(id);
    if (!source) return res.status(404).json({ error: 'Task not found' });

    const copy = await storage.create({
      name: (source.name || '') + ' (Copy)',
      start: source.start,
      end: source.end,
      cat: source.cat,
      assignee: source.assignee,
      progress: source.progress,
      notes: source.notes,
    });

    for (const todo of (source.todos || [])) {
      await storage.addTodo(copy.id, { text: todo.text, done: todo.done, due: todo.due });
    }
    if (source.held) await storage.toggleHold(copy.id);
    await storage.addTaskLog(copy.id, 'Tugas diduplikat dari #' + source.id);

    res.status(201).json({ task: await storage.getById(copy.id) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/tasks/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const oldTask = await storage.getById(id);
    if (!oldTask) return res.status(404).json({ error: 'Task not found' });
    const task = await storage.update(id, req.body);
    if (!task) return res.status(404).json({ error: 'Task not found' });

    if (req.body.start !== undefined && req.body.start !== oldTask.start) {
      await storage.addTaskLog(id, 'Perubahan Start Date dari ' + oldTask.start + ' ke ' + req.body.start);
    }
    if (req.body.end !== undefined && req.body.end !== oldTask.end) {
      await storage.addTaskLog(id, 'Perubahan Due Date dari ' + oldTask.end + ' ke ' + req.body.end);
    }
    if (req.body.cat !== undefined && req.body.cat !== oldTask.cat) {
      await storage.addTaskLog(id, 'Perubahan Kategori dari ' + catLabel(oldTask.cat) + ' ke ' + catLabel(req.body.cat));
    }
    if (req.body.assignee !== undefined && req.body.assignee !== oldTask.assignee) {
      const oldName = oldTask.assignee || '(kosong)';
      const newName = req.body.assignee || '(kosong)';
      await storage.addTaskLog(id, 'Perubahan Penanggung Jawab dari ' + oldName + ' ke ' + newName);
    }
    if (req.body.notes !== undefined && String(req.body.notes ?? '') !== String(oldTask.notes ?? '')) {
      await storage.addTaskLog(
        id,
        'Perubahan Catatan Tugas dari "' + (oldTask.notes || '') + '" ke "' + (req.body.notes || '') + '"',
        req.body.notes
      );
    }

    res.json({ task });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/tasks/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const ok = await storage.delete(id);
    if (!ok) return res.status(404).json({ error: 'Task not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/tasks/:id/hold', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const notes = req.body && req.body.notes !== undefined ? String(req.body.notes).trim() : undefined;
    const result = await storage.toggleHold(id, notes);
    if (!result) return res.status(404).json({ error: 'Task not found' });
    res.json({ held: result.held, heldAt: result.heldAt, notes: result.notes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ---------- Minutes of Meeting ---------- */

// MoM untuk sementara hanya didukung pada penyimpanan JSON.
// MySQL ditangguhkan sampai implementasi dan migration-nya diaktifkan kembali.
function requireJsonMomStorage(req, res, next) {
  if (!(storage instanceof JsonStorage)) {
    return res.status(501).json({
      error: 'Minutes of Meeting sementara hanya tersedia pada penyimpanan JSON.',
    });
  }
  next();
}

app.use('/api/mom', requireJsonMomStorage);

function validateMomBody(body, partial) {
  if (!partial || body.title !== undefined) {
    if (!body.title || !String(body.title).trim()) return 'Judul rapat wajib diisi';
  }
  if (!partial || body.date !== undefined) {
    if (!body.date || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) {
      return 'Tanggal rapat wajib diisi dengan format YYYY-MM-DD';
    }
  }
  for (const field of ['startTime', 'endTime', 'nextMeetingTime']) {
    if (body[field] && !/^\d{2}:\d{2}$/.test(body[field])) {
      return field + ' harus format HH:MM';
    }
  }
  for (const field of ['nextMeetingDate']) {
    if (body[field] && !/^\d{4}-\d{2}-\d{2}$/.test(body[field])) {
      return field + ' harus format YYYY-MM-DD';
    }
  }
  if (body.actionItems !== undefined && !Array.isArray(body.actionItems)) {
    return 'actionItems harus berupa array';
  }
  if (body.attendees !== undefined && !Array.isArray(body.attendees)) {
    return 'attendees harus berupa array';
  }
  return null;
}

app.get('/api/mom', async (req, res) => {
  try {
    const meetings = await storage.getMomMeetings();
    res.json({ meetings });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/mom/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const meeting = await storage.getMomMeetingById(id);
    if (!meeting) return res.status(404).json({ error: 'MoM not found' });
    res.json({ meeting });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/mom', async (req, res) => {
  try {
    const err = validateMomBody(req.body, false);
    if (err) return res.status(400).json({ error: err });
    const meeting = await storage.createMomMeeting(req.body);
    res.status(201).json({ meeting });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/mom/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = await storage.getMomMeetingById(id);
    if (!existing) return res.status(404).json({ error: 'MoM not found' });
    const err = validateMomBody(req.body, true);
    if (err) return res.status(400).json({ error: err });
    const meeting = await storage.updateMomMeeting(id, req.body);
    if (!meeting) return res.status(404).json({ error: 'MoM not found' });
    res.json({ meeting });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/mom/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const ok = await storage.deleteMomMeeting(id);
    if (!ok) return res.status(404).json({ error: 'MoM not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ---------- UAT (Quality Assurance) ---------- */

// UAT mengikuti MoM: sementara hanya didukung pada penyimpanan JSON.
// MySQL ditangguhkan sampai implementasi dan migration-nya diaktifkan kembali.
function requireJsonUatStorage(req, res, next) {
  if (!(storage instanceof JsonStorage)) {
    return res.status(501).json({
      error: 'UAT sementara hanya tersedia pada penyimpanan JSON.',
    });
  }
  next();
}

app.use('/api/uat', requireJsonUatStorage);

const UAT_STATUSES = ['not_started', 'finish', 'in_progress', 'hold', 'reopen', 'passed', 'not_passed'];

function validateUatBody(body, partial) {
  if (!partial || body.title !== undefined) {
    if (!body.title || !String(body.title).trim()) return 'Title UAT wajib diisi';
  }
  if (!partial || body.developer !== undefined) {
    if (!body.developer || !String(body.developer).trim()) return 'Developer wajib diisi';
  }
  if (!partial || body.pic !== undefined) {
    if (!body.pic || !String(body.pic).trim()) return 'PIC UAT wajib diisi';
  }
  if (!partial || body.dueDate !== undefined) {
    if (!body.dueDate || !/^\d{4}-\d{2}-\d{2}$/.test(body.dueDate)) {
      return 'Due Date wajib diisi dengan format YYYY-MM-DD';
    }
  }
  if (body.status !== undefined && !UAT_STATUSES.includes(body.status)) {
    return 'Status harus salah satu dari: ' + UAT_STATUSES.join(', ');
  }
  return null;
}

app.get('/api/uat', async (req, res) => {
  try {
    const uats = await storage.getUats();
    res.json({ uats });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/uat/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const uat = await storage.getUatById(id);
    if (!uat) return res.status(404).json({ error: 'UAT not found' });
    res.json({ uat });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/uat', async (req, res) => {
  try {
    const err = validateUatBody(req.body, false);
    if (err) return res.status(400).json({ error: err });
    const uat = await storage.createUat(req.body);
    res.status(201).json({ uat });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/uat/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = await storage.getUatById(id);
    if (!existing) return res.status(404).json({ error: 'UAT not found' });
    const err = validateUatBody(req.body, true);
    if (err) return res.status(400).json({ error: err });
    const uat = await storage.updateUat(id, req.body);
    if (!uat) return res.status(404).json({ error: 'UAT not found' });
    res.json({ uat });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/uat/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const ok = await storage.deleteUat(id);
    if (!ok) return res.status(404).json({ error: 'UAT not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ---------- UAT test cases (Proses UAT) ---------- */

const UAT_TC_STATUSES = ['Pass', 'Fail', 'Blocked', 'In Progress', 'Not Run', 'N/A'];

function validateUatTestCaseBody(body, partial) {
  if (!partial || body.id !== undefined) {
    if (!body.id || !String(body.id).trim()) return 'ID test case wajib diisi';
  }
  if (!partial || body.module !== undefined) {
    if (!body.module || !String(body.module).trim()) return 'Module wajib diisi';
  }
  if (!partial || body.feature !== undefined) {
    if (!body.feature || !String(body.feature).trim()) return 'Fitur wajib diisi';
  }
  if (!partial || body.scenario !== undefined) {
    if (!body.scenario || !String(body.scenario).trim()) return 'Skenario wajib diisi';
  }
  if (!partial || body.expected !== undefined) {
    if (!body.expected || !String(body.expected).trim()) return 'Expected result wajib diisi';
  }
  if (!partial || body.steps !== undefined) {
    const steps = Array.isArray(body.steps) ? body.steps : [];
    if (!steps.filter(s => String(s || '').trim()).length) return 'Minimal satu langkah';
  }
  if (body.status !== undefined && !UAT_TC_STATUSES.includes(body.status)) {
    return 'Status harus salah satu dari: ' + UAT_TC_STATUSES.join(', ');
  }
  return null;
}

app.get('/api/uat/:id/test-cases', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const uat = await storage.getUatById(id);
    if (!uat) return res.status(404).json({ error: 'UAT not found' });
    const testCases = await storage.getUatTestCases(id);
    res.json({ testCases });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/uat/:id/test-cases', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const uat = await storage.getUatById(id);
    if (!uat) return res.status(404).json({ error: 'UAT not found' });
    const err = validateUatTestCaseBody(req.body, false);
    if (err) return res.status(400).json({ error: err });
    const tcId = String(req.body.id).trim();
    const exists = (uat.testCases || []).some(t => t.id === tcId);
    if (exists) return res.status(409).json({ error: 'ID test case sudah digunakan' });
    const testCase = await storage.createUatTestCase(id, req.body);
    res.status(201).json({ testCase });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/uat/:id/test-cases/:tcId', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const uat = await storage.getUatById(id);
    if (!uat) return res.status(404).json({ error: 'UAT not found' });
    const err = validateUatTestCaseBody(req.body, true);
    if (err) return res.status(400).json({ error: err });
    const testCase = await storage.updateUatTestCase(id, req.params.tcId, req.body);
    if (!testCase) return res.status(404).json({ error: 'Test case not found' });
    res.json({ testCase });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/uat/:id/test-cases/:tcId', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const uat = await storage.getUatById(id);
    if (!uat) return res.status(404).json({ error: 'UAT not found' });
    const ok = await storage.deleteUatTestCase(id, req.params.tcId);
    if (!ok) return res.status(404).json({ error: 'Test case not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ---------- UAT test case bugs ---------- */

function validateUatBugBody(body, partial) {
  if (!partial || body.title !== undefined) {
    if (!body.title || !String(body.title).trim()) return 'Judul bug wajib diisi';
  }
  if (body.severity !== undefined && body.severity !== '' &&
      !['Critical', 'Major', 'Minor', 'Trivial'].includes(body.severity)) {
    return 'Severity harus salah satu dari: Critical, Major, Minor, Trivial';
  }
  if (body.date !== undefined && body.date !== '' &&
      !/^\d{4}-\d{2}-\d{2}$/.test(String(body.date))) {
    return 'Tanggal harus format YYYY-MM-DD';
  }
  return null;
}

app.get('/api/uat/:id/test-cases/:tcId/bugs', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const uat = await storage.getUatById(id);
    if (!uat) return res.status(404).json({ error: 'UAT not found' });
    const tc = (uat.testCases || []).find(t => t.id === req.params.tcId);
    if (!tc) return res.status(404).json({ error: 'Test case not found' });
    const bugs = await storage.getUatTestCaseBugs(id, req.params.tcId);
    res.json({ bugs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/uat/:id/test-cases/:tcId/bugs', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const uat = await storage.getUatById(id);
    if (!uat) return res.status(404).json({ error: 'UAT not found' });
    const tc = (uat.testCases || []).find(t => t.id === req.params.tcId);
    if (!tc) return res.status(404).json({ error: 'Test case not found' });
    const err = validateUatBugBody(req.body, false);
    if (err) return res.status(400).json({ error: err });
    const bug = await storage.createUatTestCaseBug(id, req.params.tcId, req.body);
    res.status(201).json({ bug });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/uat/:id/test-cases/:tcId/bugs/:bugId', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const uat = await storage.getUatById(id);
    if (!uat) return res.status(404).json({ error: 'UAT not found' });
    const err = validateUatBugBody(req.body, true);
    if (err) return res.status(400).json({ error: err });
    const bug = await storage.updateUatTestCaseBug(id, req.params.tcId, req.params.bugId, req.body);
    if (!bug) return res.status(404).json({ error: 'Bug not found' });
    res.json({ bug });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/uat/:id/test-cases/:tcId/bugs/:bugId', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const uat = await storage.getUatById(id);
    if (!uat) return res.status(404).json({ error: 'UAT not found' });
    const ok = await storage.deleteUatTestCaseBug(id, req.params.tcId, req.params.bugId);
    if (!ok) return res.status(404).json({ error: 'Bug not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ---------- Backup ---------- */

function copyIfExist(src, dest) {
  try {
    if (fs.existsSync(src)) fs.copyFileSync(src, dest);
  } catch (_) {}
}

app.post('/api/backup', async (req, res) => {
  const dataDir = path.dirname(config.dataPath);
  const backupDir = path.join(dataDir, 'backup');
  if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
  const now = new Date();
  const y = now.getFullYear();
  const M = String(now.getMonth()+1).padStart(2,'0');
  const d = String(now.getDate()).padStart(2,'0');
  const h = String(now.getHours()).padStart(2,'0');
  const m = String(now.getMinutes()).padStart(2,'0');
  const s = String(now.getSeconds()).padStart(2,'0');
  const timestamp = `${y}${M}${d}-${h}${m}${s}`;

  const taskFile = `task-${timestamp}.json`;
  const taskLogFile = `task-changelog-${timestamp}.json`;
  const evidenceLogFile = `evidence-changelog-${timestamp}.json`;
  const restoreLogFile = `restore-log-${timestamp}.json`;

  try {
    // Baca tasks.json dan encode gambar evidence ke base64
    const srcData = JSON.parse(fs.readFileSync(config.dataPath, 'utf-8'));
    for (const task of srcData.tasks || []) {
      for (const ev of task.evidences || []) {
        if (ev.type === 'image' && ev.link) {
          const imgPath = path.join(__dirname, ev.link);
          if (fs.existsSync(imgPath)) {
            const imgBuffer = fs.readFileSync(imgPath);
            const ext = path.extname(ev.link).slice(1).toLowerCase();
            ev._imageData = `data:image/${ext};base64,` + imgBuffer.toString('base64');
          }
        }
      }
    }
    // Sertakan data Minutes of Meeting ke file backup agar ikut tersimpan
    const momPath = path.join(dataDir, 'mom.json');
    if (fs.existsSync(momPath)) {
      try {
        srcData.mom = JSON.parse(fs.readFileSync(momPath, 'utf-8'));
      } catch (_) {}
    }
    // Sertakan data UAT ke file backup agar ikut tersimpan
    const uatPath = path.join(dataDir, 'uat.json');
    if (fs.existsSync(uatPath)) {
      try {
        srcData.uat = JSON.parse(fs.readFileSync(uatPath, 'utf-8'));
      } catch (_) {}
    }
    fs.writeFileSync(path.join(backupDir, taskFile), JSON.stringify(srcData, null, 2), 'utf-8');

    copyIfExist(path.join(dataDir, 'task-changelog.json'), path.join(backupDir, taskLogFile));
    copyIfExist(path.join(dataDir, 'evidence-changelog.json'), path.join(backupDir, evidenceLogFile));
    copyIfExist(path.join(dataDir, 'restore-log.json'), path.join(backupDir, restoreLogFile));
    await storage.addRestoreLog('BackedUp', taskFile);
    res.json({ success: true, file: taskFile, logs: [taskLogFile, evidenceLogFile, restoreLogFile] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ---------- Backups ---------- */

app.get('/api/backups', async (req, res) => {
  const backupDir = path.join(path.dirname(config.dataPath), 'backup');
  try {
    const files = fs.readdirSync(backupDir)
      .filter(f => /^(task|task-changelog|evidence-changelog|restore-log)-\d{8}-\d{6}\.json$/.test(f))
      .map(f => {
        const stat = fs.statSync(path.join(backupDir, f));
        const match = f.match(/^(.+)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.json$/);
        const date = match ? `${match[2]}-${match[3]}-${match[4]} ${match[5]}:${match[6]}:${match[7]}` : '';
        const type = match ? match[1] : 'unknown';
        return { filename: f, type, date, size: stat.size };
      })
      .sort((a, b) => b.date.localeCompare(a.date));
    res.json({ backups: files });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/restore-log', async (req, res) => {
  try {
    const log = await storage.getRestoreLogs();
    res.json({ restoreLog: log });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/restore', async (req, res) => {
  const { filename } = req.body;
  if (!filename) return res.status(400).json({ error: 'filename is required' });
  const dataDir = path.dirname(config.dataPath);
  const backupDir = path.join(dataDir, 'backup');
  const srcPath = path.join(backupDir, filename);
  const destPath = config.dataPath;
  try {
    if (!fs.existsSync(srcPath)) {
      await storage.addRestoreLog('Failed', filename);
      return res.status(404).json({ error: 'File not found' });
    }
    const srcData = JSON.parse(fs.readFileSync(srcPath, 'utf-8'));
    if (!srcData.tasks || !Array.isArray(srcData.tasks)) {
      await storage.addRestoreLog('Failed', filename);
      return res.status(400).json({ error: 'Invalid backup file: no tasks array' });
    }

    // Decode gambar dari base64 ke file uploads
    const uploadsDir = path.join(__dirname, 'uploads');
    if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
    let imageCount = 0;
    for (const task of srcData.tasks || []) {
      for (const ev of task.evidences || []) {
        if (ev.type === 'image' && ev._imageData) {
          const match = ev._imageData.match(/^data:image\/(.+);base64,(.+)$/);
          if (match) {
            const ext = match[1];
            const base64Data = match[2];
            const imgFilename = path.basename(ev.link || `img-${ev.id}.${ext}`);
            const imgPath = path.join(uploadsDir, imgFilename);
            fs.writeFileSync(imgPath, Buffer.from(base64Data, 'base64'));
            ev.link = 'uploads/' + imgFilename;
            imageCount++;
          }
          delete ev._imageData;
        }
      }
    }

    const currentData = JSON.parse(fs.readFileSync(destPath, 'utf-8'));
    currentData.tasks = srcData.tasks;
    currentData.nextId = srcData.nextId || srcData.tasks.length + 1;
    currentData.nextTodoId = srcData.nextTodoId || 1;
    currentData.nextEvidenceId = srcData.nextEvidenceId || 1;
    currentData.metadata.updatedAt = new Date().toISOString();
    fs.writeFileSync(destPath, JSON.stringify(currentData, null, 2), 'utf-8');

    // Restore data Minutes of Meeting bila tersedia di file backup
    let momRestored = false;
    if (srcData.mom && Array.isArray(srcData.mom.meetings)) {
      fs.writeFileSync(path.join(dataDir, 'mom.json'), JSON.stringify(srcData.mom, null, 2), 'utf-8');
      momRestored = true;
    }

    // Restore data UAT bila tersedia di file backup
    let uatRestored = false;
    if (srcData.uat && Array.isArray(srcData.uat.uats)) {
      fs.writeFileSync(path.join(dataDir, 'uat.json'), JSON.stringify(srcData.uat, null, 2), 'utf-8');
      uatRestored = true;
    }

    // Restore log history files dari backup
    const timestamp = filename.replace(/^task-/, '').replace(/\.json$/, '');
    const logFiles = [
      { backup: `task-changelog-${timestamp}.json`, target: 'task-changelog.json' },
      { backup: `evidence-changelog-${timestamp}.json`, target: 'evidence-changelog.json' },
      { backup: `restore-log-${timestamp}.json`, target: 'restore-log.json' },
    ];
    for (const lf of logFiles) {
      const src = path.join(backupDir, lf.backup);
      const dest = path.join(dataDir, lf.target);
      if (fs.existsSync(src)) fs.copyFileSync(src, dest);
    }

    const restoredFiles = [filename];
    for (const lf of logFiles) {
      const src = path.join(backupDir, lf.backup);
      if (fs.existsSync(src)) restoredFiles.push(lf.backup);
    }
    for (const f of restoredFiles) {
      await storage.addRestoreLog('Restored', f);
    }
    res.json({ success: true, taskCount: srcData.tasks.length, imageCount, momRestored, uatRestored });
  } catch (err) {
    await storage.addRestoreLog('Failed', filename);
    res.status(500).json({ error: err.message });
  }
});

/* ---------- Todos ---------- */

app.post('/api/tasks/:id/todos', async (req, res) => {
  try {
    const taskId = parseInt(req.params.id, 10);
    const { text, due } = req.body;
    if (!text) return res.status(400).json({ error: 'text is required' });
    const todo = await storage.addTodo(taskId, { text, due: due || null });
    if (!todo) return res.status(404).json({ error: 'Task not found' });
    await storage.addTaskLog(taskId, 'Menambahkan Sub Task: "' + text + '"');
    res.status(201).json({ todo });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/tasks/:id/todos/:todoId', async (req, res) => {
  try {
    const taskId = parseInt(req.params.id, 10);
    const todoId = parseInt(req.params.todoId, 10);
    const task = await storage.getById(taskId);
    const oldTodo = task?.todos?.find(t => t.id === todoId);
    const todo = await storage.updateTodo(taskId, todoId, req.body);
    if (!todo) return res.status(404).json({ error: 'Task or Todo not found' });

    if (oldTodo) {
      const label = '"' + oldTodo.text + '"';
      if (req.body.text !== undefined && req.body.text !== oldTodo.text) {
        await storage.addTaskLog(taskId, 'Perubahan Sub Task ' + label + ' ke "' + req.body.text + '"');
      }
      if (req.body.due !== undefined && req.body.due !== oldTodo.due) {
        const oldDue = oldTodo.due || '(kosong)';
        const newDue = req.body.due || '(kosong)';
        await storage.addTaskLog(taskId, 'Perubahan Due Date Sub Task ' + label + ' dari ' + oldDue + ' ke ' + newDue);
      }
      if (req.body.done !== undefined && req.body.done !== oldTodo.done) {
        const status = req.body.done ? 'ditandai selesai' : 'ditandai belum selesai';
        await storage.addTaskLog(taskId, 'Sub Task ' + label + ' ' + status);
      }
    }

    res.json({ todo });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/tasks/:id/todos/:todoId', async (req, res) => {
  try {
    const taskId = parseInt(req.params.id, 10);
    const todoId = parseInt(req.params.todoId, 10);
    const task = await storage.getById(taskId);
    const oldTodo = task?.todos?.find(t => t.id === todoId);
    const ok = await storage.deleteTodo(taskId, todoId);
    if (!ok) return res.status(404).json({ error: 'Task or Todo not found' });
    if (oldTodo) {
      await storage.addTaskLog(taskId, 'Menghapus Sub Task: "' + oldTodo.text + '"');
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ---------- Evidences ---------- */

app.post('/api/tasks/:id/evidences', async (req, res) => {
  try {
    const taskId = parseInt(req.params.id, 10);
    const { type, link, keterangan } = req.body;
    const evType = type || 'link';
    if (!['link', 'text'].includes(evType)) return res.status(400).json({ error: 'type must be link or text' });
    const ev = await storage.addEvidence(taskId, { type: evType, link: link || '', keterangan: keterangan || '' });
    if (!ev) return res.status(404).json({ error: 'Task not found' });
    const desc = keterangan || link || '';
    await storage.addEvidenceLog(taskId, ev.id, 'Menambahkan evidence ' + evType + ': ' + desc.substring(0, 80));
    res.status(201).json({ evidence: ev });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/tasks/:id/evidences/:evId', async (req, res) => {
  try {
    const taskId = parseInt(req.params.id, 10);
    const evId = parseInt(req.params.evId, 10);
    const oldTask = await storage.getById(taskId);
    const oldEv = oldTask?.evidences?.find(e => e.id === evId);
    const ev = await storage.updateEvidence(taskId, evId, req.body);
    if (!ev) return res.status(404).json({ error: 'Task or Evidence not found' });
    if (oldEv) {
      const changes = [];
      if (req.body.link !== undefined && req.body.link !== oldEv.link) changes.push('link');
      if (req.body.keterangan !== undefined && req.body.keterangan !== oldEv.keterangan) changes.push('keterangan');
      if (req.body.type !== undefined && req.body.type !== oldEv.type) changes.push('tipe');
      if (changes.length > 0) {
        await storage.addEvidenceLog(taskId, evId, 'Mengubah evidence (ID: ' + evId + '): ' + changes.join(', '));
      }
    }
    res.json({ evidence: ev });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tasks/:id/evidences/image', (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      const message = err.message === 'Format file tidak didukung. Gunakan: .jpg, .jpeg, .png, .gif, .webp, .bmp, .svg'
        ? err.message : 'Gagal upload gambar: ' + err.message;
      return res.status(400).json({ error: message });
    }
    next();
  });
}, async (req, res) => {
  try {
    const taskId = parseInt(req.params.id, 10);
    if (!req.file) return res.status(400).json({ error: 'File gambar harus diisi.' });
    const keterangan = req.body.keterangan || '';
    const ev = await storage.addEvidence(taskId, { type: 'image', link: 'uploads/' + req.file.filename, keterangan });
    if (!ev) return res.status(404).json({ error: 'Task not found' });
    await storage.addEvidenceLog(taskId, ev.id, 'Menambahkan evidence gambar: ' + (keterangan || 'tanpa keterangan').substring(0, 80));
    res.status(201).json({ evidence: ev });
  } catch (err) {
    res.status(400).json({ error: 'Gagal upload gambar: ' + err.message });
  }
});

app.delete('/api/tasks/:id/evidences/:evId', async (req, res) => {
  try {
    const taskId = parseInt(req.params.id, 10);
    const evId = parseInt(req.params.evId, 10);
    const task = await storage.getById(taskId);
    const ev = task?.evidences?.find(e => e.id === evId);
    const ok = await storage.deleteEvidence(taskId, evId);
    if (!ok) return res.status(404).json({ error: 'Task or Evidence not found' });
    if (ev) {
      const desc = ev.type === 'image' ? 'gambar' : (ev.link || ev.keterangan || '');
      await storage.addEvidenceLog(taskId, evId, 'Menghapus evidence (ID: ' + evId + '): ' + desc.substring(0, 60));
      if (ev.type === 'image' && ev.link) {
        const filePath = path.join(__dirname, ev.link);
        fs.unlink(filePath, () => {});
      }
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ---------- Holidays ---------- */

app.get('/api/holidays', async (req, res) => {
  try {
    const holidays = await storage.getHolidays();
    res.json({ holidays });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function validateHolidayBody(body) {
  if (!body.start || !/^\d{4}-\d{2}-\d{2}$/.test(body.start)) {
    return 'start (YYYY-MM-DD) wajib diisi';
  }
  const end = body.end || body.start;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    return 'end harus format YYYY-MM-DD';
  }
  if (end < body.start) {
    return 'end tidak boleh lebih awal dari start';
  }
  if (!body.keterangan || !body.keterangan.trim()) {
    return 'keterangan wajib diisi';
  }
  return null;
}

app.post('/api/holidays', async (req, res) => {
  try {
    const err = validateHolidayBody(req.body);
    if (err) return res.status(400).json({ error: err });
    const holiday = await storage.createHoliday({
      start: req.body.start,
      end: req.body.end || req.body.start,
      keterangan: req.body.keterangan.trim(),
    });
    res.status(201).json({ holiday });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/holidays/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = (await storage.getHolidays()).find(h => h.id === id);
    if (!existing) return res.status(404).json({ error: 'Holiday not found' });
    const merged = {
      start: req.body.start !== undefined ? req.body.start : existing.start,
      end: req.body.end !== undefined ? req.body.end : existing.end,
      keterangan: req.body.keterangan !== undefined ? req.body.keterangan : existing.keterangan,
    };
    const err = validateHolidayBody(merged);
    if (err) return res.status(400).json({ error: err });
    const holiday = await storage.updateHoliday(id, {
      start: req.body.start,
      end: req.body.end !== undefined ? req.body.end : undefined,
      keterangan: req.body.keterangan !== undefined ? req.body.keterangan.trim() : undefined,
    });
    res.json({ holiday });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/holidays/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const ok = await storage.deleteHoliday(id);
    if (!ok) return res.status(404).json({ error: 'Holiday not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ---------- Daily Tasks ---------- */

app.get('/api/daily-tasks', async (req, res) => {
  try {
    if (typeof storage.ensureDailyRollover === 'function') storage.ensureDailyRollover();
    const dailyTasks = await storage.getDailyTasks();
    res.json({ dailyTasks });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/daily-tasks/history', async (req, res) => {
  try {
    const history = typeof storage.getDailyTaskHistory === 'function'
      ? await storage.getDailyTaskHistory()
      : [];
    res.json({ history });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/daily-tasks', async (req, res) => {
  try {
    const { taskId, taskName, status, date } = req.body;
    if (!taskName) return res.status(400).json({ error: 'taskName is required' });
    const dt = await storage.createDailyTask({ taskId, taskName, status: status || 'not_start', date });
    res.status(201).json({ dailyTask: dt });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/daily-tasks/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const dt = await storage.updateDailyTask(id, req.body);
    if (!dt) return res.status(404).json({ error: 'Daily task not found' });
    res.json({ dailyTask: dt });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/daily-tasks/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const ok = await storage.deleteDailyTask(id);
    if (!ok) return res.status(404).json({ error: 'Daily task not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ---------- General Tasks ---------- */

// Task General sementara hanya didukung pada penyimpanan JSON,
// mengikuti pola yang sama dengan Minutes of Meeting.
function requireJsonGeneralStorage(req, res, next) {
  if (typeof storage.getGeneralTasks !== 'function') {
    return res.status(501).json({
      error: 'Task General sementara hanya tersedia pada penyimpanan JSON.',
    });
  }
  next();
}

app.use('/api/general-tasks', requireJsonGeneralStorage);

app.get('/api/general-tasks', async (req, res) => {
  try {
    const generalTasks = await storage.getGeneralTasks();
    res.json({ generalTasks });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/general-tasks', async (req, res) => {
  try {
    const text = String((req.body && req.body.text) || '').trim();
    if (!text) return res.status(400).json({ error: 'text is required' });
    const generalTask = await storage.createGeneralTask({ text });
    res.status(201).json({ generalTask });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/general-tasks/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const text = String((req.body && req.body.text) || '').trim();
    if (!text) return res.status(400).json({ error: 'text is required' });
    const generalTask = await storage.updateGeneralTask(id, { text });
    if (!generalTask) return res.status(404).json({ error: 'General task not found' });
    res.json({ generalTask });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/general-tasks/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const ok = await storage.deleteGeneralTask(id);
    if (!ok) return res.status(404).json({ error: 'General task not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/general-tasks/:id/convert', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const generalTasks = await storage.getGeneralTasks();
    const generalTask = generalTasks.find(t => t.id === id);
    if (!generalTask) return res.status(404).json({ error: 'General task not found' });

    const body = req.body || {};

    if (body.target === 'main') {
      const start = String(body.start || '');
      const end = String(body.end || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
        return res.status(400).json({ error: 'start dan end wajib diisi dengan format YYYY-MM-DD' });
      }
      if (end < start) {
        return res.status(400).json({ error: 'Tanggal selesai harus setelah tanggal mulai' });
      }

      const cat = body.cat || 'lainnya';
      const assignee = String(body.assignee || '').trim();
      const task = await storage.create({
        name: generalTask.text,
        start,
        end,
        cat,
        assignee,
        progress: 0,
        notes: '',
      });
      await storage.addTaskLog(task.id, 'Dibuat dari Task General: "' + generalTask.text + '"');
      await storage.deleteGeneralTask(id);

      return res.status(201).json({ success: true, targetType: 'main', task });
    }

    if (body.target === 'subtask') {
      const taskId = parseInt(body.taskId, 10);
      if (!Number.isFinite(taskId)) {
        return res.status(400).json({ error: 'taskId wajib diisi' });
      }
      const parent = await storage.getById(taskId);
      if (!parent) return res.status(404).json({ error: 'Task not found' });

      const todo = await storage.addTodo(taskId, { text: generalTask.text, due: null });
      if (!todo) return res.status(404).json({ error: 'Task not found' });
      await storage.addTaskLog(taskId, 'Menambahkan Sub Task dari Task General: "' + generalTask.text + '"');

      const updated = await storage.getById(taskId);
      const todos = (updated && updated.todos) || [];
      if (todos.length > 0) {
        const done = todos.filter(td => td.done).length;
        await storage.update(taskId, { progress: Math.round((done / todos.length) * 100) });
      }
      await storage.deleteGeneralTask(id);

      return res.status(201).json({
        success: true,
        targetType: 'subtask',
        task: await storage.getById(taskId),
        todo,
      });
    }

    return res.status(400).json({ error: 'target must be "main" or "subtask"' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ---------- Metadata ---------- */

app.get('/api/metadata', async (req, res) => {
  try {
    const metadata = await storage.getMetadata();
    res.json({ metadata });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/metadata', async (req, res) => {
  try {
    const { title } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'title is required' });
    }
    const metadata = await storage.updateMetadata({ title: title.trim() });
    res.json({ metadata });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ---------- Sync stub ---------- */

app.post('/api/sync/commit', (req, res) => {
  res.json({ message: 'Sync akan tersedia di Phase 2 setelah integrasi MySQL.' });
});

/* ---------- Error handler ---------- */

app.use((err, req, res, next) => {
  console.error('[server]', err.message);
  if (res.headersSent) return next(err);
  const status = err.status && Number.isFinite(err.status) ? err.status : 500;
  res.status(status).json({ error: err.message || 'Internal server error' });
});

/* ---------- Start ---------- */

const PORT = config.port;

async function startServer() {
  await authStore.init();
  const accountCount = await authStore.count();
  console.log(`[auth] ${accountCount} akun terdaftar di ${config.auth.filePath}`);
  if (accountCount === 0) {
    console.warn('[auth] Belum ada akun. Buat akun dengan: npm run auth:create -- <username> --role superadmin');
  }

  app.listen(PORT, () => {
    console.log(`Time Pro API running at http://localhost:${PORT}`);

    // Daily task day-rollover: snapshot closing day into history, reset active list
    if (typeof storage.ensureDailyRollover === 'function') {
      try { storage.ensureDailyRollover(); } catch (err) { console.error('Daily rollover (start) failed:', err.message); }
      setInterval(() => {
        try { storage.ensureDailyRollover(); } catch (err) { console.error('Daily rollover (interval) failed:', err.message); }
      }, 60000);
    }
  });
}

startServer().catch((err) => {
  console.error('[auth] Gagal inisialisasi autentikasi:', err.message);
  process.exit(1);
});
