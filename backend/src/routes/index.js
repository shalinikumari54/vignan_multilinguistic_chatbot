const express = require('express');
const multer = require('multer');
const path = require('path');
const { authRequired } = require('../middleware/auth');
const { studentSignup, studentLogin, adminLogin } = require('../controllers/authController');
const { chat, getUserSession, debugUserSessions } = require('../controllers/chatController');
const { uploadAndIngest, addFaq, updateFaq, listChats, getFiles, getFaqs, deleteFile, deleteFaq, getFileDetails, reprocessFile, ingestUrl, createEvent, listEvents, deleteEvent } = require('../controllers/adminController');

const router = express.Router();
const { getPreferences, updatePreferences, listTodos, createTodo, completeTodo, deleteTodo } = require('../controllers/userController');

router.get('/health', (_req, res) => res.json({ ok: true }));

// Auth
router.post('/auth/signup', studentSignup);
router.post('/auth/login', studentLogin);
router.post('/auth/admin', adminLogin);

// Chat
router.post('/chat', authRequired, chat);
router.get('/chat/session/:sessionId', authRequired, getUserSession);
router.get('/chat/session', authRequired, getUserSession);
router.get('/chat/debug/sessions', authRequired, debugUserSessions);

// User preferences
router.get('/user/preferences', authRequired, getPreferences);
router.put('/user/preferences', authRequired, updatePreferences);

// Todos API
router.get('/user/todos', authRequired, listTodos);
router.post('/user/todos', authRequired, createTodo);
router.post('/user/todos/:todoId/complete', authRequired, completeTodo);
router.delete('/user/todos/:todoId', authRequired, deleteTodo);

// Admin
const upload = multer({ dest: path.join(process.cwd(), 'backend', 'uploads') });
router.post('/admin/upload', upload.single('file'), uploadAndIngest);
router.post('/admin/ingest-url', ingestUrl);
router.post('/admin/events', upload.single('image'), createEvent);
router.get('/admin/events', listEvents);
router.delete('/admin/events/:eventId', deleteEvent);
router.post('/admin/faq', addFaq);
router.put('/admin/faqs/:faqId', updateFaq);
router.get('/admin/faqs', getFaqs);
router.delete('/admin/faqs/:faqId', deleteFaq);
router.get('/admin/logs', listChats);
router.get('/admin/files', getFiles);
router.get('/admin/files/:fileId', getFileDetails);
router.delete('/admin/files/:fileId', deleteFile);
router.post('/admin/files/:fileId/reprocess', reprocessFile);

module.exports = router;
