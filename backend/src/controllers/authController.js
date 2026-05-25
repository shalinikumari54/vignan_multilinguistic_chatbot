const jwt = require('jsonwebtoken');
const User = require('../models/User');

async function studentSignup(req, res) {
  try {
    const { registrationNumber, password, name, languagePreference } = req.body;
    if (!registrationNumber || !password) {
      return res.status(400).json({ error: 'Missing fields' });
    }
    const exists = await User.findOne({ registrationNumber });
    if (exists) return res.status(409).json({ error: 'User exists' });
    const passwordHash = await User.hashPassword(password);
    const user = await User.create({ registrationNumber, passwordHash, name, languagePreference });
    return res.json({ id: user._id, registrationNumber: user.registrationNumber });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}

async function studentLogin(req, res) {
  try {
    const { registrationNumber, password } = req.body;
    const user = await User.findOne({ registrationNumber });
    if (!user) return res.status(401).json({ error: 'Invalid credentials' });
    const ok = await user.verifyPassword(password);
    if (!ok) return res.status(401).json({ error: 'Invalid credentials' });
    const token = jwt.sign({ userId: user._id, role: 'student' }, process.env.JWT_SECRET || 'devsecret', {
      expiresIn: '7d',
    });
    return res.json({ token, user: { id: user._id, registrationNumber: user.registrationNumber, name: user.name } });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}

async function adminLogin(req, res) {
  const { username, password } = req.body;
  const adminUser = process.env.ADMIN_USERNAME || 'admin';
  const adminPass = process.env.ADMIN_PASSWORD || 'admin123';
  if (username === adminUser && password === adminPass) {
    const token = jwt.sign({ role: 'admin' }, process.env.JWT_SECRET || 'devsecret', { expiresIn: '1d' });
    return res.json({ token, admin: { username } });
  }
  return res.status(401).json({ error: 'Invalid admin credentials' });
}

module.exports = { studentSignup, studentLogin, adminLogin };


