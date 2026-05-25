import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import './styles.css';

const API_BASE = import.meta.env.VITE_API_BASE || 'http://localhost:5000/api';

export default function Chat() {
  const [messages, setMessages] = useState([]);
  const [events, setEvents] = useState([]);
  const [todos, setTodos] = useState([]);
  const [input, setInput] = useState('');
  const [listening, setListening] = useState(false);
  const [userName, setUserName] = useState('');
  const [userDepartment, setUserDepartment] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [selectedLanguage, setSelectedLanguage] = useState('en');
  const [isSpeaking, setIsSpeaking] = useState(false);
  const boxRef = useRef(null);
  const navigate = useNavigate();

  useEffect(() => {
    if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [messages]);

  useEffect(() => {
    // Get user name from localStorage or fetch from token
    const storedUser = localStorage.getItem('user');
    if (storedUser) {
      const user = JSON.parse(storedUser);
      setUserName(user.name || 'Student');
      setUserDepartment(user.department || '');
    }
    
    // Add welcome message if no messages exist
    if (messages.length === 0) {
      const departmentText = userDepartment ? ` from the ${userDepartment} department` : '';
      const welcomeMsg = {
        role: 'assistant',
        content: `Hello ${userName || 'Student'}${departmentText}! 👋 Welcome to Vignan University Chat Assistant. I'm here to help you with any questions about the university, academics, admissions, or campus life. How can I assist you today?`
      };
      setMessages([welcomeMsg]);
    }
  }, [userName, userDepartment]);

  useEffect(() => {
    // Load events and today's todos
    const token = localStorage.getItem('token');
    fetch(`${API_BASE}/admin/events`, { headers: { Authorization: `Bearer ${token}` } })
      .then(r => r.json()).then(d => setEvents(d.events || [])).catch(() => {});
    fetch(`${API_BASE}/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ message: 'show my todos', sessionId: 'default' }) })
      .then(r => r.json()).then(d => {
        if (Array.isArray(d.todos) && d.todos.length) {
          setTodos(d.todos.map(t => t.title));
        } else {
          const lines = String(d.answer || '').split('\n').filter(l => /^\d+\./.test(l)).map(l => l.replace(/^\d+\.\s*/, ''));
          setTodos(lines);
        }
      }).catch(() => {});
  }, []);

  const handleSignOut = () => {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    navigate('/');
  };

  const speak = (text) => {
    if (isSpeaking) {
      window.speechSynthesis.cancel();
      setIsSpeaking(false);
      return;
    }
    
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = getLanguageCode(selectedLanguage);
    utter.onstart = () => setIsSpeaking(true);
    utter.onend = () => setIsSpeaking(false);
    utter.onerror = () => setIsSpeaking(false);
    
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utter);
  };

  const getLanguageCode = (lang) => {
    const languageMap = {
      'en': 'en-US',
      'hi': 'hi-IN',
      'te': 'te-IN',
      'gu': 'gu-IN',
      'ta': 'ta-IN',
      'kn': 'kn-IN'
    };
    return languageMap[lang] || 'en-US';
  };

  const getLanguageName = (lang) => {
    const languageMap = {
      'en': 'English',
      'hi': 'Hindi',
      'te': 'Telugu',
      'gu': 'Gujarati',
      'ta': 'Tamil',
      'kn': 'Kannada'
    };
    return languageMap[lang] || 'English';
  };

  const startListening = () => {
    if (listening) {
      // Stop listening if already listening
      setListening(false);
      return;
    }
    
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) return alert('Speech recognition not supported');
    const rec = new SpeechRecognition();
    rec.lang = getLanguageCode(selectedLanguage);
    rec.interimResults = false;
    rec.onresult = (e) => {
      const transcript = e.results[0][0].transcript;
      setInput((prev) => (prev ? prev + ' ' : '') + transcript);
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    setListening(true);
    rec.start();
  };

  const send = async () => {
    const content = input.trim();
    if (!content) return;
    
    const userMsg = { role: 'user', content, timestamp: new Date() };
    setMessages((m) => [...m, userMsg]);
    setInput('');
    setIsLoading(true);
    
    try {
      const token = localStorage.getItem('token');
      const res = await fetch(`${API_BASE}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ 
          message: content, 
          sessionId: 'default',
          language: selectedLanguage 
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Chat failed');
      
      const botMsg = { 
        role: 'assistant', 
        content: data.answer, 
        timestamp: new Date() 
      };
      setMessages((m) => [...m, botMsg]);

      if (Array.isArray(data.todos)) {
        // Merge without losing existing; keep unique by title
        setTodos((prev) => {
          const incoming = data.todos.map(t => (typeof t === 'string' ? t : `${t.done ? '✅' : '⬜'} ${t.title}`));
          const set = new Set([...prev, ...incoming]);
          return Array.from(set);
        });
      }
      
      // Update user context if provided
      if (data.userContext) {
        const storedUser = JSON.parse(localStorage.getItem('user') || '{}');
        const updatedUser = { ...storedUser, ...data.userContext };
        localStorage.setItem('user', JSON.stringify(updatedUser));
        
        // Update local state
        if (data.userContext.department) {
          setUserDepartment(data.userContext.department);
        }
      }
      
      // Auto-speak the response
      speak(data.answer);
    } catch (e) {
      const errorMsg = { 
        role: 'assistant', 
        content: `Sorry, I encountered an error: ${e.message}. Please try again.`, 
        timestamp: new Date() 
      };
      setMessages((m) => [...m, errorMsg]);
    } finally {
      setIsLoading(false);
    }
  };

  const formatMessage = (content) => {
    if (!content || content.trim() === '') {
      return <p className="message-line">No content</p>;
    }
    
    // For simple messages without special formatting, just return the content as-is
    const trimmedContent = content.trim();
    
    // Check if it's a simple message (no special formatting characters)
    if (!trimmedContent.includes('\n') && 
        !trimmedContent.startsWith('## ') && 
        !trimmedContent.startsWith('**') && 
        !trimmedContent.startsWith('• ') && 
        !trimmedContent.startsWith('- ') && 
        !/^\d+\.\s/.test(trimmedContent)) {
      return <p className="message-line">{trimmedContent}</p>;
    }
    
    // Enhanced message formatting with markdown-like support for complex messages
    const lines = content.split('\n');
    const formattedLines = [];
    
    lines.forEach((line, index) => {
      const trimmedLine = line.trim();
      
      if (trimmedLine === '') {
        formattedLines.push(<br key={`br-${index}`} />);
        return;
      }
      
      // Handle headers (## Header)
      if (trimmedLine.startsWith('## ')) {
        formattedLines.push(
          <h3 key={index} className="message-header">
            {trimmedLine.substring(3)}
          </h3>
        );
        return;
      }
      
      // Handle bold text (**text**)
      if (trimmedLine.startsWith('**') && trimmedLine.endsWith('**')) {
        formattedLines.push(
          <p key={index} className="message-line message-bold">
            {trimmedLine.substring(2, trimmedLine.length - 2)}
          </p>
        );
        return;
      }
      
      // Handle bullet points
      if (trimmedLine.startsWith('• ') || trimmedLine.startsWith('- ')) {
        formattedLines.push(
          <div key={index} className="message-bullet">
            <span className="bullet-point">•</span>
            <span className="bullet-text">{trimmedLine.substring(2)}</span>
          </div>
        );
        return;
      }
      
      // Handle numbered lists
      if (/^\d+\.\s/.test(trimmedLine)) {
        const match = trimmedLine.match(/^(\d+)\.\s(.+)/);
        if (match) {
          formattedLines.push(
            <div key={index} className="message-numbered">
              <span className="number">{match[1]}.</span>
              <span className="numbered-text">{match[2]}</span>
            </div>
          );
          return;
        }
      }
      
      // Regular paragraph - ensure it's always visible
      formattedLines.push(
        <p key={index} className="message-line">
          {trimmedLine}
        </p>
      );
    });
    
    // If no content was processed, ensure we show something
    if (formattedLines.length === 0) {
      formattedLines.push(
        <p key="fallback" className="message-line">
          {content}
        </p>
      );
    }
    
    return formattedLines;
  };

  const formatTime = (timestamp) => {
    try {
      const date = new Date(timestamp);
      if (isNaN(date.getTime())) {
        return new Date().toLocaleTimeString([], { 
          hour: '2-digit', 
          minute: '2-digit' 
        });
      }
      return date.toLocaleTimeString([], { 
        hour: '2-digit', 
        minute: '2-digit' 
      });
    } catch (error) {
      return new Date().toLocaleTimeString([], { 
        hour: '2-digit', 
        minute: '2-digit' 
      });
    }
  };

  return (
    <div className="chat-page">
      {/* Header */}
      <div className="chat-header">
        <div className="chat-header-content">
          <div className="chat-title-section">
            <div className="chat-logo">
              <div className="logo-icon">🎓</div>
            </div>
            <div className="chat-title">
              <h1>Vignan University Assistant</h1>
              <p>Hello, {userName || 'Student'}{userDepartment ? ` (${userDepartment})` : ''}!</p>
            </div>
          </div>
          <div className="header-controls">
            <div className="language-selector">
              <label htmlFor="language-select">🌐</label>
              <select 
                id="language-select"
                value={selectedLanguage} 
                onChange={(e) => setSelectedLanguage(e.target.value)}
                className="language-dropdown"
              >
                <option value="en">English</option>
                <option value="hi">Hindi</option>
                <option value="te">Telugu</option>
                <option value="gu">Gujarati</option>
                <option value="ta">Tamil</option>
                <option value="kn">Kannada</option>
              </select>
            </div>
            <button className="sign-out-btn" onClick={handleSignOut}>
              <span className="sign-out-icon">🚪</span>
              Sign Out
            </button>
          </div>
        </div>
      </div>

      <div className="chat-layout">
        {/* Left Events Sidebar */}
        <aside className="sidebar-left">
          <div className="section-card">
            <h2 style={{ marginBottom: '0.5rem' }}>📅 Upcoming Events</h2>
            <div className="events-list">
              {events.map(ev => (
                <button key={ev._id} className="event-item" onClick={() => setInput(`Tell me about the event: ${ev.title}.`)} onDoubleClick={() => setInput(prev => (prev ? prev + ' ' : '') + `Tell me about the event: ${ev.title}.`)}>
                  <img src={(ev.imageUrl && ev.imageUrl.trim()) ? ev.imageUrl : (ev.imagePath && ev.imagePath.trim()) ? ev.imagePath : ''} alt={ev.title} className="event-thumb" onError={(e)=>{ e.currentTarget.style.display='none'; }} />
                  <div className="event-meta">
                    <div className="event-title">{ev.title}</div>
                  </div>
                </button>
              ))}
              {events.length === 0 && <div className="muted">No events yet.</div>}
            </div>
          </div>
        </aside>

        {/* Chat Container */}
        <main className="chat-main">
        <div className="chat-messages" ref={boxRef}>
          {messages.map((message, i) => (
            <div key={i} className={`message-container ${message.role}`}>
              <div className="message-bubble">
                <div className="message-content">
                  {message.content ? formatMessage(message.content) : <p className="message-line">No content</p>}
                </div>
                <div className="message-time">
                  {formatTime(message.timestamp)}
                </div>
              </div>
              <div className="message-avatar">
                {message.role === 'user' ? '👤' : '🤖'}
              </div>
            </div>
          ))}
          {isLoading && (
            <div className="message-container assistant">
              <div className="message-bubble">
                <div className="typing-indicator">
                  <span></span>
                  <span></span>
                  <span></span>
                </div>
              </div>
              <div className="message-avatar">🤖</div>
            </div>
          )}
        </div>

        {/* Input Area */}
        <div className="chat-input-container">
          <div className="chat-input-wrapper">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask me anything about Vignan University..."
              onKeyPress={(e) => e.key === 'Enter' && !e.shiftKey && send()}
              className="chat-input-field"
              rows="1"
            />
            <div className="chat-input-actions">
              <button
                className={`voice-btn ${listening ? 'listening' : ''}`}
                onClick={startListening}
                title={listening ? 'Stop Listening' : `Start Voice Input (${getLanguageName(selectedLanguage)})`}
              >
                {listening ? '🔴' : '🎤'}
              </button>
              <button
                className={`speak-btn ${isSpeaking ? 'speaking' : ''}`}
                onClick={() => speak(input || 'Hello')}
                title={isSpeaking ? 'Stop Speaking' : `Speak Text (${getLanguageName(selectedLanguage)})`}
              >
                {isSpeaking ? '⏹️' : '🔊'}
              </button>
              <button
                className="send-btn"
                onClick={send}
                disabled={!input.trim() || isLoading}
                title="Send Message"
              >
                <span className="send-icon">✈️</span>
              </button>
            </div>
          </div>
        </div>
        </main>

        {/* Right To-Do Sidebar */}
        <aside className="sidebar-right">
          <div className="section-card">
            <h2 style={{ marginBottom: '0.5rem' }}>✅ Today's To‑Dos</h2>
            <div className="todos-list">
              {todos.map((t, i) => (
                <div key={i} className="todo-item">{typeof t === 'string' ? t : `${t.done ? '✅' : '⬜'} ${t.title}`}</div>
              ))}
              {todos.length === 0 && <div className="muted">No items for today. Mention your homework to create tasks.</div>}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}






