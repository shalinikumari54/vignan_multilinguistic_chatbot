const fs = require('fs');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const Tesseract = require('tesseract.js');
const { embedText } = require('./gemini');
const axios = require('axios');

// Enhanced PDF extraction with better text processing
async function extractFromPdf(filePath) {
  try {
    const dataBuffer = fs.readFileSync(filePath);
    const data = await pdfParse(dataBuffer);
    
    // Clean and structure the extracted text
    let text = data.text || '';
    
    // Remove excessive whitespace and clean up formatting
    text = text.replace(/\s+/g, ' ').trim();
    
    // Split into logical sections based on common patterns
    const sections = splitIntoSections(text);
    
    return {
      rawText: text,
      sections: sections,
      metadata: {
        pages: data.numpages,
        info: data.info,
        extractedAt: new Date().toISOString()
      }
    };
  } catch (error) {
    console.error('PDF extraction error:', error);
    return { rawText: '', sections: [], metadata: { error: error.message } };
  }
}

// Enhanced DOCX extraction
async function extractFromDocx(filePath) {
  try {
    const { value } = await mammoth.extractRawText({ path: filePath });
    const text = value || '';
    
    // Clean and structure the extracted text
    const cleanedText = text.replace(/\s+/g, ' ').trim();
    const sections = splitIntoSections(cleanedText);
    
    return {
      rawText: cleanedText,
      sections: sections,
      metadata: {
        extractedAt: new Date().toISOString()
      }
    };
  } catch (error) {
    console.error('DOCX extraction error:', error);
    return { rawText: '', sections: [], metadata: { error: error.message } };
  }
}

// Enhanced image extraction with better OCR
async function extractFromImage(filePath, lang = 'eng') {
  try {
    const { data: { text } } = await Tesseract.recognize(filePath, lang);
    const cleanedText = text.replace(/\s+/g, ' ').trim();
    const sections = splitIntoSections(cleanedText);
    
    return {
      rawText: cleanedText,
      sections: sections,
      metadata: {
        extractedAt: new Date().toISOString(),
        language: lang
      }
    };
  } catch (error) {
    console.error('Image extraction error:', error);
    return { rawText: '', sections: [], metadata: { error: error.message } };
  }
}

// Basic URL/article extraction using readability endpoints
async function extractFromUrl(url) {
  try {
    // Try to fetch raw HTML
    const { data } = await axios.get(url, { timeout: 8000, responseType: 'text' });
    const html = String(data || '');
    // Strip tags naively as a baseline; admins are trusted to add academic links
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;|&amp;|&quot;|&lt;|&gt;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const cleanedText = text.slice(0, 200000); // cap to 200k chars
    const sections = splitIntoSections(cleanedText);
    return {
      rawText: cleanedText,
      sections,
      metadata: { extractedAt: new Date().toISOString(), source: url }
    };
  } catch (error) {
    console.error('URL extraction error:', error.message);
    return { rawText: '', sections: [], metadata: { error: error.message } };
  }
}

// Function to split text into logical sections
function splitIntoSections(text) {
  const sections = [];
  
  // Common section patterns for academic documents
  const sectionPatterns = [
    { pattern: /(?:chapter|section|part)\s*\d+[:\-\s]*([^\n]+)/gi, type: 'chapter' },
    { pattern: /(?:introduction|overview|summary|conclusion)/gi, type: 'section' },
    { pattern: /(?:syllabus|curriculum|course\s+outline)/gi, type: 'syllabus' },
    { pattern: /(?:regulation|rule|policy|guideline)/gi, type: 'regulation' },
    { pattern: /(?:credit|cgpa|grade|evaluation|assessment)/gi, type: 'academic' },
    { pattern: /(?:project|assignment|exam|test)/gi, type: 'assessment' }
  ];
  
  // Split by common delimiters
  const paragraphs = text.split(/\n\s*\n/).filter(p => p.trim().length > 0);
  
  let currentSection = { type: 'general', content: '', title: 'Introduction' };
  
  for (const paragraph of paragraphs) {
    let sectionFound = false;
    
    for (const { pattern, type } of sectionPatterns) {
      if (pattern.test(paragraph)) {
        // Save current section if it has content
        if (currentSection.content.trim()) {
          sections.push({ ...currentSection });
        }
        
        // Start new section
        currentSection = {
          type: type,
          content: paragraph.trim(),
          title: extractTitle(paragraph)
        };
        sectionFound = true;
        break;
      }
    }
    
    if (!sectionFound) {
      currentSection.content += (currentSection.content ? '\n\n' : '') + paragraph.trim();
    }
  }
  
  // Add the last section
  if (currentSection.content.trim()) {
    sections.push(currentSection);
  }
  
  return sections;
}

// Function to extract title from text
function extractTitle(text) {
  const lines = text.split('\n');
  const firstLine = lines[0].trim();
  
  // If first line is short and looks like a title, use it
  if (firstLine.length < 100 && /^[A-Z]/.test(firstLine)) {
    return firstLine;
  }
  
  // Otherwise, create a generic title based on content
  if (text.toLowerCase().includes('syllabus')) return 'Syllabus';
  if (text.toLowerCase().includes('regulation')) return 'Regulations';
  if (text.toLowerCase().includes('course')) return 'Course Information';
  if (text.toLowerCase().includes('project')) return 'Project Guidelines';
  
  return 'Document Section';
}

// Function to create knowledge items from extracted content
async function createKnowledgeItems(extractedData, sourceType, sourceName) {
  const knowledgeItems = [];
  
  try {
    // Create main knowledge item from raw text
    const mainEmbedding = await embedText(extractedData.rawText);
    knowledgeItems.push({
      title: `Document: ${sourceName}`,
      content: extractedData.rawText,
      sourceType: sourceType,
      sourceName: sourceName,
      embedding: mainEmbedding,
      metadata: extractedData.metadata
    });
    
    // Create section-specific knowledge items
    for (const section of extractedData.sections) {
      if (section.content.length > 50) { // Only create items for substantial sections
        const sectionEmbedding = await embedText(section.content);
        knowledgeItems.push({
          title: `${section.title} - ${sourceName}`,
          content: section.content,
          sourceType: sourceType,
          sourceName: sourceName,
          embedding: sectionEmbedding,
          metadata: {
            ...extractedData.metadata,
            sectionType: section.type,
            sectionTitle: section.title
          }
        });
      }
    }
    
    return knowledgeItems;
  } catch (error) {
    console.error('Error creating knowledge items:', error);
    return [];
  }
}

module.exports = { 
  extractFromPdf, 
  extractFromDocx, 
  extractFromImage, 
  createKnowledgeItems,
  splitIntoSections,
  extractFromUrl 
};


