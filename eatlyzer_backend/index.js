// ===============================================
// SETUP & IMPORT
// ===============================================
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const OpenAI = require('openai');
require('dotenv').config();

const app = express();
const port = 3000;

// ===============================================
// MIDDLEWARE
// ===============================================
app.use(cors());
app.use(express.json()); // Parsing JSON body

// ===============================================
// DATABASE (PostgreSQL)
// ===============================================
const pool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: process.env.DB_PORT,
});

// Cek koneksi database saat startup
pool.query('SELECT NOW()')
  .then(() => console.log('✅ PostgreSQL connected successfully'))
  .catch(err => console.error('❌ PostgreSQL Connection Error:', err));

// ===============================================
// CONFIG (OpenAI & Multer)
// ===============================================
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const storage = multer.memoryStorage();
const upload = multer({ storage: storage });

// ===============================================
// AUTH MIDDLEWARE
// ===============================================
const authMiddleware = (req, res, next) => {
  const authHeader = req.header('Authorization');
  
  if (!authHeader) {
    return res.status(401).json({ error: 'Akses ditolak. Token tidak ditemukan.' });
  }

  try {
    const token = authHeader.split(' ')[1];
    if (!token) {
      return res.status(401).json({ error: 'Format token salah.' });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'rahasia-banget-ini');
    req.user = decoded; // { userId, email }
    next();
  } catch (error) {
    return res.status(401).json({ error: 'Token tidak valid atau kadaluarsa.' });
  }
};

// ===============================================
// 1. ENDPOINT AUTH: REGISTER
// ===============================================
app.post('/auth/register', async (req, res) => {
  const { name, email, password } = req.body;

  if (!email || !password || !name) {
    return res.status(400).json({ error: 'Nama, email, dan password diperlukan.' });
  }

  try {
    // Cek email duplikat
    const userCheck = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (userCheck.rows.length > 0) {
      return res.status(400).json({ error: 'Email sudah terdaftar.' });
    }

    // Hash password
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    // Insert user baru
    const newUser = await pool.query(
      'INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id, name, email',
      [name, email, passwordHash]
    );

    const user = newUser.rows[0];
    const token = jwt.sign(
      { userId: user.id, email: user.email },
      process.env.JWT_SECRET || 'rahasia-banget-ini',
      { expiresIn: '30d' }
    );

    res.status(201).json({ message: 'Registrasi berhasil', token, user });
  } catch (error) {
    console.error('Register Error:', error);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// ===============================================
// 2. ENDPOINT AUTH: LOGIN
// ===============================================
app.post('/auth/login', async (req, res) => {
  const { email, password } = req.body;

  try {
    const userResult = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    if (userResult.rows.length === 0) {
      return res.status(401).json({ error: 'Email atau password salah.' });
    }

    const user = userResult.rows[0];
    const isMatch = await bcrypt.compare(password, user.password_hash);
    
    if (!isMatch) {
      return res.status(401).json({ error: 'Email atau password salah.' });
    }

    const token = jwt.sign(
      { userId: user.id, email: user.email },
      process.env.JWT_SECRET || 'rahasia-banget-ini',
      { expiresIn: '30d' }
    );

    res.json({
      message: 'Login berhasil',
      token,
      user: { id: user.id, name: user.name, email: user.email },
    });
  } catch (error) {
    console.error('Login Error:', error);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// ===============================================
// 3. ENDPOINT USER GOALS (TARGET & LIMIT)
// ===============================================

// Set atau Update Target
app.post('/user/goals', authMiddleware, async (req, res) => {
  const { userId } = req.user;
  const { goalType, calories, protein, carbs, fat } = req.body;

  try {
    // Upsert query (Insert or Update)
    const query = `
      INSERT INTO user_goals (user_id, goal_type, calories_goal, protein_goal, carbs_goal, fat_goal)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (user_id) 
      DO UPDATE SET 
        goal_type = EXCLUDED.goal_type,
        calories_goal = EXCLUDED.calories_goal,
        protein_goal = EXCLUDED.protein_goal,
        carbs_goal = EXCLUDED.carbs_goal,
        fat_goal = EXCLUDED.fat_goal
      RETURNING *;
    `;
    
    const result = await pool.query(query, [userId, goalType, calories, protein, carbs, fat]);
    res.json({ message: 'Target berhasil disimpan', goal: result.rows[0] });
  } catch (error) {
    console.error('Error setting goals:', error);
    res.status(500).json({ error: 'Gagal menyimpan target.' });
  }
});

// Get Target Saat Ini
app.get('/user/goals', authMiddleware, async (req, res) => {
  const { userId } = req.user;
  try {
    const result = await pool.query('SELECT * FROM user_goals WHERE user_id = $1', [userId]);
    res.json(result.rows[0] || null);
  } catch (error) {
    res.status(500).json({ error: 'Gagal mengambil data target.' });
  }
});

// ===============================================
// 4. ENDPOINT AI: ANALISIS MAKANAN
// ===============================================
app.post('/analyze', authMiddleware, upload.single('image'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Image required' });
  }

  try {
    const base64Image = req.file.buffer.toString('base64');
    const prompt = `
      Return ONLY valid JSON:
      {
       "foodName": "",
       "calories": 0,
       "protein": 0,
       "carbs": 0,
       "fat": 0
      }
      Estimate nutrition realistically.
    `;

    const response = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'Return JSON only.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${base64Image}` } },
          ],
        },
      ],
      temperature: 0.2,
    });

    const text = response.choices[0].message.content.replace(/```json|```/g, '').trim();
    const data = JSON.parse(text);

    // Tambahkan URL placeholder jika perlu
    data.imageUrl = `https://placehold.co/600x400?text=${encodeURIComponent(data.foodName || 'Food')}`;

    res.json(data);
  } catch (err) {
    console.error('AI ERROR:', err);
    res.status(503).json({ error: 'AI service unavailable' });
  }
});

// ===============================================
// 5. ENDPOINT JURNAL: SIMPAN & CEK TARGET
// ===============================================
app.post('/journal', authMiddleware, async (req, res) => {
  const { userId } = req.user;
  const { foodName, imageUrl, calories, protein, carbs, fat } = req.body;

  if (!foodName || calories == null) {
    return res.status(400).json({ error: 'Data makanan tidak lengkap.' });
  }

  try {
    // 1. Simpan makanan ke database
    const newEntry = await pool.query(
      `INSERT INTO food_entries (user_id, food_name, image_url, calories, protein, carbs, fat)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [userId, foodName, imageUrl, calories, protein, carbs, fat]
    );

    // 2. Hitung total nutrisi hari ini (termasuk yang baru dimasukkan)
    const summaryQuery = await pool.query(
      `SELECT 
         COALESCE(SUM(calories), 0) as total_calories,
         COALESCE(SUM(protein), 0) as total_protein,
         COALESCE(SUM(carbs), 0) as total_carbs,
         COALESCE(SUM(fat), 0) as total_fat
       FROM food_entries 
       WHERE user_id = $1 AND DATE(created_at) = CURRENT_DATE`,
      [userId]
    );
    const summary = summaryQuery.rows[0];

    // 3. Ambil target user untuk memberikan peringatan/alert
    const goalQuery = await pool.query('SELECT * FROM user_goals WHERE user_id = $1', [userId]);
    const goal = goalQuery.rows[0];

    let alertMessage = null;
    let alertType = null; // 'success' (Mencapai Target) atau 'warning' (Melewati Batas)

    if (goal) {
      if (goal.goal_type === 'limit') {
        // Mode Cutting/Diet: Warning jika melebihi batas
        if (summary.total_calories > goal.calories_goal) {
          alertType = 'warning';
          alertMessage = 'Peringatan! Asupan kalori Anda telah melewati batas harian.';
        } 
      } else if (goal.goal_type === 'target') {
        // Mode Bulking: Success jika mencapai target
        if (summary.total_calories >= goal.calories_goal) {
          alertType = 'success';
          alertMessage = 'Selamat! Anda telah mencapai target kalori harian.';
        }
      }
    }

    res.status(201).json({
      message: 'Data berhasil disimpan',
      entry: newEntry.rows[0],
      alert: alertMessage ? { type: alertType, message: alertMessage } : null
    });

  } catch (error) {
    console.error('Journal Error:', error);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// ===============================================
// 6. ENDPOINT DASHBOARD: DATA HARI INI
// ===============================================
app.get('/journal/today', authMiddleware, async (req, res) => {
  const { userId } = req.user;

  try {
    // Jalankan 3 query sekaligus (Parallel) agar lebih cepat
    const [userResult, summaryResult, entriesResult] = await Promise.all([
      // Info User
      pool.query('SELECT name, email FROM users WHERE id = $1', [userId]),
      // Ringkasan Nutrisi Hari Ini
      pool.query(
        `SELECT 
         COALESCE(SUM(calories), 0) as total_calories, 
         COALESCE(SUM(protein), 0) as total_protein, 
         COALESCE(SUM(carbs), 0) as total_carbs, 
         COALESCE(SUM(fat), 0) as total_fat 
       FROM food_entries 
       WHERE user_id = $1 AND DATE(created_at) = CURRENT_DATE`,
        [userId]
      ),
      // List Makanan Hari Ini
      pool.query(
        `SELECT id, food_name, calories, protein, carbs, fat, created_at 
       FROM food_entries 
       WHERE user_id = $1 AND DATE(created_at) = CURRENT_DATE 
       ORDER BY created_at DESC`,
        [userId]
      ),
    ]);

    res.json({
      user: userResult.rows[0] || { name: 'Pengguna' },
      summary: summaryResult.rows[0],
      entries: entriesResult.rows,
    });
  } catch (error) {
    console.error('Dashboard Error:', error);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// ===============================================
// SERVER START
// ===============================================
app.listen(port, '0.0.0.0', () => {
  console.log(`Server running on http://0.0.0.0:${port}`);
});