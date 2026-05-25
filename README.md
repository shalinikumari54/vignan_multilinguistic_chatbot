# Vignan University Chatbot

College-specific AI assistant for Vignan University (backend + frontend).

## Overview

This repository contains a web-based chatbot tailored for Vignan University students. It has:
- An Express/MongoDB backend that handles authentication, chat sessions, document ingestion, FAQ management, events, and integration with language/model services.
- A React + Vite frontend with pages for landing, auth, chat, and an admin dashboard.

## Folder structure

- `backend/` — Express server and services (entry: `src/server.js`).
- `frontend/` — React app (entry: `src/main.jsx`).

## Prerequisites

- Node.js 18+ and npm.
- MongoDB (local or hosted). Ensure `mongod` is running or provide a connection string.

## Environment variables (backend)

Create a `.env` file in `backend/` or set these in your environment:

- `MONGO_URI` — MongoDB connection string (default: `mongodb://127.0.0.1:27017/vignan_chatbot`).
- `JWT_SECRET` — Secret used to sign JWT tokens (default used in dev if omitted).
- `ADMIN_USERNAME` — Admin username for the simple admin login (default: `admin`).
- `ADMIN_PASSWORD` — Admin password for the simple admin login (default: `admin123`).
- `GEMINI_API_KEY` — API key for Google Generative AI (required for chat generation).
- `GEMINI_MODEL` — Optional: preferred Gemini model name (e.g. `gemini-2.5-flash`).
- `GOOGLE_TRANSLATE_API_KEY` — Optional: Google Translate API key (translation/detection).
- `LIBRETRANSLATE_URL` — Optional fallback LibreTranslate base URL.
- `LIBRETRANSLATE_API_KEY` — Optional API key for LibreTranslate if required by the instance.
- `LIBRETRANSLATE_ENABLED` — `true|false` to enable LibreTranslate (default: `true`).

Note: The backend will throw an error when `GEMINI_API_KEY` is not configured and generation is attempted.

## Install & Run (development)

Backend:

```bash
cd backend
npm install
# create .env with required vars, then
npm run dev
```

Frontend:

```bash
cd frontend
npm install
npm run dev
```

By default, the backend listens on port `5000` (`src/server.js`). The frontend runs on Vite's default port (usually `5173`).

## Key API endpoints

- `POST /api/auth/signup` — student signup
- `POST /api/auth/login` — student login (returns JWT)
- `POST /api/auth/admin` — admin login (simple credential check)
- `POST /api/chat` — protected chat endpoint (requires `Authorization: Bearer <token>`)
- Admin endpoints under `/api/admin/*` for uploading files, ingesting URLs, faqs, events, logs, and file management.

See `backend/src/routes/index.js` for the full list.

## Uploads

Uploaded files are stored under `backend/uploads/`. The server serves uploads at `/api/uploads/*`.

## Development notes & tips

- Default admin is controlled by `ADMIN_USERNAME`/`ADMIN_PASSWORD` env vars; change them in production.
- Keep `GEMINI_API_KEY` private and consider using a secrets manager for production deployments.
- If you don't have Google Translate credentials, the app falls back to LibreTranslate (configurable).
- The chatbot uses a retrieval-first pipeline (FAQ -> docs -> web -> model) as implemented in `chatController.js`.

## Suggested next steps

- Add a `.env.example` showing required keys (copy to `backend/.env` when setting up).
- Add simple integration tests for auth and chat endpoints.
- Harden admin authentication (replace simple env-based check with stored admin users).


