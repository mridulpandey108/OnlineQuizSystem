// backend.js — HTTP VERSION (WORKING)

const express = require('express');
const mysql = require('mysql2/promise');
const path = require('path');

const CONFIG = {
  DB_HOST: 'localhost',
  DB_USER: 'root',
  DB_PASS: 'Ramram@108',
  DB_NAME: 'quiz_portal',
  PORT: 4000
};

const SUBJECTS = ['Maths', 'English', 'Science', 'C++', 'GK'];
const TEST_MAP = { small: 10, medium: 20, high: 30, full: 40 };

const app = express();
app.use(express.json());

// Serve frontend
app.use(express.static(__dirname));
app.get('/', (_req, res) =>
  res.sendFile(path.join(__dirname, 'frontend.html'))
);

// Logger + health
app.use((req, _res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

app.get('/api/health', (_req, res) => res.json({ ok: true }));

// ===== Utils =====
function normalizeDOB(input) {
  const s = String(input ?? '').replace(/\D/g, '');
  if (s.length !== 8) throw new Error('DOB must be exactly 8 digits (DDMMYYYY).');
  const dd = +s.slice(0, 2), mm = +s.slice(2, 4);
  if (!(dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12)) {
    throw new Error('DOB format invalid (DDMMYYYY).');
  }
  return { num: parseInt(s, 10), str8: s };
}

let pool;

async function uniqueUsername(base) {
  const conn = await pool.getConnection();
  try {
    const like = `${base}%`;

    const [rows] = await conn.query(
      'SELECT username FROM users WHERE username = ? OR username LIKE ?',
      [base, like]
    );

    let baseUsed = false;
    const usedNums = new Set();

    for (const r of rows) {
      if (r.username === base) {
        baseUsed = true;
        continue;
      }
      const m = r.username.match(new RegExp(`^${base}(\\d+)$`));
      if (m) usedNums.add(parseInt(m[1], 10));
    }

    if (!baseUsed) return base;
    let n = 1;
    while (usedNums.has(n)) n++;
    return base + n;
  } finally {
    conn.release();
  }
}

// ===== API ROUTES =====

// Register
app.post('/api/register', async (req, res) => {
  try {
    const { firstName, middleName = null, lastName = null, dob } = req.body ?? {};
    if (!firstName || !dob)
      return res.status(400).json({ error: 'firstName and dob required' });

    const { num, str8 } = normalizeDOB(dob);
    const username = await uniqueUsername(String(firstName).trim());

    const [result] = await pool.query(
      'INSERT INTO users (first_name, middle_name, last_name, username, dob, pwd) VALUES (?,?,?,?,?,?)',
      [firstName, middleName, lastName, username, num, num]
    );

    res.json({
      message: 'Registered',
      user: { id: result.insertId, username, dob_display: str8 }
    });
  } catch (e) {
    console.error('REGISTER failed:', e);
    res.status(400).json({ error: e.message || 'Registration failed' });
  }
});

// Login
app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body ?? {};
    if (!username || !password)
      return res.status(400).json({ error: 'username and password required' });

    const { num } = normalizeDOB(password);

    const [rows] = await pool.query(
      "SELECT id, username, LPAD(dob,8,'0') AS dob_display FROM users WHERE username=? AND pwd=?",
      [username, num]
    );

    if (rows.length === 0)
      return res.status(401).json({ error: 'Invalid credentials' });

    res.json({ message: 'Logged in', user: rows[0] });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Login failed' });
  }
});

// Questions
app.get('/api/questions', async (req, res) => {
  try {
    const { type } = req.query;
    if (!TEST_MAP[type])
      return res.status(400).json({ error: 'type must be small|medium|high|full' });

    const per = TEST_MAP[type];
    const conn = await pool.getConnection();

    try {
      let all = [];
      for (const subj of SUBJECTS) {
        const [rows] = await conn.query(
          `SELECT id, subject, question, option_a, option_b, option_c, option_d
           FROM questions WHERE subject=? ORDER BY RAND() LIMIT ?`,
          [subj, per]
        );
        all = all.concat(rows);
      }
      all.sort(() => Math.random() - 0.5);
      res.json({ type, total: all.length, questions: all });
    } finally {
      conn.release();
    }
  } catch (e) {
    console.error('QUESTIONS failed:', e);
    res.status(500).json({ error: 'Could not fetch questions' });
  }
});

// Submit
app.post('/api/submit', async (req, res) => {
  try {
    const { userId, testType, answers } = req.body ?? {};
    if (!userId || !TEST_MAP[testType] || !Array.isArray(answers))
      return res.status(400).json({ error: 'userId, testType, answers[] required' });

    const qIds = answers.map(a => a.questionId);
    const totalPossible = TEST_MAP[testType] * SUBJECTS.length;

    const [rows] = await pool.query(
      'SELECT id, correct FROM questions WHERE id IN (?)',
      [qIds]
    );

    const map = new Map(rows.map(r => [r.id, r.correct]));

    let correct = 0;
    for (const a of answers) {
      const right = map.get(a.questionId);
      if (right && String(right).toUpperCase() === String(a.choice).toUpperCase())
        correct++;
    }

    const wrong = totalPossible - correct;
    const percentage = +(correct * 100 / totalPossible).toFixed(2);

    const [ins] = await pool.query(
      'INSERT INTO results (user_id, test_type, total, correct, wrong, percentage) VALUES (?,?,?,?,?,?)',
      [userId, testType, totalPossible, correct, wrong, percentage]
    );

    res.json({
      message: 'Result stored',
      result: {
        id: ins.insertId,
        userId,
        testType,
        total: totalPossible,
        correct,
        wrong,
        percentage
      }
    });
  } catch (e) {
    console.error('SUBMIT failed:', e);
    res.status(500).json({ error: 'Submit failed' });
  }
});

// Results
app.get('/api/results', async (_req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT r.id, u.username, r.test_type, r.total,
             r.correct, r.wrong, r.percentage, r.created_at
      FROM results r JOIN users u ON u.id = r.user_id
      ORDER BY r.id
    `);
    res.json({ ok: true, results: rows });
  } catch (e) {
    console.error('RESULTS failed:', e);
    res.status(500).json({ ok: false, error: 'Failed to fetch results' });
  }
});

// ===== START HTTP SERVER =====
(async () => {
  try {
    pool = await mysql.createPool({
      host: CONFIG.DB_HOST,
      user: CONFIG.DB_USER,
      password: CONFIG.DB_PASS,
      database: CONFIG.DB_NAME,
      waitForConnections: true,
      connectionLimit: 10
    });

    console.log(`✅ Connected to MySQL database: ${CONFIG.DB_NAME}`);

    app.listen(CONFIG.PORT, () =>
      console.log(`✅ Server running on http://localhost:${CONFIG.PORT}`)
    );

  } catch (err) {
    console.error('❌ MySQL connection failed:', err.message);
    process.exit(1);
  }
})();
