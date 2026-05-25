const fs = require('fs');
const path = require('path');
const KnowledgeItem = require('../models/KnowledgeItem');
const { upsertKnowledge } = require('../services/langchainKnowledge');
const FAQ = require('../models/FAQ');
const File = require('../models/File');
const Event = require('../models/Event');
const { upsertEventIntoStore } = require('../services/langchainEvents');
const { extractFromPdf, extractFromDocx, extractFromImage, extractFromUrl, createKnowledgeItems } = require('../services/extract');
const { embedText } = require('../services/gemini');

async function uploadAndIngest(req, res) {
  try {
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'File required' });
    
    // Get category and custom filename from request body or default to 'general'
    const { category = 'general', customFilename } = req.body;
    
    // Use custom filename if provided, otherwise use original name
    const displayName = customFilename || file.originalname;
    
    // Create file record
    const fileRecord = await File.create({
      filename: file.filename,
      originalName: file.originalname,
      displayName: displayName,
      size: file.size,
      mimeType: file.mimetype,
      filePath: file.path,
      category,
      status: 'processing'
    });

    try {
      const filePath = file.path;
      const ext = path.extname(file.originalname).toLowerCase();
      let text = '';
      
      // Extract text based on file type using enhanced extraction
      let extractedData = null;
      if (ext === '.pdf') {
        extractedData = await extractFromPdf(filePath);
      } else if (ext === '.docx') {
        extractedData = await extractFromDocx(filePath);
      } else if (['.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff'].includes(ext)) {
        extractedData = await extractFromImage(filePath);
      } else if (ext === '.txt') {
        const text = fs.readFileSync(filePath, 'utf8');
        extractedData = {
          rawText: text,
          sections: [{ type: 'general', content: text, title: 'Text Document' }],
          metadata: { extractedAt: new Date().toISOString() }
        };
      } else {
        throw new Error(`Unsupported file type: ${ext}`);
      }

      if (!extractedData || !extractedData.rawText || extractedData.rawText.trim().length === 0) {
        throw new Error('No text could be extracted from the file');
      }

      // Update file record with extracted text
      fileRecord.extractedText = extractedData.rawText;
      fileRecord.status = 'processed';
      await fileRecord.save();

      // Create knowledge items using enhanced extraction
      const knowledgeItems = await createKnowledgeItems(extractedData, file.mimetype, file.originalname);
      
      if (knowledgeItems.length === 0) {
        throw new Error('Could not create knowledge items from file');
      }

      // Save all knowledge items to database
      const savedItems = await KnowledgeItem.insertMany(knowledgeItems);
      try { for (const it of savedItems) { await upsertKnowledge(it); } } catch (e) { console.error('LangChain upsert knowledge (upload):', e.message); }
      
      // Update file record with knowledge item IDs
      fileRecord.knowledgeItemIds = savedItems.map(item => item._id);
      await fileRecord.save();

      res.json({ 
        ok: true, 
        fileId: fileRecord._id,
        extractedTextLength: extractedData.rawText.length,
        knowledgeItemsCreated: savedItems.length,
        sections: extractedData.sections.length
      });
    } catch (extractError) {
      fileRecord.status = 'error';
      await fileRecord.save();
      throw extractError;
    }
  } catch (e) {
    console.error('Upload and ingest error:', e);
    res.status(500).json({ error: e.message });
  }
}

async function addFaq(req, res) {
  try {
    const { question, answer, category } = req.body;
    if (!question || !answer || !category) return res.status(400).json({ error: 'Missing fields' });
    
    const embedding = await embedText(question + '\n' + answer);
    
    // Create FAQ record
    const faq = await FAQ.create({ 
      question, 
      answer, 
      category,
      embedding, 
      language: 'en' 
    });
    
    // Create knowledge item for retrieval
    const knowledgeItem = await KnowledgeItem.create({
      title: `FAQ: ${question}`,
      content: answer,
      sourceType: 'faq',
      sourceName: 'admin',
      embedding,
      language: 'en',
    });
    try { await upsertKnowledge(knowledgeItem); } catch (e) { console.error('LangChain upsert knowledge (faq add):', e.message); }
    
    // Link FAQ to knowledge item
    faq.knowledgeItemId = knowledgeItem._id;
    await faq.save();
    
    res.json({ ok: true, id: faq._id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

async function listChats(req, res) {
  const ChatLog = require('../models/ChatLog');
  const { userId, sessionId, groupByUser } = req.query || {};
  const filter = {};
  if (userId) filter.userId = userId;
  if (sessionId) filter.sessionId = sessionId;

  if (String(groupByUser) === 'true') {
    // Group conversations by user with latest session info
    const agg = await ChatLog.aggregate([
      { $match: filter },
      { $sort: { createdAt: -1 } },
      { $limit: 1000 },
      {
        $group: {
          _id: '$userId',
          sessions: { $push: { sessionId: '$sessionId', createdAt: '$createdAt', turns: '$turns' } },
          lastAt: { $first: '$createdAt' }
        }
      },
      { $sort: { lastAt: -1 } }
    ]);
    return res.json({ groups: agg });
  }

  const logs = await ChatLog.find(filter).sort({ createdAt: -1 }).limit(200).lean();
  res.json({ logs });
}

// Get all uploaded files
async function getFiles(req, res) {
  try {
    const files = await File.find().sort({ uploadedAt: -1 }).lean();
    res.json({ files });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

// Get all FAQs
async function getFaqs(req, res) {
  try {
    const faqs = await FAQ.find().sort({ createdAt: -1 }).lean();
    res.json({ faqs });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

// Update FAQ
async function updateFaq(req, res) {
  try {
    const { faqId } = req.params;
    const { question, answer, category } = req.body;
    
    if (!question || !answer || !category) {
      return res.status(400).json({ error: 'Missing fields' });
    }
    
    const faq = await FAQ.findById(faqId);
    if (!faq) {
      return res.status(404).json({ error: 'FAQ not found' });
    }

    // Update FAQ record
    faq.question = question;
    faq.answer = answer;
    faq.category = category;
    
    // Update embedding for the new content
    const embedding = await embedText(question + '\n' + answer);
    faq.embedding = embedding;
    
    await faq.save();

    // Update associated knowledge item
    if (faq.knowledgeItemId) {
      const updated = await KnowledgeItem.findByIdAndUpdate(faq.knowledgeItemId, {
        title: `FAQ: ${question}`,
        content: answer,
        embedding: embedding
      });
      try { if (updated) await upsertKnowledge({ _id: faq.knowledgeItemId, title: `FAQ: ${question}`, content: answer, sourceType: 'faq' }); } catch (e) { console.error('LangChain upsert knowledge (faq update):', e.message); }
    }

    res.json({ ok: true, message: 'FAQ updated successfully', faq });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

// Delete FAQ and its knowledge item
async function deleteFaq(req, res) {
  try {
    const { faqId } = req.params;
    
    const faq = await FAQ.findById(faqId);
    if (!faq) {
      return res.status(404).json({ error: 'FAQ not found' });
    }

    // Delete associated knowledge item
    if (faq.knowledgeItemId) {
      await KnowledgeItem.findByIdAndDelete(faq.knowledgeItemId);
    }

    // Delete FAQ record
    await FAQ.findByIdAndDelete(faqId);

    res.json({ ok: true, message: 'FAQ deleted successfully' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

// Delete a file and its associated knowledge items
async function deleteFile(req, res) {
  try {
    const { fileId } = req.params;
    
    const file = await File.findById(fileId);
    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }

    // Delete associated knowledge items
    if (file.knowledgeItems && file.knowledgeItems.length > 0) {
      await KnowledgeItem.deleteMany({ _id: { $in: file.knowledgeItems } });
    }

    // Delete physical file
    try {
      if (fs.existsSync(file.filePath)) {
        fs.unlinkSync(file.filePath);
      }
    } catch (fileError) {
      console.error('Error deleting physical file:', fileError);
    }

    // Delete file record
    await File.findByIdAndDelete(fileId);

    res.json({ ok: true, message: 'File deleted successfully' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

// Get file details with extracted text
async function getFileDetails(req, res) {
  try {
    const { fileId } = req.params;
    const file = await File.findById(fileId).populate('knowledgeItems');
    
    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }

    res.json({ file });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

// Reprocess a file (extract text again)
async function reprocessFile(req, res) {
  try {
    const { fileId } = req.params;
    const file = await File.findById(fileId);
    
    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }

    file.status = 'processing';
    await file.save();

    try {
      const ext = path.extname(file.originalName).toLowerCase();
      let text = '';
      
      if (ext === '.pdf') {
        text = await extractFromPdf(file.filePath);
      } else if (ext === '.docx') {
        text = await extractFromDocx(file.filePath);
      } else if (['.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff'].includes(ext)) {
        text = await extractFromImage(file.filePath);
      } else if (ext === '.txt') {
        text = fs.readFileSync(file.filePath, 'utf8');
      }

      if (!text || text.trim().length === 0) {
        throw new Error('No text could be extracted from the file');
      }

      // Delete old knowledge items
      if (file.knowledgeItems && file.knowledgeItems.length > 0) {
        await KnowledgeItem.deleteMany({ _id: { $in: file.knowledgeItems } });
      }

      // Create new knowledge items
      const knowledgeItems = [];
      const chunkSize = 2000;
      const overlap = 200;
      
      for (let i = 0; i < text.length; i += chunkSize - overlap) {
        const chunk = text.slice(i, i + chunkSize).trim();
        if (chunk.length < 100) continue;
        
        const embedding = await embedText(chunk);
        const item = await KnowledgeItem.create({
          title: `${file.originalName} - Part ${Math.floor(i / chunkSize) + 1}`,
          content: chunk,
          sourceType: ext.replace('.', '') || 'text',
          sourceName: file.originalName,
          embedding,
          language: 'en',
          sourceFile: file._id
        });
        
        knowledgeItems.push(item._id);
      }

      file.extractedText = text;
      file.knowledgeItems = knowledgeItems;
      file.status = 'processed';
      await file.save();

      res.json({ 
        ok: true, 
        extractedTextLength: text.length,
        knowledgeItemsCreated: knowledgeItems.length
      });
    } catch (extractError) {
      file.status = 'error';
      await file.save();
      throw extractError;
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

// Ingest a URL and create knowledge items
async function ingestUrl(req, res) {
  try {
    const { url, category = 'general', title } = req.body || {};
    if (!url) return res.status(400).json({ error: 'URL required' });

    const extracted = await extractFromUrl(url);
    if (!extracted.rawText || extracted.rawText.length < 50) {
      return res.status(400).json({ error: 'Could not extract meaningful text from URL' });
    }

    const items = await createKnowledgeItems(extracted, 'url', title || url);
    const saved = await KnowledgeItem.insertMany(items.map(i => ({ ...i, category })));
    try { for (const it of saved) { await upsertKnowledge(it); } } catch (e) { console.error('LangChain upsert knowledge (url):', e.message); }

    res.json({ ok: true, knowledgeItemsCreated: saved.length });
  } catch (e) {
    console.error('Ingest URL error:', e);
    res.status(500).json({ error: e.message });
  }
}

// Create an event with optional image (handled by multer at route level)
async function createEvent(req, res) {
  try {
    const { title, description, category = 'general', startsAt, endsAt, imageUrl } = req.body || {};
    if (!title || !description) return res.status(400).json({ error: 'Title and description required' });
    const record = await Event.create({
      title,
      description,
      category,
      startsAt: startsAt ? new Date(startsAt) : undefined,
      endsAt: endsAt ? new Date(endsAt) : undefined,
      imageUrl: imageUrl || undefined,
      imagePath: req.file?.path ? `/api/uploads/${path.basename(req.file.path)}` : undefined
    });
    // Also create a knowledge item so model can reference event details
    try {
      const content = `Event: ${title}\n\nDescription: ${description}\n\nCategory: ${category}\n${startsAt ? `Starts: ${new Date(startsAt).toISOString()}\n` : ''}${endsAt ? `Ends: ${new Date(endsAt).toISOString()}\n` : ''}${(imageUrl || req.file?.path) ? `Image: ${(imageUrl || req.file?.path)}\n` : ''}`;
      const embedding = await embedText(content);
      await KnowledgeItem.create({
        title: `Event: ${title}`,
        content,
        sourceType: 'event',
        sourceName: 'admin',
        embedding,
        language: 'en'
      });
    } catch (embedErr) {
      console.error('Event knowledge create error:', embedErr.message);
    }
    // Upsert into LangChain vector store for retrieval
    try { await upsertEventIntoStore(record); } catch (e) { console.error('LangChain upsert event error:', e.message); }
    res.json({ ok: true, id: record._id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

async function listEvents(_req, res) {
  try {
    const events = await Event.find().sort({ createdAt: -1 }).lean();
    res.json({ events });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

async function deleteEvent(req, res) {
  try {
    const { eventId } = req.params;
    await Event.findByIdAndDelete(eventId);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

module.exports = { 
  uploadAndIngest, 
  addFaq, 
  updateFaq,
  listChats, 
  getFiles, 
  getFaqs,
  deleteFile, 
  deleteFaq,
  getFileDetails, 
  reprocessFile,
  ingestUrl,
  createEvent,
  listEvents,
  deleteEvent
};


