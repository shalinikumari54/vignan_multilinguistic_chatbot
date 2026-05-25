const axios = require('axios');

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 2);
}

function scoreText(query, body) {
  const q = tokenize(query);
  if (!q.length) return 0;
  const content = new Set(tokenize(body));
  const common = q.filter((token) => content.has(token)).length;
  return common / q.length;
}

async function searchVignanWebsite(query, maxResults = 3) {
  const MIN_RELEVANCE = 0.12;
  const urls = [
    'https://vignan.ac.in',
    'https://vignan.ac.in/academics.php',
    'https://vignan.ac.in/admissions.php',
    'https://vignan.ac.in/departments.php',
    'https://vignan.ac.in/placements.php',
    'https://vignan.ac.in/contactus.php'
  ];

  const fetched = await Promise.all(
    urls.map(async (url) => {
      try {
        const response = await axios.get(url, {
          timeout: 8000,
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; CollegeChatbot/1.0)'
          }
        });
        const text = stripHtml(response.data);
        const score = scoreText(query, text);
        const title = (String(response.data).match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || 'Vignan University').trim();
        const snippet = text.slice(0, 420);
        return { title, url, snippet, score };
      } catch (_) {
        return null;
      }
    })
  );

  return fetched
    .filter((item) => item && item.score >= MIN_RELEVANCE)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults)
    .map(({ title, url, snippet }) => ({ title, url, snippet }));
}

// Web search service using a search API (you can use Google Custom Search, Bing, or other APIs)
async function searchWeb(query, maxResults = 5) {
  try {
    // For demo purposes, we'll use a mock search
    // In production, integrate with Google Custom Search API or Bing Search API
    console.log(`Web search query: ${query}`);
    
    // Mock search results for demonstration
    const mockResults = [
      {
        title: "Vignan University Official Website",
        url: "https://vignan.ac.in",
        snippet: "Official website of Vignan University with information about programs, admissions, and campus life."
      },
      {
        title: "JNTU Academic Regulations",
        url: "https://jntu.ac.in/regulations",
        snippet: "Latest academic regulations and curriculum frameworks for JNTU affiliated institutions."
      },
      {
        title: "Computer Science Engineering Syllabus",
        url: "https://example.com/cse-syllabus",
        snippet: "Comprehensive syllabus for Computer Science Engineering programs including R22 and R25 regulations."
      }
    ];
    
    return mockResults.slice(0, maxResults);
  } catch (error) {
    console.error('Web search error:', error);
    return [];
  }
}

// Function to search for specific academic information
async function searchAcademicInfo(query) {
  try {
    const searchQuery = `${query} site:vignan.ac.in OR site:jntu.ac.in OR "Vignan University" OR "JNTU"`;
    return await searchWeb(searchQuery, 3);
  } catch (error) {
    console.error('Academic search error:', error);
    return [];
  }
}

// Function to search for current events or recent information
async function searchCurrentInfo(query) {
  try {
    const searchQuery = `${query} 2024 OR 2025 OR "latest" OR "recent"`;
    return await searchWeb(searchQuery, 3);
  } catch (error) {
    console.error('Current info search error:', error);
    return [];
  }
}

module.exports = { searchWeb, searchAcademicInfo, searchCurrentInfo, searchVignanWebsite };
