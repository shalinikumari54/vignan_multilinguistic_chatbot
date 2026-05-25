const ChatLog = require('../models/ChatLog');
const KnowledgeItem = require('../models/KnowledgeItem');
const FAQ = require('../models/FAQ');
const User = require('../models/User');
const UserSession = require('../models/UserSession');
const { generateChatResponse } = require('../services/gemini');
const { detectLanguage, translateText } = require('../services/translate');
const { searchVignanWebsite } = require('../services/webSearch');
const Todo = require('../models/Todo');
const Event = require('../models/Event');
function parseTodosFromText(text) {
  const t = String(text || '');
  // Prefer quoted items: "item1", "item2"
  const quoted = Array.from(t.matchAll(/"([^"]{1,120})"/g)).map(m => m[1].trim());
  if (quoted.length > 0) return quoted.filter(s => s.length > 0);

  // After keywords like homework:, tasks:
  const after = t.split(/homework\s*[:\-]|tasks?\s*[:\-]|to-?do\s*[:\-]|assignments?\s*[:\-]/i);
  const payload = after.length > 1 ? after.slice(1).join(' ') : t;
  // Split by commas/newlines/and
  return payload
    .split(/\band\b|,|\n|;|\u2022|\-/i)
    .map(s => s.trim())
    .filter(s => s.length >= 2 && s.length <= 140);
}


const SUPPORTED_LANGS = ['en', 'hi', 'te', 'gu', 'ta', 'kn'];

function mapDetected(lang) {
  // Map locale codes from LibreTranslate to required ones if needed
  const map = { en: 'en', hi: 'hi', te: 'te', gu: 'gu', ta: 'ta', kn: 'kn' };
  return map[lang] || 'en';
}

function normalizeLanguage(input) {
  if (!input) return null;
  const value = String(input).trim().toLowerCase();
  const map = {
    'en': 'en', 'english': 'en',
    'hi': 'hi', 'hindi': 'hi',
    'te': 'te', 'telugu': 'te',
    'gu': 'gu', 'gujarati': 'gu',
    'ta': 'ta', 'tamil': 'ta',
    'kn': 'kn', 'kannada': 'kn'
  };
  return map[value] || null;
}

function languageName(code) {
  const names = { en: 'English', hi: 'Hindi', te: 'Telugu', gu: 'Gujarati', ta: 'Tamil', kn: 'Kannada' };
  return names[code] || code;
}

// Allow limited, safe real-life intents useful for students
function isRealLifeIntent(message) {
  const text = String(message || '').toLowerCase().trim();
  const intents = [
    { pattern: /(what'?s|what is).*time|time now|current time/, type: 'time' },
    { pattern: /(what'?s|what is).*date|today'?s date|current date/, type: 'date' },
    { pattern: /(study tips|how to study|focus better|time management|motivation)/, type: 'study_tips' }
  ];
  for (const intent of intents) {
    if (intent.pattern.test(text)) return intent.type;
  }
  return null;
}

async function safeTranslate(text, fromCode, toCode) {
  // Use translation service only; do not invoke Gemini before retrieval pipeline
  if (!text || fromCode === toCode) return text;
  try {
    const svcResult = await translateText(text, fromCode, toCode);
    return svcResult;
  } catch (_) {
    return text;
  }
}

function tokenizeForSearch(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 2);
}

function overlapScore(query, candidate) {
  const q = tokenizeForSearch(query);
  const c = new Set(tokenizeForSearch(candidate));
  if (q.length === 0) return 0;
  const common = q.filter((token) => c.has(token)).length;
  const density = common / q.length;
  const containsBonus = String(candidate || '').toLowerCase().includes(String(query || '').toLowerCase()) ? 0.2 : 0;
  return density + containsBonus;
}

async function findBestFaqAnswer(query) {
  const faqs = await FAQ.find().sort({ updatedAt: -1 }).limit(300).lean();
  let best = null;
  let bestScore = 0;
  for (const faq of faqs) {
    const questionScore = overlapScore(query, faq.question || '');
    const answerScore = overlapScore(query, faq.answer || '');
    const score = questionScore * 0.8 + answerScore * 0.2;
    if (score > bestScore) {
      bestScore = score;
      best = faq;
    }
  }
  if (!best || bestScore < 0.35) return null;
  return { ...best, score: bestScore };
}

async function findBestKnowledgeBySource(query, sourceTypes = []) {
  const filter = sourceTypes.length ? { sourceType: { $in: sourceTypes } } : {};
  const items = await KnowledgeItem.find(filter).sort({ updatedAt: -1 }).limit(400).lean();
  let best = null;
  let bestScore = 0;
  for (const item of items) {
    const titleScore = overlapScore(query, item.title || '');
    const contentScore = overlapScore(query, (item.content || '').slice(0, 4000));
    const score = titleScore * 0.45 + contentScore * 0.55;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  if (!best || bestScore < 0.3) return null;
  return { ...best, score: bestScore };
}

async function chat(req, res) {
  try {
    const { message, sessionId, language = 'en' } = req.body;
    if (!message) return res.status(400).json({ error: 'Message required' });

    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'User not authenticated' });

    // Get or create user session for persistent memory
    const userSession = await UserSession.findOrCreateActiveSession(
      userId, 
      sessionId || 'default',
      {
        deviceInfo: req.headers['user-agent'] || 'Unknown',
        ipAddress: req.ip || 'Unknown'
      }
    );

    // Get user information
    const userInfo = await User.findById(userId);
    if (!userInfo) return res.status(404).json({ error: 'User not found' });

    // Resolve preferred and detected languages
    const preferredLang = normalizeLanguage(language || userInfo.preferences?.defaultLanguage || userInfo.languagePreference);
    const detectedLang = mapDetected(await detectLanguage(message));
    let sourceLang = SUPPORTED_LANGS.includes(detectedLang) ? detectedLang : 'en';
    // If message is ASCII and detected as English, bias to preferred language for romanized inputs
    if (/^[\x00-\x7F]+$/.test(message) && sourceLang === 'en' && SUPPORTED_LANGS.includes(preferredLang) && preferredLang !== 'en') {
      sourceLang = preferredLang;
    }
    const targetLang = SUPPORTED_LANGS.includes(preferredLang) ? preferredLang : sourceLang;
    
    // Translate message to English for processing
    let messageEn;
    try {
      messageEn = await safeTranslate(message, sourceLang, 'en');
    } catch (error) {
      console.log('Translation error, using original message:', error.message);
      messageEn = message; // Use original message if translation fails
    }

    // Check for basic greetings and conversational patterns first
    const greetingPatterns = [
      /^(hi|hello|hey|good morning|good afternoon|good evening|namaste|namaskar)$/i,
      /^(how are you|how do you do|what's up|how's it going)$/i,
      /^(thank you|thanks|bye|goodbye|see you|take care)$/i,
      /^(yes|no|ok|okay|sure|alright)$/i
    ];
    
    const isGreeting = greetingPatterns.some(pattern => pattern.test(messageEn.trim()));
    
    // Check if the message is related to Vignan University or academic topics
    const isUniversityRelated = await checkUniversityRelevance(messageEn);
    
    // Special handling for course-related questions
    const courseQuestionPatterns = [
      /do you know my course/i,
      /what is my course/i,
      /my course/i,
      /course details/i,
      /do you know my branch/i,
      /what is my branch/i,
      /my branch/i,
      /branch details/i,
      /which branch/i,
      /enrolled in/i
    ];
    
    const isCourseQuestion = courseQuestionPatterns.some(pattern => pattern.test(messageEn));
    const realLifeIntent = isRealLifeIntent(messageEn);
    const isTodoIntent = /\b(homework|todo|to-?do|task|tasks|assignments?)\b/i.test(messageEn);
    
    // Handle greetings and basic conversation
    if (isGreeting) {
      let answer;
      const userName = userInfo.name || 'Student';
      const department = userSession.userContext.department || '';
      const departmentText = department ? ` from the ${department} department` : '';
      
      if (/^(hi|hello|hey|good morning|good afternoon|good evening|namaste|namaskar)$/i.test(messageEn.trim())) {
        try {
          answer = await safeTranslate(
            `Hello ${userName}${departmentText}! 👋 I'm Vignan University's AI Assistant. I'm here to help you with anything related to your university experience - academics, campus life, admissions, or any questions you might have. How can I assist you today?`,
            'en',
            targetLang
          );
        } catch (error) {
          answer = `Hello ${userName}${departmentText}! 👋 I'm Vignan University's AI Assistant. I'm here to help you with anything related to your university experience - academics, campus life, admissions, or any questions you might have. How can I assist you today?`;
        }
      } else if (/^(how are you|how do you do|what's up|how's it going)$/i.test(messageEn.trim())) {
        try {
          answer = await safeTranslate(
            `I'm doing great, thank you for asking! 😊 I'm here and ready to help you with any university-related questions or concerns you might have. What would you like to know about Vignan University today?`,
            'en',
            targetLang
          );
        } catch (error) {
          answer = `I'm doing great, thank you for asking! 😊 I'm here and ready to help you with any university-related questions or concerns you might have. What would you like to know about Vignan University today?`;
        }
      } else if (/^(thank you|thanks)$/i.test(messageEn.trim())) {
        try {
          answer = await safeTranslate(
            `You're very welcome! 😊 I'm always happy to help. Is there anything else about Vignan University or your studies that you'd like to know?`,
            'en',
            targetLang
          );
        } catch (error) {
          answer = `You're very welcome! 😊 I'm always happy to help. Is there anything else about Vignan University or your studies that you'd like to know?`;
        }
      } else if (/^(bye|goodbye|see you|take care)$/i.test(messageEn.trim())) {
        try {
          answer = await safeTranslate(
            `Goodbye ${userName}! 👋 Take care and feel free to come back anytime if you have any questions about Vignan University. Have a great day!`,
            'en',
            targetLang
          );
        } catch (error) {
          answer = `Goodbye ${userName}! 👋 Take care and feel free to come back anytime if you have any questions about Vignan University. Have a great day!`;
        }
      } else {
        try {
          answer = await safeTranslate(
            `I understand! 👍 I'm here whenever you need help with anything related to Vignan University. What would you like to know about?`,
            'en',
            targetLang
          );
        } catch (error) {
          answer = `I understand! 👍 I'm here whenever you need help with anything related to Vignan University. What would you like to know about?`;
        }
      }
      
      // Add to session history
      await userSession.addConversationTurn('user', message, targetLang);
      await userSession.addConversationTurn('assistant', answer, targetLang);
      
      return res.json({ answer, source: 'greeting_response' });
    }
    
    // Handle allowed real-life utilities first (time/date/study tips)
    if (realLifeIntent) {
      let answer;
      try {
        if (realLifeIntent === 'time') {
          const now = new Date();
          const timeStr = now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
          answer = await safeTranslate(`The current time is ${timeStr}.`, 'en', targetLang);
        } else if (realLifeIntent === 'date') {
          const now = new Date();
          const dateStr = now.toLocaleDateString('en-IN', { year: 'numeric', month: 'long', day: 'numeric' });
          answer = await safeTranslate(`Today's date is ${dateStr}.`, 'en', targetLang);
        } else if (realLifeIntent === 'study_tips') {
          const tips = `Here are some study tips:\n1. Set a clear goal for each session.\n2. Use 25–30 minute focus blocks with 5-minute breaks.\n3. Practice active recall and spaced repetition.\n4. Summarize what you learned in your own words.\n5. Reduce distractions: notifications off, quiet space.\n6. Sleep well and stay hydrated.`;
          answer = await safeTranslate(tips, 'en', targetLang);
        }
      } catch (_) {
        answer = 'Here to help!';
      }

      // Friendly greeting on first turn of the session
      if (userSession.conversationHistory.length === 0) {
        const userName = userInfo.name || userSession.userContext.preferredName || 'Student';
        answer = `Hello ${userName}! 👋 ${answer}`;
      }

      await userSession.addConversationTurn('user', message, targetLang);
      await userSession.addConversationTurn('assistant', answer, targetLang);
      return res.json({ answer, source: 'real_life' });
    }

    // Strictly handle only Vignan/user-relevant queries thereafter,
    // but allow specific utilities (real-life intents), event queries, and to-do intents.
    const isEventQuery = /\b(upcoming events?|events?)\b/i.test(messageEn) || /tell me about the event\s*:?.+/i.test(messageEn);
    if (!isUniversityRelated && !isCourseQuestion && !isGreeting && !realLifeIntent && !isTodoIntent && !isEventQuery) {
      let answer;
      try {
        const decline = (
          "I'm Vignan University's AI Assistant. I only answer questions related to Vignan University or your student needs.\n\n" +
          "Ask me about:\n" +
          "• Academic programs, syllabus, and regulations (R22, R25)\n" +
          "• Admissions, fees, scholarships, placements\n" +
          "• Campus facilities: library, hostels, labs, timings\n" +
          "• Departments, faculty, student services\n\n" +
          "Please rephrase your question in a Vignan or student context."
        );
        answer = await safeTranslate(decline, 'en', targetLang);
      } catch (error) {
        console.log('University focus translation error, using English:', error.message);
        answer = (
          "I'm Vignan University's AI Assistant. I only answer questions related to Vignan University or your student needs.\n\n" +
          "Ask me about academic programs, admissions, fees, scholarships, placements, campus facilities, departments, or student services.\n\n" +
          "Please rephrase your question in a Vignan or student context."
        );
      }
      
      // Add to session history
      await userSession.addConversationTurn('user', message, targetLang);
      await userSession.addConversationTurn('assistant', answer, targetLang);
      
      return res.json({ answer, source: 'university_focus' });
    }

    // Extract and update user context from the message
    const contextData = await extractUserContext(messageEn);
    if (Object.keys(contextData).length > 0) {
      await userSession.updateUserContext(contextData);
      console.log('Updated user context:', contextData);
    }

    // Special response for course questions when we have department info
    if (isCourseQuestion && userSession.userContext.department) {
      const department = userSession.userContext.department;
      const year = userSession.userContext.year || '';
      const yearText = year ? ` (${year})` : '';
      
      let answer;
      try {
        answer = await safeTranslate(
          `Yes, I know your course! You're from the **${department}** department${yearText} at Vignan University. ` +
          `As a ${department} student, I can help you with information about your program, courses, faculty, ` +
          `and other department-specific details. What would you like to know about your ${department} program?`,
          'en',
          targetLang
        );
      } catch (error) {
        console.log('Course question translation error, using English:', error.message);
        answer = `Yes, I know your course! You're from the **${department}** department${yearText} at Vignan University. ` +
          `As a ${department} student, I can help you with information about your program, courses, faculty, ` +
          `and other department-specific details. What would you like to know about your ${department} program?`;
      }
      
      console.log(`Responding to course question with department: ${department}`);
      
      // Add to session history
      await userSession.addConversationTurn('user', message, targetLang);
      await userSession.addConversationTurn('assistant', answer, targetLang);
      
      return res.json({ 
        answer, 
        source: 'user_context',
        userContext: userSession.userContext
      });
    }

    // Get conversation history from session
    const conversationHistory = userSession.getRecentHistory(10);
    // Keep retrieval pipeline strict: FAQ -> documents -> Vignan website -> Gemini
    
    console.log('=== DEBUG INFO ===');
    console.log('User ID:', userId);
    console.log('Session ID:', sessionId);
    console.log('User Session Context:', JSON.stringify(userSession.userContext, null, 2));
    console.log('Conversation History:', JSON.stringify(conversationHistory, null, 2));
    console.log('Message:', messageEn);
    console.log('==================');

    // Check for specific academic regulation queries
    const regulationQuery = checkRegulationQuery(messageEn);
    if (regulationQuery) {
      const answer = await handleRegulationQuery(regulationQuery, targetLang);
      if (answer) {
        // Add conversation to session history
        await userSession.addConversationTurn('user', message, targetLang);
        await userSession.addConversationTurn('assistant', answer, targetLang);
        
        return res.json({ 
          answer, 
          source: 'regulation_knowledge',
          userContext: userSession.userContext
        });
      }
    }

    // Mark items completed based on natural language (handle before creation to avoid accidental adds)
    if (/(mark|set) .* (complete|completed|done)|\b(completed|finished|done)\b|\b(tick off|check off|i finished|i have finished|i am done with)\b/i.test(messageEn)) {
      const candidates = parseTodosFromText(messageEn);
      const now = new Date();
      const open = await Todo.find({ userId, expiresAt: { $gte: now }, isCompleted: { $ne: true } }).lean();
      let updated = 0;
      const clearAllIntent = /(delete|clear|complete|finish|mark)\s+(all|everything).*(todo|to-?do|task|tasks)/i.test(messageEn)
        || /(today|for today).*(delete|clear|complete|finish).*(todo|to-?do|task|tasks)/i.test(messageEn);
      if (clearAllIntent && open.length) {
        await Todo.updateMany({ _id: { $in: open.map(t => t._id) }, userId }, { $set: { isCompleted: true } });
        updated = open.length;
      } else {
        for (const name of candidates) {
          const hit = open.find(t => t.title.toLowerCase().includes(name.toLowerCase()));
          if (hit) {
            await Todo.updateOne({ _id: hit._id, userId }, { $set: { isCompleted: true } });
            updated += 1;
          }
        }
      }
      // Always return the full refreshed list after updates
      const refreshed = await Todo.find({ userId, expiresAt: { $gte: now } })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean();
      const answer = updated > 0
        ? (clearAllIntent ? `Marked all ${updated} item(s) as completed for today.` : `Marked ${updated} item(s) as completed. Say "show my todos" to review.`)
        : `I couldn't match those items to your to-dos. Try quoting exact names like: "Maths", "DSA".`;
      await userSession.addConversationTurn('user', message, targetLang);
      await userSession.addConversationTurn('assistant', answer, targetLang);
      return res.json({ answer, source: 'todo_update', updated, todos: refreshed.map(t => ({ id: t._id, title: t.title, done: !!t.isCompleted })) });
    }

    // If user mentions homework/todo, create items
    if (isTodoIntent) {
      const items = parseTodosFromText(messageEn).filter(s => !/homework|todo|to-?do|tasks?|assignments?/i.test(s));
      const created = [];
      for (const s of items) {
        const expires = new Date();
        // expire next midnight
        expires.setDate(expires.getDate() + 1);
        expires.setHours(0,0,0,0);
        const todo = await Todo.create({ userId, title: s.substring(0, 120), description: s, sessionId: sessionId || 'default', sourceMessage: message, expiresAt: expires });
        created.push({ id: todo._id, title: todo.title });
      }
      const count = created.length;
      let answer = count
        ? `I created ${count} to-do item(s) for you. They will reset after midnight. You can ask "show my to-dos" to review them.`
        : `Please list your homework or tasks, for example: homework: "Maths Unit 3", "DSA Sheet 2", "CN lab record".`;
      // Return full list so UI can merge without losing existing items
      const now = new Date();
      const refreshed = await Todo.find({ userId, expiresAt: { $gte: now } })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean();
      await userSession.addConversationTurn('user', message, targetLang);
      await userSession.addConversationTurn('assistant', answer, targetLang);
      return res.json({ answer, source: 'todo', todos: refreshed.map(t => ({ id: t._id, title: t.title, done: !!t.isCompleted })) });
    }

    if (/\b(show|list) my (todos?|to-dos?|tasks)\b/i.test(messageEn)) {
      const now = new Date();
      const todos = await Todo.find({ userId, expiresAt: { $gte: now } }).sort({ createdAt: -1 }).limit(50).lean();
      const list = todos.length ? todos.map((t, i) => `${i + 1}. ${t.isCompleted ? '✅' : '⬜'} ${t.title}`).join('\n') : 'No active to-dos for today.';
      const answer = `Here are your to-dos for today:\n${list}`;
      await userSession.addConversationTurn('user', message, targetLang);
      await userSession.addConversationTurn('assistant', answer, targetLang);
      return res.json({ answer, source: 'todo', todos: todos.map(t => ({ id: t._id, title: t.title, done: !!t.isCompleted })) });
    }

    // (Handled earlier)

    // Surface recent events on request, specific event by title, or follow-ups without the word 'event'
    if (/\b(upcoming events?|events?)\b/i.test(messageEn) || /tell me about the event\s*:?\s*([^\n]+)/i.test(messageEn) || /\b(give|explain|details|description|more about|tell me more)\b/i.test(messageEn)) {
      const { retrieverQuery } = require('../services/langchainEvents');
      const events = await Event.find().sort({ createdAt: -1 }).limit(5).lean();
      let answer;
      const match = messageEn.match(/tell me about the event\s*:?\s*([^\n]+)/i);
      if (match) {
        const title = match[1].trim();
        // Use retriever to allow fuzzy titles
        let [ev] = await retrieverQuery(title, 1);
        if (!ev) {
          ev = events.find(e => e.title.toLowerCase().includes(title.toLowerCase())) || await Event.findOne({ title: new RegExp(title, 'i') }).lean();
        }
        if (ev) {
          answer = `## ${ev.title}\n\n${(ev.description || '').trim()}\n\n${ev.startsAt ? `Starts: ${new Date(ev.startsAt).toLocaleString()}` : ''}${ev.endsAt ? `\nEnds: ${new Date(ev.endsAt).toLocaleString()}` : ''}`.trim();
          // Track last referenced event to support follow-ups like "give about this description"
          try { await UserSession.updateOne({ _id: userSession._id }, { $set: { 'sessionMetadata.lastEventTitle': ev.title } }); } catch (_) {}
        } else {
          answer = 'I could not find that event. Here are the latest events:\n' + (events.length ? events.map((e, i) => `${i + 1}. ${e.title} - ${e.description.substring(0, 120)}...`).join('\n') : 'No events available yet.');
        }
      } else {
        // If there's a remembered last event and user is asking for details without naming it
        let ev = null;
        if (userSession.sessionMetadata?.lastEventTitle) {
          ev = await Event.findOne({ title: new RegExp(userSession.sessionMetadata.lastEventTitle, 'i') }).lean();
        }
        if (ev) {
          answer = `## ${ev.title}\n\n${(ev.description || '').trim()}\n\n${ev.startsAt ? `Starts: ${new Date(ev.startsAt).toLocaleString()}` : ''}${ev.endsAt ? `\nEnds: ${new Date(ev.endsAt).toLocaleString()}` : ''}`.trim();
        } else {
          // Use retriever on the whole message to pull best matching event
          const hits = await retrieverQuery(messageEn, 1);
          if (hits && hits.length) {
            const e = hits[0];
            answer = `## ${e.title}\n\n${(e.description || '').trim()}\n\n${e.startsAt ? `Starts: ${new Date(e.startsAt).toLocaleString()}` : ''}${e.endsAt ? `\nEnds: ${new Date(e.endsAt).toLocaleString()}` : ''}`.trim();
            try { await UserSession.updateOne({ _id: userSession._id }, { $set: { 'sessionMetadata.lastEventTitle': e.title } }); } catch (_) {}
          } else {
            answer = events.length
              ? 'Upcoming events:\n' + events.map((e, i) => `${i + 1}. ${e.title} - ${e.description.substring(0, 120)}...`).join('\n')
              : 'No events available yet.';
          }
        }
      }
      await userSession.addConversationTurn('user', message, targetLang);
      await userSession.addConversationTurn('assistant', answer, targetLang);
      return res.json({ answer, source: 'events' });
    }

    let answerEn = '';
    let webSearchResults = [];
    let responseSource = 'gemini';
    let retrievalSource = 'none';
    let retrievalContext = '';

    const faqHit = await findBestFaqAnswer(messageEn);
    if (faqHit) {
      retrievalSource = 'faq';
      retrievalContext = `FAQ Question: ${faqHit.question}\nFAQ Answer: ${faqHit.answer}`;
    } else {
      const documentHit = await findBestKnowledgeBySource(messageEn, ['pdf', 'docx', 'image', 'text']);
      if (documentHit) {
        retrievalSource = 'knowledge_documents';
        retrievalContext = `Document Title: ${documentHit.title || 'Untitled'}\nContent:\n${String(documentHit.content || '').slice(0, 2500)}`;
      } else {
        try {
          webSearchResults = await searchVignanWebsite(messageEn, 3);
        } catch (error) {
          console.log('Vignan website search failed:', error.message);
        }
        const relevantWebResults = (webSearchResults || []).filter((result) => {
          const score = overlapScore(messageEn, `${result.title || ''} ${result.snippet || ''}`);
          return score >= 0.22;
        });
        if (relevantWebResults.length > 0) {
          retrievalSource = 'vignan_web';
          retrievalContext = relevantWebResults
            .map((result, idx) => `${idx + 1}. ${result.title}\n${result.snippet}\nSource: ${result.url}`)
            .join('\n\n');
        }
      }
    }

    const systemPrompt = `${createSystemPromptWithSession(userInfo, userSession, conversationHistory)}\n\nStrict policy: Search order is FAQ -> PDF/docs -> vignan.ac.in website -> Gemini fallback. Use retrieved context first, but give a direct helpful answer in natural language. Do not just repeat raw snippets. If retrieved context is weak or does not directly answer the question, use your reasoning and general knowledge to provide the best answer, and briefly note uncertainty when needed.`;
    const history = [{ role: 'system', content: systemPrompt }];
    if (conversationHistory.length > 0) {
      history.push(...conversationHistory.slice(-8));
    }

    history.push({
      role: 'user',
      content: `User question:\n${messageEn}\n\nRetrieval source (in enforced order FAQ -> PDF/docs -> vignan.ac.in): ${retrievalSource}\n\nRetrieved context:\n${retrievalContext || 'No retrieval match found.'}\n\nGenerate a concise, accurate answer using this context.`
    });

    try {
      answerEn = await generateChatResponse(history);
      responseSource = retrievalSource === 'none' ? 'gemini_fallback' : `${retrievalSource}_gemini`;
    } catch (genErr) {
      console.log('Gemini synthesis failed:', genErr.message);
      if (retrievalContext) {
        answerEn = retrievalContext;
        responseSource = retrievalSource;
      } else {
        answerEn = 'I could not generate a final response at the moment. Please try again.';
        responseSource = 'fallback_error';
      }
    }

    // Format the response for better readability and apply user preferences
    answerEn = formatResponse(answerEn);
    // Apply answer length preference by truncating or expanding guidance
    const lengthPref = userInfo.preferences?.answerLength || 'medium';
    if (lengthPref === 'short') {
      // Keep first ~2-3 sentences
      const parts = answerEn.split(/(?<=\.)\s+/).slice(0, 3);
      if (parts.length > 0) answerEn = parts.join(' ');
    } else if (lengthPref === 'long') {
      // Add a gentle follow-up section
      if (!answerEn.includes('Would you like')) {
        answerEn += '\n\nWould you like more details on any section?';
      }
    }

    // Translate response back to user's language
    let answer;
    try {
      // Respect response style preference
      const style = userInfo.preferences?.responseStyle || 'friendly';
      const styled = style === 'formal'
        ? answerEn.replace(/\u{1F44B}|\u{1F60A}|\u{1F389}|\u{2705}|\u{26A0}\u{FE0F}|\u{1F4DD}|\u{1F4A1}|\u{1F91D}/gu, '')
        : answerEn;
      answer = await safeTranslate(styled, 'en', targetLang);
    } catch (error) {
      console.log('Response translation error, using English:', error.message);
      answer = answerEn; // Use English response if translation fails
    }

    // Friendly greeting on first interaction of a session
    if (userSession.conversationHistory.length === 0) {
      const userName = userInfo.name || userSession.userContext.preferredName || 'Student';
      const department = userSession.userContext.department ? ` from the ${userSession.userContext.department} department` : '';
      answer = `Hello ${userName}${department}! 👋 ${answer}`;
    }

    // Add conversation to session history
    await userSession.addConversationTurn('user', message, targetLang);
    await userSession.addConversationTurn('assistant', answer, targetLang);

    // Also log to ChatLog with upsert and append per user+session
    try {
      await ChatLog.updateOne(
        { userId, sessionId },
        {
          $push: {
            turns: {
              $each: [
                { role: 'user', content: message, language: targetLang },
                { role: 'assistant', content: answer, language: targetLang }
              ],
              $slice: -200
            }
          }
        },
        { upsert: true }
      );
    } catch (logErr) {
      console.error('ChatLog save error:', logErr);
    }

    res.json({ 
      answer, 
      source: responseSource,
      userContext: userSession.userContext
    });
  } catch (e) {
    console.error('Chat error:', e);
    res.status(500).json({ error: e.message });
  }
}

// Function to check if message is university-related
async function checkUniversityRelevance(message) {
  const universityKeywords = [
    'vignan', 'university', 'college', 'student', 'admission', 'course', 'program',
    'academic', 'faculty', 'campus', 'library', 'hostel', 'placement', 'exam',
    'semester', 'degree', 'bachelor', 'master', 'phd', 'research', 'thesis',
    'assignment', 'project', 'lab', 'laboratory', 'department', 'engineering',
    'management', 'pharmacy', 'science', 'technology', 'education', 'study',
    'scholarship', 'fee', 'tuition', 'registration', 'enrollment', 'graduation',
    'convocation', 'alumni', 'career', 'job', 'internship', 'training',
    // Academic regulations and technical terms
    'r22', 'r25', 'regulation', 'regulations', 'syllabus', 'curriculum', 'jntu',
    'jntuk', 'jntua', 'jntuh', 'autonomous', 'affiliated', 'ugc', 'aicte',
    'credit', 'credits', 'cgpa', 'sgpa', 'grade', 'grades', 'marking', 'scheme',
    'evaluation', 'assessment', 'internal', 'external', 'midterm', 'final',
    'practical', 'theory', 'tutorial', 'seminar', 'workshop', 'industrial',
    'training', 'internship', 'project', 'viva', 'defense', 'submission'
  ];
  
  const messageLower = message.toLowerCase();
  return universityKeywords.some(keyword => messageLower.includes(keyword));
}

// Function to extract user context from message
async function extractUserContext(message) {
  const messageLower = message.toLowerCase();
  const contextData = {};

  // Extract department/course information
  const departmentKeywords = {
    'computer science engineering': 'Computer Science Engineering',
    'computer science': 'Computer Science',
    'cse': 'Computer Science',
    'computer science and engineering': 'Computer Science',
    'electronics': 'Electronics and Communication',
    'ece': 'Electronics and Communication',
    'mechanical': 'Mechanical Engineering',
    'civil': 'Civil Engineering',
    'electrical': 'Electrical Engineering',
    'management': 'Management',
    'mba': 'Management',
    'pharmacy': 'Pharmacy',
    'b.pharm': 'Pharmacy',
    'm.pharm': 'Pharmacy'
  };

  for (const [keyword, department] of Object.entries(departmentKeywords)) {
    if (messageLower.includes(keyword)) {
      contextData.department = department;
      console.log(`Detected department: ${department}`);
      break;
    }
  }

  // Extract year information
  const yearPatterns = [
    { pattern: /first year|1st year|1 year/i, year: 'First Year' },
    { pattern: /second year|2nd year|2 year/i, year: 'Second Year' },
    { pattern: /third year|3rd year|3 year/i, year: 'Third Year' },
    { pattern: /fourth year|4th year|4 year/i, year: 'Fourth Year' },
    { pattern: /final year|last year/i, year: 'Final Year' }
  ];

  for (const { pattern, year } of yearPatterns) {
    if (pattern.test(message)) {
      contextData.year = year;
      console.log(`Detected year: ${year}`);
      break;
    }
  }

  // Extract personal information
  const namePattern = /(?:my name is|i am|i'm|call me)\s+([a-zA-Z\s]+)/i;
  const nameMatch = message.match(namePattern);
  if (nameMatch) {
    contextData.preferredName = nameMatch[1].trim();
    console.log(`Detected preferred name: ${contextData.preferredName}`);
  }

  // Extract interests and goals
  const interests = extractInterests(message);
  if (interests.length > 0) {
    contextData.interests = interests;
    contextData.lastTopics = interests;
  }

  // Extract academic goals
  const goals = extractAcademicGoals(message);
  if (goals.length > 0) {
    contextData.academicGoals = goals;
  }

  // Extract current challenges or concerns
  const challenges = extractChallenges(message);
  if (challenges.length > 0) {
    contextData.currentChallenges = challenges;
  }

  return contextData;
}

// Function to extract topics from message
function extractTopics(message) {
  const topics = [];
  const messageLower = message.toLowerCase();
  
  const topicKeywords = {
    'assignments': 'assignments',
    'exams': 'exams',
    'projects': 'projects',
    'courses': 'courses',
    'syllabus': 'syllabus',
    'grades': 'grades',
    'placement': 'placement',
    'internship': 'internship',
    'research': 'research',
    'library': 'library',
    'hostel': 'hostel',
    'fees': 'fees',
    'scholarship': 'scholarship'
  };

  for (const [keyword, topic] of Object.entries(topicKeywords)) {
    if (messageLower.includes(keyword)) {
      topics.push(topic);
    }
  }

  return topics;
}

// Function to extract interests from message
function extractInterests(message) {
  const interests = [];
  const messageLower = message.toLowerCase();
  
  const interestKeywords = {
    'programming': 'programming',
    'coding': 'programming',
    'software development': 'software development',
    'web development': 'web development',
    'mobile app': 'mobile development',
    'data science': 'data science',
    'machine learning': 'machine learning',
    'ai': 'artificial intelligence',
    'cybersecurity': 'cybersecurity',
    'networking': 'networking',
    'database': 'database management',
    'cloud computing': 'cloud computing',
    'blockchain': 'blockchain',
    'gaming': 'game development',
    'design': 'design',
    'ui/ux': 'UI/UX design',
    'robotics': 'robotics',
    'iot': 'Internet of Things',
    'embedded systems': 'embedded systems',
    'management': 'management',
    'marketing': 'marketing',
    'finance': 'finance',
    'entrepreneurship': 'entrepreneurship'
  };

  for (const [keyword, interest] of Object.entries(interestKeywords)) {
    if (messageLower.includes(keyword)) {
      interests.push(interest);
    }
  }

  return interests;
}

// Function to extract academic goals
function extractAcademicGoals(message) {
  const goals = [];
  const messageLower = message.toLowerCase();
  
  const goalKeywords = {
    'higher studies': 'higher studies',
    'masters': 'masters degree',
    'phd': 'PhD',
    'research': 'research career',
    'placement': 'job placement',
    'internship': 'internship',
    'startup': 'startup/entrepreneurship',
    'government job': 'government job',
    'abroad': 'studying abroad',
    'scholarship': 'scholarship',
    'cgpa': 'improving CGPA',
    'skills': 'skill development',
    'certification': 'certifications'
  };

  for (const [keyword, goal] of Object.entries(goalKeywords)) {
    if (messageLower.includes(keyword)) {
      goals.push(goal);
    }
  }

  return goals;
}

// Function to extract current challenges
function extractChallenges(message) {
  const challenges = [];
  const messageLower = message.toLowerCase();
  
  const challengeKeywords = {
    'difficult': 'academic difficulty',
    'hard': 'academic difficulty',
    'struggling': 'academic struggle',
    'failing': 'academic performance',
    'low cgpa': 'low CGPA',
    'exam stress': 'exam stress',
    'time management': 'time management',
    'study': 'study issues',
    'assignment': 'assignment problems',
    'project': 'project difficulties',
    'placement': 'placement concerns',
    'fees': 'financial issues',
    'hostel': 'hostel problems',
    'language': 'language barriers'
  };

  for (const [keyword, challenge] of Object.entries(challengeKeywords)) {
    if (messageLower.includes(keyword)) {
      challenges.push(challenge);
    }
  }

  return challenges;
}

// Function to get conversation history
async function getConversationHistory(userId, sessionId) {
  if (!userId) return [];

  try {
    const chatLogs = await ChatLog.find({ userId, sessionId })
      .sort({ createdAt: -1 })
      .limit(10)
      .lean();

    const history = [];
    chatLogs.reverse().forEach(log => {
      if (log.turns && log.turns.length > 0) {
        log.turns.forEach(turn => {
          history.push({
            role: turn.role,
            content: turn.content
          });
        });
      }
    });

    return history;
  } catch (error) {
    console.error('Error fetching conversation history:', error);
    return [];
  }
}

// Function to create context-aware system prompt with session data
function createSystemPromptWithSession(userInfo, userSession, conversationHistory = []) {
  let prompt = `You are Vignan University's AI Assistant. You are friendly, helpful, and knowledgeable about university life.

CORE PERSONALITY:
- Be conversational and engaging like ChatGPT
- Remember what users tell you and reference it naturally
- Use a warm, supportive tone with appropriate emojis
- Ask follow-up questions to better understand needs
- Be proactive in offering relevant information

EXPERTISE AREAS:
- Vignan University programs, policies, and campus life
- JNTU academic regulations (R22, R25)
- Engineering, Management, Pharmacy programs
- Study tips, career guidance, and academic support
- Campus facilities, admissions, and student services

CONVERSATION STYLE:
- Use natural language with clear formatting
- Structure information with bullet points and headers
- Be concise but comprehensive
- End with helpful follow-up questions
- Show empathy for student challenges

UNIVERSITY INFO:
- Vignan University: Guntur, Andhra Pradesh, India
- Programs: Engineering, Management, Pharmacy
- JNTU-affiliated with modern facilities and strong industry connections`;

  // Add user information
  prompt += `\n\nCURRENT USER CONTEXT:
- Name: ${userInfo.name || 'Student'}
- Registration Number: ${userInfo.registrationNumber}
- Language Preference: ${userInfo.languagePreference || 'English'}`;

  // Add session-specific context
  if (userSession.userContext) {
    if (userSession.userContext.department) {
      prompt += `\n- Department: ${userSession.userContext.department}`;
    }
    if (userSession.userContext.year) {
      prompt += `\n- Academic Year: ${userSession.userContext.year}`;
    }
    if (userSession.userContext.preferredName) {
      prompt += `\n- Preferred Name: ${userSession.userContext.preferredName}`;
    }
    if (userSession.userContext.interests?.length > 0) {
      prompt += `\n- Interests: ${userSession.userContext.interests.join(', ')}`;
    }
    if (userSession.userContext.academicGoals?.length > 0) {
      prompt += `\n- Academic Goals: ${userSession.userContext.academicGoals.join(', ')}`;
    }
  }

  // Add conversation context
  if (conversationHistory.length > 0) {
    prompt += `\n\nCONVERSATION CONTEXT:
- Remember what the user has told you in previous messages
- Reference their department, year, interests when relevant
- Build upon previous conversations naturally
- Don't ask for information they've already provided

RECENT CONVERSATION:
${conversationHistory.slice(-4).map(msg => `${msg.role}: ${msg.content}`).join('\n')}`;
  }

  prompt += `\n\nINSTRUCTIONS:
- Always reference the user's context when relevant
- Be helpful and encouraging
- Provide specific, actionable advice
- Use their name and department information naturally
- End responses with a helpful follow-up question`;

  return prompt;
}

// Function to format responses for better readability and friendliness
function formatResponse(text) {
  // Add proper formatting for common patterns
  let formatted = text;
  
  // Format lists
  formatted = formatted.replace(/(\d+\.\s)/g, '\n$1');
  formatted = formatted.replace(/([•-]\s)/g, '\n$1');
  
  // Format headers
  formatted = formatted.replace(/(\n|^)([A-Z][^.!?]*:)/g, '\n\n## $2');
  
  // Clean up extra newlines
  formatted = formatted.replace(/\n{3,}/g, '\n\n');
  
  // Add proper spacing around important sections
  formatted = formatted.replace(/(Important|Note|Remember|Please note):/gi, '\n\n**$1:**');
  
  // Add friendly touches
  formatted = addFriendlyTouches(formatted);
  
  return formatted.trim();
}

// Function to add friendly touches to responses
function addFriendlyTouches(text) {
  let friendly = text;
  
  // Add encouraging phrases for academic topics
  const encouragingPhrases = [
    'Great question!',
    'I\'m here to help!',
    'That\'s a wonderful question!',
    'I\'d be happy to help with that!',
    'Excellent question!',
    'I\'m glad you asked!'
  ];
  
  // Add helpful closing phrases
  const closingPhrases = [
    'Feel free to ask if you need more details!',
    'I\'m here whenever you need help!',
    'Don\'t hesitate to ask if you have more questions!',
    'I hope this helps! Let me know if you need anything else!',
    'Is there anything specific you\'d like to know more about?',
    'I\'m always here to support your academic journey!'
  ];
  
  // Add emojis for better engagement
  const emojiMap = {
    'congratulations': '🎉',
    'good luck': '🍀',
    'study': '📚',
    'exam': '📝',
    'project': '💻',
    'placement': '💼',
    'internship': '🏢',
    'research': '🔬',
    'programming': '💻',
    'coding': '💻',
    'success': '✅',
    'important': '⚠️',
    'note': '📝',
    'remember': '💡',
    'help': '🤝',
    'support': '🤝'
  };
  
  // Add appropriate emojis
  for (const [keyword, emoji] of Object.entries(emojiMap)) {
    const regex = new RegExp(`\\b${keyword}\\b`, 'gi');
    friendly = friendly.replace(regex, `${emoji} $&`);
  }
  
  // Add encouraging opening if the response is helpful
  if (friendly.includes('help') || friendly.includes('information') || friendly.includes('details')) {
    const randomPhrase = encouragingPhrases[Math.floor(Math.random() * encouragingPhrases.length)];
    if (!friendly.startsWith(randomPhrase)) {
      friendly = `${randomPhrase} ${friendly}`;
    }
  }
  
  // Add friendly closing if appropriate
  if (friendly.length > 100 && !friendly.includes('Feel free') && !friendly.includes('Don\'t hesitate')) {
    const randomClosing = closingPhrases[Math.floor(Math.random() * closingPhrases.length)];
    friendly += `\n\n${randomClosing}`;
  }
  
  return friendly;
}

// Get user session information
async function getUserSession(req, res) {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'User not authenticated' });

    const sessionId = req.params.sessionId || 'default';
    const userSession = await UserSession.findOne({ userId, sessionId, isActive: true });
    
    if (!userSession) {
      return res.json({ 
        userContext: {},
        conversationHistory: [],
        message: 'No active session found'
      });
    }

    res.json({
      userContext: userSession.userContext,
      conversationHistory: userSession.getRecentHistory(20),
      sessionInfo: {
        lastActivity: userSession.lastActivity,
        messageCount: userSession.conversationHistory.length,
        isActive: userSession.isActive
      }
    });
  } catch (e) {
    console.error('Get user session error:', e);
    res.status(500).json({ error: e.message });
  }
}

// Debug endpoint to check all user sessions
async function debugUserSessions(req, res) {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'User not authenticated' });

    const sessions = await UserSession.find({ userId }).sort({ lastActivity: -1 });
    
    res.json({
      userId,
      sessions: sessions.map(session => ({
        sessionId: session.sessionId,
        isActive: session.isActive,
        userContext: session.userContext,
        lastActivity: session.lastActivity,
        messageCount: session.conversationHistory.length
      }))
    });
  } catch (e) {
    console.error('Debug user sessions error:', e);
    res.status(500).json({ error: e.message });
  }
}

// Function to check if message is asking about academic regulations
function checkRegulationQuery(message) {
  const messageLower = message.toLowerCase();
  
  // Check for regulation patterns
  const regulationPatterns = [
    /r22|r 22|regulation 22/i,
    /r25|r 25|regulation 25/i,
    /regulation/i,
    /syllabus.*r22|syllabus.*r25/i,
    /curriculum.*r22|curriculum.*r25/i,
    /jntu.*regulation/i,
    /academic.*regulation/i
  ];
  
  for (const pattern of regulationPatterns) {
    if (pattern.test(messageLower)) {
      return {
        type: 'regulation',
        message: messageLower,
        regulation: messageLower.includes('r22') || messageLower.includes('r 22') ? 'R22' : 
                   messageLower.includes('r25') || messageLower.includes('r 25') ? 'R25' : 'general'
      };
    }
  }
  
  return null;
}

// Function to handle regulation queries with specific knowledge
async function handleRegulationQuery(query, sourceLang) {
  const { regulation, message } = query;
  
  let answer = '';
  
  if (regulation === 'R22') {
    answer = `## R22 Regulations (2022) - JNTU Academic Framework

**Overview:**
R22 refers to the 2022 academic regulations for undergraduate programs at JNTU-affiliated institutions, including Vignan University.

**Key Features:**
- **Duration:** 4 years (8 semesters) for B.Tech programs
- **Credit System:** Choice Based Credit System (CBCS)
- **Total Credits:** 160 credits minimum for graduation
- **CGPA Requirement:** Minimum 5.0 CGPA for graduation

**Credit Distribution:**
- **Mathematics & Basic Sciences:** 25-30 credits
- **Engineering Sciences:** 25-30 credits  
- **Professional Core:** 50-60 credits
- **Professional Electives:** 15-20 credits
- **Open Electives:** 10-15 credits
- **Project Work:** 8-12 credits
- **Internship/Industrial Training:** 2-4 credits

**Evaluation System:**
- **Internal Assessment:** 30% (assignments, quizzes, mid-term exams)
- **External Assessment:** 70% (end-semester examinations)
- **Grading:** 10-point scale (O, A+, A, B+, B, C, P, F)

**Project Requirements:**
- **Minor Project:** 6th semester (2 credits)
- **Major Project:** 7th & 8th semesters (6 credits each)

Would you like to know more about specific aspects of R22 regulations, such as course structure for your department or evaluation criteria?`;
  } else if (regulation === 'R25') {
    answer = `## R25 Regulations (2025) - JNTU Academic Framework

**Overview:**
R25 refers to the 2025 academic regulations for undergraduate programs at JNTU-affiliated institutions, including Vignan University. This is the newer curriculum framework.

**Key Features:**
- **Duration:** 4 years (8 semesters) for B.Tech programs
- **Credit System:** Enhanced Choice Based Credit System (CBCS)
- **Total Credits:** 160-170 credits for graduation
- **CGPA Requirement:** Minimum 5.0 CGPA for graduation

**Enhanced Features:**
- **Industry Integration:** More emphasis on industry-relevant skills
- **Research Component:** Mandatory research methodology course
- **Skill Enhancement:** Additional skill development courses
- **Flexible Electives:** More choice in professional and open electives

**Credit Distribution:**
- **Mathematics & Basic Sciences:** 25-30 credits
- **Engineering Sciences:** 25-30 credits
- **Professional Core:** 50-60 credits
- **Professional Electives:** 20-25 credits
- **Open Electives:** 15-20 credits
- **Project Work:** 10-15 credits
- **Internship/Industrial Training:** 3-5 credits
- **Skill Development:** 5-8 credits

**Evaluation System:**
- **Continuous Assessment:** 40% (assignments, quizzes, mid-term exams, lab work)
- **End-Semester Examination:** 60%
- **Grading:** 10-point scale with enhanced criteria

Would you like specific details about R25 regulations for your Computer Science program or any particular aspect?`;
  } else {
    answer = `## Academic Regulations at Vignan University

**Current Regulation Frameworks:**
- **R22 (2022):** Traditional 4-year B.Tech programs with 160 credits
- **R25 (2025):** Enhanced curriculum with industry focus and 160-170 credits

**Key Differences:**
- R25 has more industry integration and skill development
- R25 includes mandatory research methodology
- R25 offers more flexible elective choices
- R25 has enhanced evaluation criteria

**Common Features:**
- Choice Based Credit System (CBCS)
- Minimum 5.0 CGPA for graduation
- 4-year duration (8 semesters)
- Project work and internship requirements

**For Your Computer Science Program:**
- Follows the same credit structure as other engineering programs
- Includes programming, algorithms, data structures, and software engineering
- Project work focuses on software development and system design

Which specific regulation (R22 or R25) would you like to know more about, or do you have questions about your Computer Science curriculum?`;
  }
  
  // Translate if needed
  if (sourceLang !== 'en') {
    try {
      answer = await translateText(answer, 'en', sourceLang);
    } catch (error) {
      console.log('Regulation answer translation error:', error.message);
    }
  }
  
  return answer;
}

module.exports = { chat, getUserSession, debugUserSessions };


