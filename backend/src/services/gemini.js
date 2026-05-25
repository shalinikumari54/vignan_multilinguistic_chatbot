const { GoogleGenerativeAI } = require('@google/generative-ai');

const apiKey = process.env.GEMINI_API_KEY || '';
const genAI = new GoogleGenerativeAI(apiKey);

const CHAT_MODEL_CANDIDATES = [
  process.env.GEMINI_MODEL,
  'gemini-2.5-flash',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
  'gemini-1.5-flash-latest',
  'gemini-1.5-pro-latest'
].filter(Boolean);

async function generateChatResponse(messages) {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured');
  }
  
  // Filter out system messages and convert to Gemini format
  const history = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ 
      role: m.role === 'assistant' ? 'model' : 'user', 
      parts: [{ text: m.content }] 
    }));
  
  // If there was a system message, prepend it to the first user message
  const systemMessage = messages.find((m) => m.role === 'system');
  if (systemMessage && history.length > 0 && history[0].role === 'user') {
    history[0].parts[0].text = `${systemMessage.content}\n\n${history[0].parts[0].text}`;
  }
  
  let lastError = null;
  for (const modelName of CHAT_MODEL_CANDIDATES) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        generationConfig: {
          temperature: 0.7,
          topK: 40,
          topP: 0.95,
          maxOutputTokens: 1024,
        }
      });
      const result = await model.generateContent({ contents: history });
      const text = result?.response?.text?.() || '';
      if (text.trim()) return text;
      lastError = new Error(`Empty response from model ${modelName}`);
    } catch (error) {
      lastError = error;
      const message = String(error?.message || '').toLowerCase();
      const shouldTryNext = message.includes('not found') || message.includes('404') || message.includes('unsupported') || message.includes('permission');
      if (!shouldTryNext) break;
    }
  }

  throw lastError || new Error('Unable to generate response from any Gemini model candidate');
}

async function embedText(text) {
  const model = genAI.getGenerativeModel({ model: 'embedding-001' });
  const safe = String(text || '').substring(0, 8000);
  const result = await model.embedContent(safe);
  const embedding = result?.embedding?.values || [];
  return embedding;
}

async function embedMany(chunks) {
  const model = genAI.getGenerativeModel({ model: 'embedding-001' });
  const inputs = (chunks || []).map(c => ({ content: String(c || '').substring(0, 8000) }));
  if (inputs.length === 0) return [];
  const result = await model.batchEmbedContents({ requests: inputs });
  const vectors = result?.embeddings?.map(e => e.values) || [];
  return vectors;
}

module.exports = { generateChatResponse, embedText, embedMany };


