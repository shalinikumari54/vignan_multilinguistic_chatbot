const User = require('../models/User');
const Todo = require('../models/Todo');

async function getPreferences(req, res) {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const user = await User.findById(userId).lean();
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json({ preferences: user.preferences || {}, languagePreference: user.languagePreference });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

async function updatePreferences(req, res) {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const { responseStyle, answerLength, defaultLanguage } = req.body || {};
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    user.preferences = { ...user.preferences, ...(responseStyle ? { responseStyle } : {}), ...(answerLength ? { answerLength } : {}), ...(defaultLanguage ? { defaultLanguage } : {}) };
    if (defaultLanguage) user.languagePreference = defaultLanguage;
    await user.save();
    res.json({ ok: true, preferences: user.preferences });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

async function listTodos(req, res) {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const now = new Date();
    const todos = await Todo.find({ userId, expiresAt: { $gte: now } }).sort({ createdAt: -1 }).lean();
    res.json({ todos: todos.map(t => ({ id: t._id, title: t.title, done: !!t.isCompleted })) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

async function createTodo(req, res) {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const { title, description } = req.body || {};
    if (!title) return res.status(400).json({ error: 'Title required' });
    const expires = new Date();
    expires.setDate(expires.getDate() + 1);
    expires.setHours(0,0,0,0);
    const todo = await Todo.create({ userId, title: String(title).slice(0, 120), description, expiresAt: expires });
    res.json({ ok: true, id: todo._id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

async function completeTodo(req, res) {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const { todoId } = req.params;
    await Todo.updateOne({ _id: todoId, userId }, { $set: { isCompleted: true } });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

async function deleteTodo(req, res) {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const { todoId } = req.params;
    await Todo.deleteOne({ _id: todoId, userId });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

module.exports = { getPreferences, updatePreferences, listTodos, createTodo, completeTodo, deleteTodo };


