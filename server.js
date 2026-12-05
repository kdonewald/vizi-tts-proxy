// Vizi server v7.8.9: verified CAGED facts + Just Talk isolation + follow-up detection + grouped SF whitelist + 900-char display text.
const express = require('express');
const https   = require('https');
const crypto  = require('crypto');
const app     = express();

// ─── CORS ────────────────────────────────────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'X-Vizi-Text, X-Vizi-Commands, X-Vizi-Transcript, X-Vizi-Timing, X-Vizi-More');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// ─── multer ──────────────────────────────────────────────────────────────────
let multer;
try { multer = require('multer'); } catch(e) { multer = null; }
const upload = multer ? multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } }) : null;

// ─── Keep-Alive agent for Google APIs ────────────────────────────────────────
const googleAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 4,
  keepAliveMsecs: 30000
});

// ─── Conversation History ────────────────────────────────────────────────────
const MAX_HISTORY    = 6;
const HISTORY_TTL_MS = 10 * 60 * 1000;

let conversationHistory = [];
let lastActivityTime    = Date.now();

function addToHistory(role, content) {
  conversationHistory.push({ role, content });
  if (conversationHistory.length > MAX_HISTORY) {
    conversationHistory = conversationHistory.slice(-MAX_HISTORY);
  }
  lastActivityTime = Date.now();
}

function getHistory() {
  if (Date.now() - lastActivityTime > HISTORY_TTL_MS) {
    console.log('History TTL expired — resetting conversation');
    conversationHistory = [];
  }
  return conversationHistory;
}

// ─── Song Sessions ────────────────────────────────────────────────────────────
const sessions = {};
const SESSION_TTL_MS = 30 * 60 * 1000;

function cleanOldSessions() {
  const now = Date.now();
  for (const id in sessions) {
    if (now - sessions[id].createdAt > SESSION_TTL_MS) delete sessions[id];
  }
}

function createSession(songTitle = '') {
  cleanOldSessions();
  const id = crypto.randomBytes(3).toString('hex').toUpperCase();
  sessions[id] = {
    status: 'waiting',
    createdAt: Date.now(),
    songTitle,
    type: null,
    chords: [],
    progression: '',
    progressions: [],
    tabTokens: [],
    rawText: '',
    capo: 0,
    key: '',
    timeSignature: '',
    strummingPattern: '',
    suggestedBpm: null,
    error: null
  };
  return id;
}

// ─── Raw body parser ─────────────────────────────────────────────────────────
app.use((req, res, next) => {
  if (req.headers['content-type'] && req.headers['content-type'].includes('multipart/form-data')) {
    return next();
  }

  let data = '';
  req.on('data', chunk => { data += chunk; });

  req.on('end', () => {
    req.rawBody = data;
    console.log('RAW BODY:', JSON.stringify(data.slice(0, 300)));

    let cleaned = data.trim();

    if (cleaned.startsWith('text: ')) {
      cleaned = cleaned.slice(6);
    } else if (cleaned.startsWith('text=')) {
      cleaned = decodeURIComponent(cleaned.slice(5).replace(/\+/g, ' '));
    }

    cleaned = cleaned.replace(/[\r\n]+/g, ' ');

    try {
      req.body = JSON.parse(cleaned);
      return next();
    } catch(e) {}

    req.body = { text: cleaned };
    next();
  });
});

// ─── Environment Variables ──────────────────────────────────────────────────
const GOOGLE_API_KEY    = process.env.GOOGLE_API_KEY;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const YOUTUBE_API_KEY   = process.env.YOUTUBE_API_KEY;
const VOICE_NAME        = process.env.VOICE_NAME || 'en-US-Neural2-F';
const LANGUAGE_CODE     = 'en-US';
const CLAUDE_MODEL      = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';

// Join all text blocks; tolerates non-text blocks (e.g. thinking) appearing first.
function extractClaudeText(parsed) {
  const blocks = parsed && Array.isArray(parsed.content) ? parsed.content : [];
  return blocks
    .filter(b => b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('');
}

const SYSTEM_PROMPT     = process.env.SYSTEM_PROMPT     || 'You are Vizi, an AI guitar tutor.';
const REMINDER_PROMPT   = process.env.REMINDER_PROMPT   || '';
const SONG_PROMPT       = process.env.SONG_PROMPT       || '';
const STRUMMING_PROMPT  = process.env.STRUMMING_PROMPT  || '';
const SOLOING_PROMPT    = process.env.SOLOING_PROMPT    || '';
const CURRICULUM_PROMPT = process.env.CURRICULUM_PROMPT || '';

// ─── Anthropic prompt caching ────────────────────────────────────────────────
function buildSystemText(mode) {
  let systemText = SYSTEM_PROMPT;

  if (mode === 'song' && SONG_PROMPT) {
    systemText = SYSTEM_PROMPT + '\n\n' + SONG_PROMPT;
  } else if (mode === 'strumming' && STRUMMING_PROMPT) {
    systemText = SYSTEM_PROMPT + '\n\n' + STRUMMING_PROMPT;
  } else if (mode === 'soloing' && SOLOING_PROMPT) {
    systemText = SYSTEM_PROMPT + '\n\n' + SOLOING_PROMPT;
  } else if (mode === 'talk' || mode === 'general') {
    systemText =
      SYSTEM_PROMPT +
      (REMINDER_PROMPT ? '\n\n' + REMINDER_PROMPT : '') +
      (CURRICULUM_PROMPT ? '\n\n' + CURRICULUM_PROMPT : '');
  }

  return systemText;
}

// V7.8.5: Question-specific guitar facts and Just Talk isolation are current-turn only.
// This does not change the selected teaching mode, curriculum, progress, or history.
const CAGED_ROOT_REFERENCE = Object.freeze({
  E: { string: 'Low E', offset: 0 },
  A: { string: 'A', offset: 0 },
  C: { string: 'A', offset: 3 },
  G: { string: 'Low E', offset: 3 },
  D: { string: 'D', offset: 0 }
});

function addQuestionSpecificGuitarFacts(systemText, userMessage) {
  const text = String(userMessage || '');
  const asksAboutRoot =
    /\b(root|route|tonic)\b/i.test(text) ||
    /\b(?:same|that)\s+(?:exact\s+)?question\b/i.test(text);
  if (!asksAboutRoot) return systemText;

  const shapeMatch = text.match(/\b([EACGD])(?:[\s-]*shape(?:d)?)\b/i);
  if (!shapeMatch) return systemText;

  const shape = shapeMatch[1].toUpperCase();
  const fact = CAGED_ROOT_REFERENCE[shape];
  if (!fact) return systemText;

  const relation = fact.offset === 0
    ? `The chord root is on the ${fact.string} string at the same fret as the ${shape}-shape position.`
    : `The chord root is on the ${fact.string} string three frets ABOVE the ${shape}-shape position. Root fret = shape-position fret + 3.`;

  const examples = shape === 'C'
    ? 'Examples: C-shape F has shape position 5 and root F at A-string fret 8; C-shape C is open/position 0 and its root C is at A-string fret 3.'
    : shape === 'G'
      ? 'Examples: G-shape C has shape position 5 and root C at Low-E fret 8; G-shape G is open/position 0 and its root G is at Low-E fret 3. Never say G-shape C at position 5 has its root at Low-E fret 6.'
      : '';

  return systemText + '\n\n' +
    'QUESTION-SPECIFIC VERIFIED GUITAR FACTS — USE FOR THIS QUESTION\n' +
    `The student explicitly asked about the root in the ${shape}-shape form. ` +
    `${relation} ` +
    (examples ? `${examples} ` : '') +
    'The CAGED table number is the shape/command position; it is not automatically the root fret. ' +
    'The letter C in “C shape” names the form, not the chord root. If the student names only a shape and no chord/root or fret position, give only the root-string and relative-position rule; do not invent a chord name or absolute fret. ' +
    'For example, C-shape position 5 is F major, with root F at A-string fret 8; C major in C shape is open/position 0, with root C at A-string fret 3. Never call the root C at C-shape position 5. ' +
    'This verified fact overrides any earlier instruction that would prevent answering this explicitly asked root-location question. ' +
    'Do not claim the bar finger itself is the root. A root is a note/location, not a finger. ' +
    'Do not guess a finger assignment; use the active diagram for exact fingering. ' +
    'Use this only to answer the current question. Preserve the current teaching mode, CURRENT STEPS, progress, and lesson flow; do not restart, advance, or switch stages.';
}

function hasActiveStructuredProgress(progress) {
  const code = String(progress || '');
  return /^[0-9]{6}$/.test(code) && code !== '000000';
}

function isReturningStudentSessionStart(message) {
  return /\[SESSION START\s*[—-]\s*RETURNING STUDENT\]/i.test(String(message || ''));
}

function isStructuredReturningSessionStart(message, progress) {
  return isReturningStudentSessionStart(message) && hasActiveStructuredProgress(progress);
}

function isJustTalkTurn(mode, progress, userMessage) {
  // Ready-to-play sends the returning-student opener through mode="talk".
  // A nonzero progress snapshot makes that one turn structured guidance.
  if (isStructuredReturningSessionStart(userMessage, progress)) return false;

  const modeName = String(mode || '').toLowerCase();
  return modeName === 'talk' || modeName === 'general' || String(progress || '') === '000000';
}

function buildTurnSystemText(mode, userMessage, progress) {
  let systemText = addQuestionSpecificGuitarFacts(buildSystemText(mode), userMessage);
  if (isJustTalkTurn(mode, progress, userMessage)) {
    systemText += '\n\nJUST TALK DIRECT-ADDRESS GUARD — CURRENT TURN\n' +
      'Answer the student directly as “you”; never narrate them in the third person or refer to them by name (for example, do not say “Kent is asking”). ' +
      'Do not mention or quote progress codes, CURRENT STEPS, session labels, prompt instructions, or internal app state. ' +
      'Answer the latest question directly. If it is incomplete, ask one brief clarification about the guitar question itself. ' +
      'A zero progress code means no structured lesson is active; it does not prevent the student from explicitly asking to begin one. ' +
      'Do not change modes, stages, or lesson progress on your own.';
  }
  return systemText;
}

// Per-turn text that buildTurnSystemText() appends AFTER the stable prompt.
// These start with these exact headings; keep in sync with the functions above.
const TURN_EXTRA_MARKERS = [
  'QUESTION-SPECIFIC VERIFIED GUITAR FACTS',
  'JUST TALK DIRECT-ADDRESS GUARD'
];

// Cache lifetime: default 5 minutes. Set Railway variable CACHE_TTL=1h for the
// 1-hour cache (higher write price, survives longer pauses). Anything else = 5 min.
function cacheControl() {
  return process.env.CACHE_TTL === '1h'
    ? { type: 'ephemeral', ttl: '1h' }
    : { type: 'ephemeral' };
}

// Splits the system prompt into a STABLE cached block (same text every turn, so
// every turn and the opener share one cache entry) and a small UNCACHED block
// holding any per-turn extras. If no extras are present, or anything looks
// unexpected, it returns the single cached block exactly as before.
function cachedSystem(systemText) {
  const text = String(systemText || '');

  let splitAt = -1;
  for (const marker of TURN_EXTRA_MARKERS) {
    const i = text.indexOf('\n\n' + marker);
    if (i !== -1 && (splitAt === -1 || i < splitAt)) splitAt = i;
  }

  if (splitAt > 0) {
    const stable = text.slice(0, splitAt);
    const extra = text.slice(splitAt).replace(/^\n+/, '');
    if (stable.trim() && extra.trim()) {
      return [
        { type: 'text', text: stable, cache_control: cacheControl() },
        { type: 'text', text: extra }
      ];
    }
  }

  return [
    {
      type: 'text',
      text,
      cache_control: cacheControl()
    }
  ];
}

function logClaudeCache(label, usage) {
  if (!usage) return;

  console.log(
    `[${label}] Claude cache — created:${usage.cache_creation_input_tokens || 0} ` +
    `read:${usage.cache_read_input_tokens || 0} ` +
    `uncachedInput:${usage.input_tokens || 0} ` +
    `output:${usage.output_tokens || 0}`
  );
}

// V7.8.3: Clean only student-facing speech; NEVER change ESP32 commands.
// Remove common Markdown presentation marks before display, history, and TTS.
function cleanSpokenFormatting(value) {
  return String(value || '')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/\*+/g, '')
    .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*[-•]\s+(?=\S)/g, '$1')
    .replace(/`+/g, '')
    .replace(/(?<=\w)_(?=\w)/g, ' ')
    .replace(/_+/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// ─── Pipe response parser ────────────────────────────────────────────────────
function parsePipeResponse(fullText) {
  const raw = String(fullText || '');
  const firstPipe = raw.indexOf('|');

  // No pipe: preserve all text as speech and let normalization add the pipe.
  if (firstPipe < 0) {
    return {
      spoken: raw.trim(),
      commands: '',
      trailingSpoken: '',
      rawPipeCount: 0
    };
  }

  const spokenBeforePipe = raw.slice(0, firstPipe).trim();
  const afterFirstPipe = raw.slice(firstPipe + 1);

  // Only the first line after the first pipe can be a hardware command.
  // Everything after that line is treated as accidental trailing speech,
  // never as an ESP32 command.
  const newlineMatch = afterFirstPipe.match(/\r?\n/);
  let commandLine = afterFirstPipe;
  let trailing = '';

  if (newlineMatch) {
    const idx = newlineMatch.index;
    commandLine = afterFirstPipe.slice(0, idx);
    trailing = afterFirstPipe.slice(idx + newlineMatch[0].length);
  }

  // A second pipe is never allowed to create a second command. Treat any
  // material around later pipes as trailing speech.
  const secondPipeInCommand = commandLine.indexOf('|');
  if (secondPipeInCommand >= 0) {
    trailing =
      commandLine.slice(secondPipeInCommand + 1) +
      (trailing ? '\n' + trailing : '');
    commandLine = commandLine.slice(0, secondPipeInCommand);
  }

  trailing = trailing.replace(/\|/g, ' ').trim();

  const spoken = [spokenBeforePipe, trailing]
    .filter(Boolean)
    .join('\n\n')
    .trim();

  return {
    spoken,
    commands: commandLine.trim(),
    trailingSpoken: trailing,
    rawPipeCount: (raw.match(/\|/g) || []).length
  };
}

function normalizedPipeResponse(spoken, commands) {
  const cleanSpoken = cleanSpokenFormatting(String(spoken || '').replace(/\|/g, ' '));
  const cleanCommands = String(commands || '').replace(/\|/g, ' ').trim();
  return cleanCommands ? `${cleanSpoken} | ${cleanCommands}` : `${cleanSpoken} |`;
}


// V5.2: Recover a valid hardware command that Claude accidentally placed on
// the spoken side of the pipe. Recovery is intentionally conservative: only
// the entire spoken field or its final physical line may be promoted, and the
// candidate must already pass the normal command whitelist below.
function recoverMisplacedViziCommand(parsedPipe) {
  const out = { ...parsedPipe, commandRecovered: false };
  if (String(out.commands || '').trim()) return out;

  const spoken = String(out.spoken || '').trim();
  if (!spoken) return out;

  const lines = spoken.split(/\r?\n/);
  const candidate = String(lines[lines.length - 1] || '').trim();
  if (!candidate || !isAllowedViziCommand(candidate)) return out;

  // If Claude returned only the command before the pipe, keep TTS usable with
  // a short neutral acknowledgement. Otherwise remove only the final command
  // line from speech.
  const remaining = lines.slice(0, -1).join('\n').trim();
  out.spoken = remaining || 'Here you go.';
  out.commands = candidate;
  out.commandRecovered = true;
  return out;
}

// ─── Vizi command validator ──────────────────────────────────────────────────
// Claude controls the conversation; this layer controls what is allowed to
// reach the ESP32. Invalid or stage-owned commands are converted to an empty
// command while preserving Vizi's spoken response.
function userExplicitlyAskedForDisplay(text) {
  const t = String(text || '').toLowerCase();
  // A short "yes/sure/okay" accepts Vizi's immediately preceding offer to show something.
  if (isShortContinuationCue(t)) return true;
  // Includes -ing/-s forms: speech-to-text often hears "showing me" for "show me".
  if (/\b(show(?:s|ing)?|display(?:s|ing)?|light(?:s|ing)?|led|l\.e\.d|fretboard|put .* on)\b/.test(t)) return true;
  // Re-show / replay requests, and STT mishearing "light them up" as "like them up".
  return /\b(again|once more|one more time|repeat|replay|play|bring (?:it|them|that|those)? ?up|pull (?:it|them|that|those)? ?up|let me see|like (?:them|it|that|those) up|lite)\b/.test(t);
}

function structuredStageFromSteps(steps) {
  const s = String(steps || '').trim();
  if (!s) return '';

  // CURRENT STEPS is a semicolon-separated list in a fixed category order.
  // The active structured stage is the category whose value is NOT
  // "not started". Do not simply take the first category (usually Warm-up).
  const entries = s.split(';');
  for (const entry of entries) {
    const m = entry.trim().match(
      /^(Warm-up|Warmup|Strumming|Theory|Song|Chords|Soloing)\s*=\s*(.+)$/i
    );
    if (!m) continue;
    if (/^not started$/i.test(m[2].trim())) continue;
    return m[1].toLowerCase().replace('warmup', 'warm-up');
  }

  return '';
}

function isAllowedViziCommand(command) {
  const c = String(command || '').trim();
  if (!c) return true;

  // Curriculum/stage words are never ESP32 commands.
  if (/^(WARM-?UP|SONG|SOLOING|STRUMMING|THEORY|STAGE|OPEN|PROGRESS|LESSON|PRACTICE)\b/i.test(c)) {
    return false;
  }

  // System controls.
  if (/^(OFF|TEST|RESET|CANCEL|SLOWER|FASTER)$/i.test(c)) return true;
  if (/^HOLD\s+(ON|OFF)$/i.test(c)) return true;
  if (/^CAPO\s+(?:OFF|(?:[0-9]|1[0-3]))$/i.test(c)) return true;
  if (/^FRET\s+(?:[0-9]|1[0-3])$/i.test(c)) return true;

  // String / note / scale display commands.
  if (/^STRING\s+(?:LE|A|D|G|B|HE)$/i.test(c)) return true;
  if (/^STRINGS\s+[\[(].+[\])]$/i.test(c)) return true;
  if (/^NOTES\s+[\[(].+[\])]$/i.test(c)) return true;
  // Firmware (v4.2.12) reads SCALE tokens flexibly: type words (major/minor/pent/pentatonic/blues,
  // e.g. "major pent", "minor pentatonic"), then optional ALL | SHAPES | SHAPE n [n n ...].
  if (/^SCALE\s+[A-G](?:#|b)?(?:\s+(?:major|minor|pent|pentatonic|blues)){1,3}(?:\s+(?:ALL|SHAPES|SHAPE\s+[1-5](?:\s+[1-5]){0,4}))?$/i.test(c)) return true;
  if (/^S(?:He|B|G|D|A|Le)(?:[0-9]|1[0-3])$/i.test(c)) return true;
  // V7.8.8: grouped (simultaneous) or sequenced SF tokens, e.g. (SA3,SD2,SG0,SB3,SHe0) or [SG5,SG7,SG9].
  if (/^[\[(]\s*S(?:He|B|G|D|A|Le)(?:[0-9]|1[0-3])(?:\s*,\s*S(?:He|B|G|D|A|Le)(?:[0-9]|1[0-3]))*\s*[\])]$/i.test(c)) return true;

  // Triads and CAGED/bar shapes.
  if (/^TRIAD\s+(?:HE|B|G|D|A|LE)\s+[A-G](?:#|b)?m?$/i.test(c)) return true;
  if (/^(?:E|A|D)\s+SHAPE\s+[A-G](?:#|b)?m?(?:\s+PLAY)?$/i.test(c)) return true;
  if (/^(?:C|G)\s+SHAPE\s+[A-G](?:#|b)?(?:\s+PLAY)?$/i.test(c)) return true;

  // Power chords: named root+string or movable shape demo.
  if (/^CHORD\s+P\s+(?:[A-G](?:#|b)?(?:LE|A|D|G|B)|(?:LE|A|D|G|B)\s+PLAY)$/i.test(c)) return true;

  // Named/open chord. Keep this intentionally compact so prose such as
  // "CHORD Em PLAY and then..." cannot pass through.
  if (/^CHORD\s+[A-G](?:#|b)?(?:m|6|7|m7|maj7|add9|sus2|sus4|dim|aug|9|11|13)?$/i.test(c)) return true;

  // CHORDS is the firmware's sequence container. Require brackets/parentheses
  // and reject obvious prose punctuation/question text.
  if (/^CHORDS\s+[\[(].+[\])]$/i.test(c) && !/[?]/.test(c)) return true;

  return false;
}

function validateViziCommands(commands, context = {}) {
  const raw = String(commands || '').trim();
  if (!raw) return { commands: '', blocked: false, reason: '' };

  const stage = structuredStageFromSteps(context.steps);
  const explicitDisplay = userExplicitlyAskedForDisplay(context.userMessage);

  // These structured stages own their visual/practice behavior. A direct
  // student request such as "show me E minor pentatonic shape one" overrides
  // this suppression and may use a normal hardware command.
  if (!explicitDisplay && ['warm-up', 'strumming', 'theory'].includes(stage)) {
    return {
      commands: '',
      blocked: true,
      reason: `structured-${stage}-stage-owns-hardware`
    };
  }

  if (!isAllowedViziCommand(raw)) {
    return { commands: '', blocked: true, reason: 'not-in-command-whitelist' };
  }

  return { commands: raw, blocked: false, reason: '' };
}

// V5.2: Short acknowledgements are continuations of the immediately preceding
// assistant offer, not fresh requests for curriculum routing. This helper is
// deliberately narrow so mastery phrases such as “I've got this” still use
// normal structured-stage progress handling.
function isShortContinuationCue(text) {
  const t = String(text || '')
    .toLowerCase()
    .replace(/[.!?,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return /^(?:yes|yeah|yep|sure|okay|ok|go ahead|do it|show me|let's go|lets go|let's do it|lets do it|sure go ahead|okay show me|ok show me)$/.test(t);
}

// P5: prepend the student's progress code to the CURRENT user turn only.
function injectProgress(messages, progress, steps, mode) {
  const modeName = String(mode || '').toLowerCase();
  const progressCode = String(progress || '');
  if (!progressCode || !/^[0-9]{6}$/.test(progressCode)) return messages;
  if (!messages.length) return messages;

  const i = messages.length - 1;
  if (typeof messages[i].content !== 'string') return messages;

  const originalUserText = messages[i].content;
  const structuredSessionStart = isStructuredReturningSessionStart(originalUserText, progressCode);
  if (((modeName === 'talk' || modeName === 'general') && !structuredSessionStart) || progressCode === '000000') {
    return messages;
  }

  const continuation = isShortContinuationCue(originalUserText);

  let header = `PROGRESS: ${progress}.`;

  if (continuation) {
    header +=
      `\nCONVERSATION CONTINUATION — HARD: This short reply accepts/continues the ` +
      `immediately preceding assistant offer. Resolve it from conversation history first. ` +
      `Do NOT use CURRENT STEPS to replace that pending offer, start Warm-up, jump categories, ` +
      `or ask permission again. If the pending offer was a specific valid fretboard display, ` +
      `execute that exact display now.`;
  }

  if (steps && typeof steps === 'string' && steps.trim()) {
    header +=
      `\nCURRENT STEPS (already resolved from the code — teach THESE exact steps; ` +
      `do NOT re-derive them from the digits, and never say a step number aloud): ` +
      `${steps.trim().slice(0, 600)}`;
  }

  messages[i] = {
    ...messages[i],
    content: header + '\n' + messages[i].content
  };

  return messages;
}

// The returning-student opener is the one talk-mode turn that carries PROGRESS and
// CURRENT STEPS. injectProgress only edits a per-request copy, so history kept the raw
// opener and later turns ("let's keep going from there") saw Vizi's own reply naming
// specific lessons with no source, and Vizi "corrected" itself. Keep the injected
// header on that one history entry so the provenance stays visible.
function persistStructuredStartHeader(messages, progress) {
  const i = messages.length - 1;
  const h = conversationHistory.length - 1;
  if (i < 0 || h < 0) return;
  const raw = conversationHistory[h];
  if (!raw || raw.role !== 'user' || typeof raw.content !== 'string') return;
  if (!isStructuredReturningSessionStart(raw.content, String(progress || ''))) return;
  if (typeof messages[i].content === 'string' && messages[i].content !== raw.content) {
    conversationHistory[h] = { ...raw, content: messages[i].content };
  }
}

// ─── Fretboard command relay ─────────────────────────────────────────────────
let fretboardQueue = [];
const FRETBOARD_QUEUE_MAX = 50;

function enqueueFretboardCommands(commandsStr) {
  if (!commandsStr) return;

  commandsStr.split('|').forEach(c => {
    // Defensive cleanup: an ESP32 command must never contain trailing prose.
    // Keep only the first physical line of each queued command.
    const cmd = c.split(/\r?\n/)[0].trim();
    if (!cmd) return;

    if (/^(OPEN|PROGRESS)\b/i.test(cmd)) return;

    if (/^SCALE\b/i.test(cmd)) {
      fretboardQueue.push('HOLD ON');
    }

    fretboardQueue.push(cmd);
  });

  if (fretboardQueue.length > FRETBOARD_QUEUE_MAX) {
    fretboardQueue = fretboardQueue.slice(-FRETBOARD_QUEUE_MAX);
  }
}

app.get('/fretboard-poll', (req, res) => {
  const command = fretboardQueue.shift() || null;

  if (command) {
    console.log(
      '[FRETBOARD POLL] sending:',
      command,
      '| remaining:',
      fretboardQueue.length
    );
  }

  res.json({
    command,
    remaining: fretboardQueue.length
  });
});

app.post('/fretboard-command', (req, res) => {
  const command = req.body && req.body.command;

  console.log(
    '[FRETBOARD COMMAND] received:',
    command || '(empty)'
  );

  if (!command) {
    return res.status(400).json({ error: 'Missing command' });
  }

  enqueueFretboardCommands(command);

  console.log(
    '[FRETBOARD COMMAND] queue now:',
    JSON.stringify(fretboardQueue)
  );

  res.json({
    status: 'queued',
    command,
    queued: fretboardQueue.length
  });
});

app.post('/fretboard-clear', (req, res) => {
  const cleared = fretboardQueue.length;
  fretboardQueue = [];

  console.log(`[fretboard-clear] Flushed ${cleared} queued command(s)`);

  res.json({
    status: 'ok',
    cleared
  });
});

app.get('/fretboard-clear', (req, res) => {
  const cleared = fretboardQueue.length;
  fretboardQueue = [];

  console.log(
    `[fretboard-clear GET] Flushed ${cleared} queued command(s)`,
    '| user-agent:',
    req.get('user-agent') || '',
    '| referer:',
    req.get('referer') || '',
    '| ip:',
    req.ip || ''
  );

  res.json({
    status: 'ok',
    cleared
  });
});

// ─── Health ──────────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status: 'Vizi TTS Proxy running',
    voice: VOICE_NAME,
    model: CLAUDE_MODEL,
    claudeReady: !!ANTHROPIC_API_KEY,
    youtubeReady: !!YOUTUBE_API_KEY,
    historyLength: conversationHistory.length,
    historyIdleSecs: Math.floor((Date.now() - lastActivityTime) / 1000),
    activeSessions: Object.keys(sessions).length,
    multerReady: !!multer,
    songPromptReady: !!SONG_PROMPT,
    fretboardQueued: fretboardQueue.length
  });
});

// ─── Reset ───────────────────────────────────────────────────────────────────
app.post('/reset', (req, res) => {
  conversationHistory = [];
  lastActivityTime = Date.now();

  console.log('Conversation history reset via POST');

  res.json({
    status: 'ok',
    message: 'Conversation history cleared'
  });
});

app.get('/reset', (req, res) => {
  conversationHistory = [];
  lastActivityTime = Date.now();

  console.log('Conversation history reset via GET');

  res.json({
    status: 'ok',
    message: 'Conversation history cleared'
  });
});

// ─── Vizi isolated QA test endpoint ───────────────────────────────────────────
// TESTING ONLY: Uses the same Vizi prompts/model as production, but keeps its
// own conversation history and NEVER calls TTS or queues commands to the guitar.
const viziTestSessions = new Map();
const VIZI_TEST_MAX_HISTORY = 20;
const VIZI_TEST_TTL_MS = 30 * 60 * 1000;

function getViziTestHistory(sessionId) {
  const id = String(sessionId || 'default').slice(0, 80);
  const now = Date.now();
  let session = viziTestSessions.get(id);

  if (!session || now - session.lastActivity > VIZI_TEST_TTL_MS) {
    session = { history: [], lastActivity: now };
    viziTestSessions.set(id, session);
  }

  session.lastActivity = now;
  return session.history;
}

app.post('/vizi-test', (req, res) => {
  let message = req.body && req.body.message;
  const mode = (req.body && req.body.mode) || 'general';
  const sessionId = (req.body && req.body.sessionId) || 'default';
  const reset = !!(req.body && req.body.reset);

  if (!message) {
    return res.status(400).json({ error: 'Missing message' });
  }

  if (!ANTHROPIC_API_KEY) {
    return res.status(500).json({ error: 'ANTHROPIC_API_KEY not set' });
  }

  message = String(message).replace(/[\r\n]+/g, ' ').trim();
  const history = getViziTestHistory(sessionId);

  if (reset) history.length = 0;
  history.push({ role: 'user', content: message });
  if (history.length > VIZI_TEST_MAX_HISTORY) {
    history.splice(0, history.length - VIZI_TEST_MAX_HISTORY);
  }

  const messages = history.map(m => ({ ...m }));
  injectProgress(
    messages,
    req.body && req.body.progress,
    req.body && req.body.steps,
    mode
  );

  const systemText = buildTurnSystemText(mode, message, req.body && req.body.progress);
  const referenceContextApplied = systemText.includes('QUESTION-SPECIFIC VERIFIED GUITAR FACTS');
  const claudeBody = JSON.stringify({
    model: CLAUDE_MODEL,
    max_tokens: 4000,
    system: cachedSystem(systemText),
    messages
  });

  const options = {
    hostname: 'api.anthropic.com',
    path: '/v1/messages',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'Content-Length': Buffer.byteLength(claudeBody)
    }
  };

  const claudeReq = https.request(options, claudeRes => {
    let data = '';
    claudeRes.on('data', chunk => { data += chunk; });
    claudeRes.on('end', () => {
      try {
        const parsed = JSON.parse(data);
        if (claudeRes.statusCode !== 200) {
          history.pop();
          return res.status(claudeRes.statusCode).json({
            error: 'Claude API error',
            detail: parsed
          });
        }

        logClaudeCache('vizi-test', parsed.usage);
        const contentBlocks = Array.isArray(parsed.content) ? parsed.content : [];
        const textBlocks = contentBlocks.filter(
          block => block && block.type === 'text' && typeof block.text === 'string'
        );
        const rawFullText = textBlocks.map(block => block.text).join('');

        if (!rawFullText.trim()) {
          history.pop();
          const contentTypes = contentBlocks.map(block => block && block.type || 'unknown');
          console.error('[vizi-test] Claude response contained no text block', {
            model: parsed.model || 'unknown',
            stop_reason: parsed.stop_reason || 'unknown',
            contentTypes
          });
          return res.status(502).json({
            error: 'Claude response contained no text block',
            model: parsed.model || null,
            stop_reason: parsed.stop_reason || null,
            contentTypes
          });
        }

        const parsedPipe = parsePipeResponse(rawFullText);
        const recoveredPipe = recoverMisplacedViziCommand(parsedPipe);
        const spoken = cleanSpokenFormatting(recoveredPipe.spoken);
        const rawCommands = recoveredPipe.commands;
        const validation = validateViziCommands(rawCommands, {
          mode,
          steps: req.body && req.body.steps,
          userMessage: message
        });
        const commands = validation.commands;
        const fullText = normalizedPipeResponse(spoken, commands);

        // Store the normalized response so later turns see the same safe format
        // that the product actually uses.
        history.push({ role: 'assistant', content: fullText });
        if (history.length > VIZI_TEST_MAX_HISTORY) {
          history.splice(0, history.length - VIZI_TEST_MAX_HISTORY);
        }

        // IMPORTANT: test route intentionally does NOT call
        // enqueueFretboardCommands() and does NOT call TTS.
        res.json({
          test: true,
          sessionId: String(sessionId),
          fullText,
          rawFullText,
          spoken,
          commands,
          rawCommands,
          commandBlocked: validation.blocked,
          commandBlockReason: validation.reason,
          pipeCount: (fullText.match(/\|/g) || []).length,
          rawPipeCount: parsedPipe.rawPipeCount,
          commandRecovered: recoveredPipe.commandRecovered,
          responseNormalized: fullText !== rawFullText.trim(),
          referenceContextApplied,
          justTalkContextApplied: systemText.includes('JUST TALK DIRECT-ADDRESS GUARD'),
          progressContextInjected: Boolean(
            req.body && req.body.progress &&
            String(req.body.progress) !== '000000' &&
            String(mode || '').toLowerCase() !== 'talk'
          ),
          historyLength: history.length
        });
      } catch (err) {
        history.pop();
        res.status(500).json({ error: 'Parse error', detail: err.message });
      }
    });
  });

  claudeReq.on('error', err => {
    history.pop();
    res.status(500).json({ error: 'Claude request failed', detail: err.message });
  });

  claudeReq.write(claudeBody);
  claudeReq.end();
});

app.post('/vizi-test-reset', (req, res) => {
  const sessionId = String((req.body && req.body.sessionId) || 'default').slice(0, 80);
  viziTestSessions.delete(sessionId);
  res.json({ status: 'ok', sessionId, message: 'Vizi test conversation cleared' });
});

// ─── Spoken chord normalization ──────────────────────────────────────────────
function speakableChords(text) {
  if (!text) return text;

  const NOTE = '[A-G](?:#|b)?';

  const numWord = {
    '2': 'two',
    '4': 'four',
    '5': 'five',
    '6': 'six',
    '7': 'seven',
    '9': 'nine',
    '11': 'eleven',
    '13': 'thirteen'
  };

  const acc = n =>
    n.replace('#', ' sharp').replace(/b$/, ' flat');

  const spell = (note, q) => {
    let out = acc(note);

    switch (q) {
      case 'm':
        out += ' minor';
        break;
      case 'm7':
        out += ' minor seven';
        break;
      case 'maj7':
        out += ' major seven';
        break;
      case 'add9':
        out += ' add nine';
        break;
      case 'sus2':
        out += ' suspended two';
        break;
      case 'sus4':
        out += ' suspended four';
        break;
      case 'dim':
        out += ' diminished';
        break;
      case 'aug':
        out += ' augmented';
        break;
      case undefined:
      case '':
        break;
      default:
        out += ' ' + (numWord[q] || q);
        break;
    }

    return out;
  };

  const QUAL =
    '(?:maj7|m7|add9|sus2|sus4|dim|aug|m|7|6|9|11|13)';

  text = text.replace(
    new RegExp('\\b(' + NOTE + ')(' + QUAL + ')?\\/(' + NOTE + ')\\b', 'g'),
    (_, a, q, b) => spell(a, q) + ' over ' + acc(b)
  );

  text = text.replace(
    new RegExp('\\b(' + NOTE + ')(' + QUAL + ')\\b', 'g'),
    (_, a, q) => spell(a, q)
  );

  text = text.replace(/\b([A-G])#/g, '$1 sharp');
  text = text.replace(/\b([A-G])b\b/g, '$1 flat');

  return text;
}

// ─── Google TTS helper ───────────────────────────────────────────────────────
function synthesize(text, res) {
  text = speakableChords(cleanSpokenFormatting(text));

  console.log('Synthesizing:', text.slice(0, 80));

  if (!GOOGLE_API_KEY) {
    return res.status(500).json({
      error: 'GOOGLE_API_KEY not set'
    });
  }

  const requestBody = JSON.stringify({
    input: { text },
    voice: {
      languageCode: LANGUAGE_CODE,
      name: VOICE_NAME
    },
    audioConfig: {
      audioEncoding: 'MP3'
    }
  });

  const options = {
    hostname: 'texttospeech.googleapis.com',
    path:
      '/v1/text:synthesize?key=' +
      encodeURIComponent(GOOGLE_API_KEY),
    method: 'POST',
    agent: googleAgent,
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(requestBody)
    }
  };

  const googleReq = https.request(options, googleRes => {
    let data = '';

    googleRes.on('data', chunk => {
      data += chunk;
    });

    googleRes.on('end', () => {
      try {
        const parsed = JSON.parse(data);

        if (!parsed.audioContent) {
          console.error(
            'TTS error response:',
            JSON.stringify(parsed)
          );

          return res.status(500).json({
            error: 'No audio returned',
            detail: parsed
          });
        }

        const audioBuffer = Buffer.from(
          parsed.audioContent,
          'base64'
        );

        res.set({
          'Content-Type': 'audio/mpeg',
          'Content-Length': audioBuffer.length,
          'Cache-Control': 'no-cache'
        });

        res.send(audioBuffer);
      } catch (err) {
        res.status(500).json({
          error: 'Parse error',
          detail: err.message
        });
      }
    });
  });

  googleReq.on('error', err => {
    res.status(500).json({
      error: 'Google TTS request failed',
      detail: err.message
    });
  });

  googleReq.write(requestBody);
  googleReq.end();
}

// ─── Promise TTS helper ──────────────────────────────────────────────────────
function synthesizeToBuffer(text) {
  text = speakableChords(cleanSpokenFormatting(text));

  return new Promise((resolve, reject) => {
    if (!GOOGLE_API_KEY) {
      return reject(
        new Error('GOOGLE_API_KEY not set')
      );
    }

    const requestBody = JSON.stringify({
      input: { text },
      voice: {
        languageCode: LANGUAGE_CODE,
        name: VOICE_NAME
      },
      audioConfig: {
        audioEncoding: 'MP3'
      }
    });

    const options = {
      hostname: 'texttospeech.googleapis.com',
      path:
        '/v1/text:synthesize?key=' +
        encodeURIComponent(GOOGLE_API_KEY),
      method: 'POST',
      agent: googleAgent,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(requestBody)
      }
    };

    const googleReq = https.request(options, googleRes => {
      let data = '';

      googleRes.on('data', chunk => {
        data += chunk;
      });

      googleRes.on('end', () => {
        try {
          const parsed = JSON.parse(data);

          if (!parsed.audioContent) {
            return reject(
              new Error('No audio returned from TTS')
            );
          }

          resolve(
            Buffer.from(
              parsed.audioContent,
              'base64'
            )
          );
        } catch (err) {
          reject(err);
        }
      });
    });

    googleReq.on('error', err => reject(err));

    googleReq.write(requestBody);
    googleReq.end();
  });
}

// ─── STT silence trim (latency) ──────────────────────────────────────────────
// Set Railway variable STT_TRIM=1 to turn on. Anything else = old behavior.
// Google STT time grows with clip length, and the app records a lot of silence
// around the speech. This trims LEADING/TRAILING silence only (never the middle)
// from raw 16-bit PCM before it goes to Google, keeping generous padding.
// Anything unexpected returns the original audio untouched.
const STT_TRIM_FRAME_MS = 20;
const STT_TRIM_LEAD_PAD_MS = 300;   // kept before the first speech
const STT_TRIM_TAIL_PAD_MS = 600;   // kept after the last speech (soft word endings)
const STT_TRIM_MIN_SAVE_MS = 500;   // not worth touching if we save less than this

function trimSilencePcm(base64Audio, sampleRate) {
  const original = { content: base64Audio, info: null };

  try {
    const rate = Number(sampleRate) || 16000;
    const buf = Buffer.from(base64Audio, 'base64');
    const frameSamples = Math.max(1, Math.round(rate * STT_TRIM_FRAME_MS / 1000));
    const totalSamples = Math.floor(buf.length / 2);
    const frames = Math.floor(totalSamples / frameSamples);
    if (frames < 40) return original; // under ~0.8s: leave alone

    const rms = new Array(frames);
    for (let f = 0; f < frames; f++) {
      let sum = 0;
      const base = f * frameSamples;
      for (let i = 0; i < frameSamples; i++) {
        const s = buf.readInt16LE((base + i) * 2);
        sum += s * s;
      }
      rms[f] = Math.sqrt(sum / frameSamples);
    }

    // Noise floor = quietest 10% of frames; speech must clearly rise above it.
    const sorted = rms.slice().sort((a, b) => a - b);
    const noiseFloor = sorted[Math.floor(frames * 0.1)];
    const threshold = Math.max(150, noiseFloor * 3);

    let first = -1;
    let last = -1;
    for (let f = 0; f < frames; f++) {
      if (rms[f] > threshold) {
        if (first === -1) first = f;
        last = f;
      }
    }
    if (first === -1) return original; // never heard speech: don't guess

    const leadFrames = Math.ceil(STT_TRIM_LEAD_PAD_MS / STT_TRIM_FRAME_MS);
    const tailFrames = Math.ceil(STT_TRIM_TAIL_PAD_MS / STT_TRIM_FRAME_MS);
    const startFrame = Math.max(0, first - leadFrames);
    const endFrame = Math.min(frames - 1, last + tailFrames);

    const savedMs = (startFrame + (frames - 1 - endFrame)) * STT_TRIM_FRAME_MS;
    if (savedMs < STT_TRIM_MIN_SAVE_MS) return original;

    const slice = buf.subarray(
      startFrame * frameSamples * 2,
      (endFrame + 1) * frameSamples * 2
    );

    return {
      content: slice.toString('base64'),
      info: {
        beforeMs: Math.round(frames * STT_TRIM_FRAME_MS),
        afterMs: Math.round((endFrame - startFrame + 1) * STT_TRIM_FRAME_MS),
        threshold: Math.round(threshold),
        noiseFloor: Math.round(noiseFloor)
      }
    };
  } catch (err) {
    console.warn('[STT_TRIM] skipped:', err.message);
    return original;
  }
}

// ─── Split TTS (latency) ─────────────────────────────────────────────────────
// Set Railway variable TTS_SPLIT=1 to turn on. Anything else = old behavior.
// Splits a long spoken reply at a sentence boundary near the middle, synthesizes
// both halves IN PARALLEL, and joins the MP3s into one response (no client change).
// Any problem falls back to the original single-call path.
const TTS_SPLIT_MIN_TOTAL = 150; // shorter replies are not split
const TTS_SPLIT_MIN_PART  = 40;  // every piece must be at least this long
const TTS_SPLIT_TARGET    = 140; // aim for pieces of about this many characters
const TTS_SPLIT_MAX_PARTS = 3;   // never more than this many parallel TTS calls

function splitSpokenForTts(text) {
  const s = String(text || '');
  if (s.length < TTS_SPLIT_MIN_TOTAL) return null;

  // Every sentence end (. ! ?) followed by whitespace and a capital letter/quote.
  const re = /[.!?]["')\]]?\s+(?=["'(\[]?[A-Z])/g;
  const boundaries = [];
  let m;
  while ((m = re.exec(s)) !== null) {
    boundaries.push(m.index + m[0].length);
  }
  if (!boundaries.length) return null;

  const wanted = Math.min(
    TTS_SPLIT_MAX_PARTS,
    Math.max(2, Math.ceil(s.length / TTS_SPLIT_TARGET))
  );

  // Pick cut points nearest to evenly spaced targets, keeping every piece long enough.
  const cuts = [];
  let prev = 0;
  for (let k = 1; k < wanted; k++) {
    const ideal = (s.length * k) / wanted;
    const piecesLeftAfter = wanted - k; // pieces still needed after this cut
    let best = null;
    for (const b of boundaries) {
      if (b - prev < TTS_SPLIT_MIN_PART) continue;
      if (s.length - b < TTS_SPLIT_MIN_PART * piecesLeftAfter) continue;
      if (!best || Math.abs(b - ideal) < Math.abs(best - ideal)) best = b;
    }
    if (best === null) break; // not enough safe cut points: use fewer pieces
    cuts.push(best);
    prev = best;
  }
  if (!cuts.length) return null;

  const parts = [];
  let start = 0;
  for (const c of cuts) {
    parts.push(s.slice(start, c).trim());
    start = c;
  }
  parts.push(s.slice(start).trim());
  return parts.filter(Boolean);
}

async function synthesizeSpoken(text) {
  if (process.env.TTS_SPLIT !== '1') {
    return synthesizeToBuffer(text);
  }

  const parts = splitSpokenForTts(text);
  if (!parts) {
    return synthesizeToBuffer(text);
  }

  try {
    const t0 = Date.now();
    const buffers = await Promise.all(parts.map(p => synthesizeToBuffer(p)));
    console.log(
      '[TTS_SPLIT] parts:', parts.map(p => p.length).join('+'),
      'ms:', Date.now() - t0
    );
    return Buffer.concat(buffers);
  } catch (err) {
    console.warn('[TTS_SPLIT] failed, falling back to single call:', err.message);
    return synthesizeToBuffer(text);
  }
}

// ─── Chunked playback (latency, Stage 1) ─────────────────────────────────────
// Needs BOTH: the client sends chunked:true AND Railway has TTS_SPLIT=1.
// The reply goes back as soon as the FIRST sentence is synthesized. The rest is
// synthesized in parallel and fetched by the client from /vizi-audio-more/:id
// while the first sentence plays. Old clients never send chunked, so they get
// the normal single audio file.
const pendingMoreAudio = new Map(); // id -> { promise, restText }
const MORE_AUDIO_TTL_MS = 90 * 1000;

function firstSentenceSplit(text) {
  const s = String(text || '');
  if (s.length < TTS_SPLIT_MIN_TOTAL) return null;

  const re = /[.!?]["')\]]?\s+(?=["'(\[]?[A-Z])/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const cut = m.index + m[0].length;
    const first = s.slice(0, cut).trim();
    const rest = s.slice(cut).trim();
    if (first.length < TTS_SPLIT_MIN_PART) continue;    // too short: extend to next sentence
    if (rest.length < TTS_SPLIT_MIN_PART) return null;  // nothing worth deferring
    return { first, rest };
  }
  return null;
}

async function synthesizeFirstThenMore(text) {
  const parts = firstSentenceSplit(text);
  if (!parts) {
    return { audio: await synthesizeSpoken(text), moreId: null };
  }

  const restParts = splitSpokenForTts(parts.rest) || [parts.rest];

  // Start everything at once; only the first piece is awaited here.
  const firstPromise = synthesizeToBuffer(parts.first);
  const restPromises = restParts.map(p => synthesizeToBuffer(p));
  restPromises.forEach(p => p.catch(() => {})); // errors are handled when the client asks

  let first;
  try {
    first = await firstPromise;
  } catch (err) {
    console.warn('[TTS_CHUNK] first piece failed, using single call:', err.message);
    return { audio: await synthesizeToBuffer(text), moreId: null };
  }

  const moreId = crypto.randomBytes(8).toString('hex');
  pendingMoreAudio.set(moreId, {
    promise: Promise.all(restPromises).then(bufs => Buffer.concat(bufs)),
    restText: parts.rest
  });
  const timer = setTimeout(() => pendingMoreAudio.delete(moreId), MORE_AUDIO_TTL_MS);
  if (timer.unref) timer.unref();

  console.log('[TTS_CHUNK] first:', parts.first.length, 'chars; rest pieces:',
    restParts.map(p => p.length).join('+'));
  return { audio: first, moreId };
}

// ─── Claude streaming (latency, Stage 2) ─────────────────────────────────────
// Needs ALL of: Railway CLAUDE_STREAM=1, Railway TTS_SPLIT=1, and the client
// sending chunked:true AND stream:true. Claude's answer is read as it is
// written; the moment the FIRST sentence is complete it is sent to TTS and
// returned, while the rest of the answer keeps arriving. Everything that needs
// the whole answer (command parsing/validation, history, fretboard queue) runs
// when the stream ends, and the full text + commands travel with the
// follow-up /vizi-audio-more response. If no early sentence is found (short
// answers) the turn behaves exactly like the normal path.
function findEarlyFirstSentence(text) {
  const pipe = text.indexOf('|');
  const scan = pipe >= 0 ? text.slice(0, pipe) : text; // never speak the command side
  const re = /[.!?]["')\]]?\s+(?=["'(\[]?[A-Z])/g;
  let m;
  while ((m = re.exec(scan)) !== null) {
    const first = scan.slice(0, m.index + m[0].length).trim();
    if (first.length < TTS_SPLIT_MIN_PART) continue;   // too short: extend to next sentence
    if (isAllowedViziCommand(first)) return null;      // a command, not speech
    return first;
  }
  return null;
}

// Returns { early, done }.
//  early: resolves with the first complete sentence as soon as one is confirmed,
//         or null if the stream ends without one; rejects on error before either.
//  done:  resolves with { text, usage, stop_reason, blocks } when the stream ends.
function startClaudeStream(claudeBody) {
  let earlySettled = false, resolveEarly, rejectEarly;
  const early = new Promise((res, rej) => {
    resolveEarly = v => { if (!earlySettled) { earlySettled = true; res(v); } };
    rejectEarly  = e => { if (!earlySettled) { earlySettled = true; rej(e); } };
  });

  const done = new Promise((resolve, reject) => {
    const fail = err => { rejectEarly(err); reject(err); };

    const apiReq = https.request({
      hostname: 'api.anthropic.com',
      path: '/v1/messages',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'Content-Length': Buffer.byteLength(claudeBody)
      }
    }, apiRes => {
      if (apiRes.statusCode !== 200) {
        let d = '';
        apiRes.on('data', c => { d += c; });
        apiRes.on('end', () => {
          console.error('Claude stream HTTP error body:', d.slice(0, 300));
          fail(new Error('Claude error: ' + apiRes.statusCode));
        });
        return;
      }

      let buf = '', text = '', usage = {}, stopReason = '', finished = false;
      const blocks = [];
      apiRes.setEncoding('utf8');

      const handle = j => {
        switch (j.type) {
          case 'message_start':
            usage = Object.assign({}, j.message && j.message.usage);
            break;
          case 'content_block_start':
            blocks.push(j.content_block && j.content_block.type);
            break;
          case 'content_block_delta':
            if (j.delta && j.delta.type === 'text_delta' && typeof j.delta.text === 'string') {
              text += j.delta.text;
              if (!earlySettled) {
                const first = findEarlyFirstSentence(text);
                if (first) resolveEarly(first);
              }
            }
            break;
          case 'message_delta':
            if (j.delta && j.delta.stop_reason) stopReason = j.delta.stop_reason;
            if (j.usage) usage = Object.assign({}, usage, j.usage);
            break;
          case 'message_stop':
            finished = true;
            break;
          case 'error':
            fail(new Error('Claude stream error: ' + JSON.stringify(j.error || j).slice(0, 200)));
            break;
        }
      };

      apiRes.on('data', chunk => {
        buf += chunk.replace(/\r\n/g, '\n');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const ev = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = ev.split('\n').find(l => l.startsWith('data:'));
          if (!line) continue;
          let j;
          try { j = JSON.parse(line.slice(5).trim()); } catch (e) { continue; }
          handle(j);
        }
      });

      apiRes.on('end', () => {
        if (!finished && !text) return fail(new Error('Claude stream ended with no content'));
        resolveEarly(null);
        resolve({ text, usage, stop_reason: stopReason, blocks });
      });
      apiRes.on('error', fail);
    });

    apiReq.on('error', fail);
    apiReq.write(claudeBody);
    apiReq.end();
  });

  done.catch(() => {});   // handled by callers; avoids unhandled-rejection noise
  early.catch(() => {});
  return { early, done };
}

// Streamed turn: first sentence goes out now; the rest follows via /vizi-audio-more.
async function respondStreamedTurn(req, res, ctx) {
  const { s, firstText, transcript, mode, tHandlerStart, tSttStart, tSttEnd, tClaudeStart } = ctx;
  const tFirst = Date.now();
  const firstClean = cleanSpokenFormatting(firstText);

  const firstAudioP = synthesizeToBuffer(firstClean);
  firstAudioP.catch(() => {});

  // Finish the turn in the background — same steps as the normal path.
  const metaP = s.done.then(r => {
    const tClaudeEnd = Date.now();
    logClaudeCache('stt-claude-tts', r.usage);
    console.log('stop_reason:', r.stop_reason, 'blocks:', r.blocks.join(','));
    console.log('stt-claude-tts Claude:', r.text.slice(0, 80));

    const parsedPipe = parsePipeResponse(r.text);
    const recoveredPipe = recoverMisplacedViziCommand(parsedPipe);
    const spoken = cleanSpokenFormatting(recoveredPipe.spoken);
    const rawCommands = recoveredPipe.commands;
    const validation = validateViziCommands(rawCommands, {
      mode,
      steps: req.body && req.body.steps,
      userMessage: transcript
    });
    const commands = validation.commands;
    addToHistory('assistant', normalizedPipeResponse(spoken, commands));
    if (validation.blocked) {
      console.warn('[VIZI COMMAND BLOCKED]', validation.reason, '| raw:', rawCommands);
    }
    enqueueFretboardCommands(commands);
    console.log('[STREAM] claude: first sentence', (tFirst - tClaudeStart) + 'ms, complete',
      (tClaudeEnd - tClaudeStart) + 'ms');
    return { spoken, commands };
  });
  metaP.catch(err => {
    console.error('Claude stream failed after first sentence:', err.message);
    conversationHistory.pop();
  });

  const restP = metaP.then(async m => {
    let rest = '';
    if (m.spoken.startsWith(firstClean)) {
      rest = m.spoken.slice(firstClean.length).trim();
    } else {
      console.warn('[STREAM] first sentence not a prefix of final text; rest not spoken');
    }
    if (!rest) return { audio: Buffer.alloc(0), spoken: m.spoken, commands: m.commands };

    const parts = splitSpokenForTts(rest) || [rest];
    let bufs;
    try {
      bufs = await Promise.all(parts.map(p => synthesizeToBuffer(p)));
    } catch (err) {
      console.warn('[STREAM] rest pieces failed, using single call:', err.message);
      bufs = [await synthesizeToBuffer(rest)];
    }
    console.log('[STREAM] first:', firstClean.length, 'chars; rest pieces:',
      parts.map(p => p.length).join('+'));
    return { audio: Buffer.concat(bufs), spoken: m.spoken, commands: m.commands };
  });
  restP.catch(() => {});

  let firstAudio;
  try {
    firstAudio = await firstAudioP;
  } catch (err) {
    // First piece failed: wait for the whole turn and answer the normal way.
    console.warn('[STREAM] first piece TTS failed, falling back:', err.message);
    try {
      const m = await metaP;
      const audio = await synthesizeSpoken(m.spoken);
      res.set({
        'Content-Type': 'audio/mpeg',
        'Content-Length': audio.length,
        'X-Vizi-Transcript': encodeURIComponent(transcript.substring(0, 200)),
        'X-Vizi-Text': encodeURIComponent(m.spoken.substring(0, 900)),
        'X-Vizi-Commands': encodeURIComponent(m.commands.substring(0, 500)),
        'Cache-Control': 'no-cache'
      });
      return res.send(audio);
    } catch (err2) {
      return res.status(500).json({ error: 'TTS failed', detail: err2.message });
    }
  }

  const moreId = crypto.randomBytes(8).toString('hex');
  // Derived promises get a no-op catch so a failure can never become an
  // unhandled rejection (which would crash the server); /vizi-audio-more
  // still sees the rejection when it awaits them.
  const audioOut = restP.then(r => r.audio);
  const metaOut  = restP.then(r => ({ spoken: r.spoken, commands: r.commands }));
  audioOut.catch(() => {});
  metaOut.catch(() => {});
  pendingMoreAudio.set(moreId, {
    promise: audioOut,
    meta: metaOut,
    streamed: true,
    restText: ''
  });
  const timer = setTimeout(() => pendingMoreAudio.delete(moreId), MORE_AUDIO_TTL_MS);
  if (timer.unref) timer.unref();

  const tEnd = Date.now();
  const timing = {
    total: tEnd - tHandlerStart,
    stt: tSttEnd - tSttStart,
    claude: tFirst - tClaudeStart,   // time until the FIRST sentence was ready
    tts: tEnd - tFirst,
    streamed: true
  };
  console.log('stt-claude-tts complete (streamed) — transcript:', transcript, 'first:', firstClean.slice(0, 60));
  console.log('stt-claude-tts timing:', timing);

  res.set({
    'Content-Type': 'audio/mpeg',
    'Content-Length': firstAudio.length,
    'X-Vizi-Transcript': encodeURIComponent(transcript.substring(0, 200)),
    'X-Vizi-Text': encodeURIComponent(firstClean.substring(0, 900)),
    'X-Vizi-Commands': '',
    'X-Vizi-Timing': encodeURIComponent(JSON.stringify(timing)),
    'X-Vizi-More': moreId,
    'Cache-Control': 'no-cache'
  });
  return res.send(firstAudio);
}

app.get('/vizi-audio-more/:id', async (req, res) => {
  const entry = pendingMoreAudio.get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'expired' });
  pendingMoreAudio.delete(req.params.id);

  let audio;
  let meta = null;
  try {
    audio = await entry.promise;
    if (entry.meta) meta = await entry.meta;
  } catch (err) {
    if (entry.streamed) {
      console.warn('[STREAM] follow-up failed:', err.message);
      return res.status(500).json({ error: 'stream failed' });
    }
    console.warn('[TTS_CHUNK] rest failed, retrying once:', err.message);
    try {
      audio = await synthesizeToBuffer(entry.restText);
    } catch (err2) {
      return res.status(500).json({ error: 'TTS failed' });
    }
  }

  const headers = { 'Cache-Control': 'no-cache' };
  if (meta) {
    headers['X-Vizi-Text'] = encodeURIComponent(meta.spoken.substring(0, 900));
    headers['X-Vizi-Commands'] = encodeURIComponent(meta.commands.substring(0, 500));
  }

  // Nothing left to say (the rest of the answer was only a command): headers only.
  if (!audio.length) {
    res.set(headers);
    return res.status(204).end();
  }

  headers['Content-Type'] = 'audio/mpeg';
  headers['Content-Length'] = audio.length;
  res.set(headers);
  res.send(audio);
});

app.get('/tts', (req, res) => {
  const text = req.query.text;

  if (!text) {
    return res.status(400).json({
      error: 'Missing text parameter'
    });
  }

  synthesize(text, res);
});

app.post('/tts', (req, res) => {
  let text;

  if (typeof req.body === 'string') {
    try {
      text = JSON.parse(req.body).text;
    } catch(e) {
      text = req.body;
    }
  } else {
    text = req.body && req.body.text;
  }

  if (!text) {
    return res.status(400).json({
      error: 'Missing text parameter'
    });
  }

  synthesize(text, res);
});

// ─── Claude + TTS combined ───────────────────────────────────────────────────
app.post('/claude-tts', (req, res) => {
  let message = req.body && req.body.message;
  const mode  = req.body && req.body.mode;

  console.log(
    'POST /claude-tts mode:',
    mode,
    'message:',
    message && message.slice(0, 80)
  );

  if (!message) {
    return res.status(400).json({
      error: 'Missing message'
    });
  }

  if (!ANTHROPIC_API_KEY) {
    return res.status(500).json({
      error: 'ANTHROPIC_API_KEY not set'
    });
  }

  if (!GOOGLE_API_KEY) {
    return res.status(500).json({
      error: 'GOOGLE_API_KEY not set'
    });
  }

  message = message
    .replace(/[\r\n]+/g, ' ')
    .trim();

  const systemText = buildTurnSystemText(mode, message, req.body && req.body.progress);

  getHistory();
  addToHistory('user', message);

  const messages = [...conversationHistory];

  injectProgress(
    messages,
    req.body && req.body.progress,
    req.body && req.body.steps,
    mode
  );
  persistStructuredStartHeader(messages, req.body && req.body.progress);

  const claudeBody = JSON.stringify({
    model: CLAUDE_MODEL,
    max_tokens: 4000,
    system: cachedSystem(systemText),
    messages
  });

  const claudeOptions = {
    hostname: 'api.anthropic.com',
    path: '/v1/messages',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'Content-Length': Buffer.byteLength(claudeBody)
    }
  };

  const claudeReq = https.request(
    claudeOptions,
    claudeRes => {
      let data = '';

      claudeRes.on('data', chunk => {
        data += chunk;
      });

      claudeRes.on('end', async () => {
        try {
          const parsed = JSON.parse(data);

          if (claudeRes.statusCode !== 200) {
            conversationHistory.pop();

            return res
              .status(claudeRes.statusCode)
              .json({
                error: 'Claude API error',
                detail: parsed
              });
          }

          logClaudeCache(
            'claude-tts',
            parsed.usage
          );

          console.log('stop_reason:', parsed.stop_reason, 'blocks:', (parsed.content || []).map(b => b.type).join(','));

          const rawFullText =
            extractClaudeText(parsed);

          const parsedPipe = parsePipeResponse(rawFullText);
          const recoveredPipe = recoverMisplacedViziCommand(parsedPipe);
          const spoken = cleanSpokenFormatting(recoveredPipe.spoken);
          const rawCommands = recoveredPipe.commands;

          const validation = validateViziCommands(rawCommands, {
            mode,
            steps: req.body && req.body.steps,
            userMessage: message
          });
          const commands = validation.commands;
          const fullText = normalizedPipeResponse(spoken, commands);

          addToHistory(
            'assistant',
            fullText
          );

          console.log(
            'claude-tts response:',
            fullText.slice(0, 80)
          );

          if (validation.blocked) {
            console.warn('[VIZI COMMAND BLOCKED]', validation.reason, '| raw:', rawCommands);
          }

          enqueueFretboardCommands(
            commands
          );

          if (!spoken) {
            return res.status(500).json({
              error: 'Empty spoken text'
            });
          }

          try {
            const audioBuffer =
              await synthesizeSpoken(spoken);

            res.set({
              'Content-Type': 'audio/mpeg',
              'Content-Length':
                audioBuffer.length,
              'X-Vizi-Text':
                encodeURIComponent(
                  spoken.substring(0, 900)
                ),
              'X-Vizi-Commands':
                encodeURIComponent(
                  commands.substring(0, 500)
                ),
              'Cache-Control': 'no-cache'
            });

            res.send(audioBuffer);
          } catch (ttsErr) {
            res.status(500).json({
              error: 'TTS failed',
              detail: ttsErr.message
            });
          }
        } catch (err) {
          conversationHistory.pop();

          res.status(500).json({
            error: 'Parse error',
            detail: err.message
          });
        }
      });
    }
  );

  claudeReq.on('error', err => {
    conversationHistory.pop();

    res.status(500).json({
      error: 'Claude request failed',
      detail: err.message
    });
  });

  claudeReq.write(claudeBody);
  claudeReq.end();
});

// ─── STT + Claude + TTS ──────────────────────────────────────────────────────
app.post('/stt-claude-tts', async (req, res) => {
  const tHandlerStart = Date.now();

  const audioContent =
    req.body && req.body.audio;

  const sampleRate =
    (req.body && req.body.sampleRate) ||
    17000;

  const mode =
    (req.body && req.body.mode) ||
    'general';

  console.log(
    'POST /stt-claude-tts sampleRate:',
    sampleRate,
    'audioLen:',
    audioContent && audioContent.length
  );

  if (!audioContent) {
    return res.status(400).json({
      error: 'Missing audio content'
    });
  }

  if (!GOOGLE_API_KEY) {
    return res.status(500).json({
      error: 'GOOGLE_API_KEY not set'
    });
  }

  if (!ANTHROPIC_API_KEY) {
    return res.status(500).json({
      error: 'ANTHROPIC_API_KEY not set'
    });
  }

  // ── Step 1: STT ──
  const tSttStart = Date.now();

  let transcript = '';
  let tSttEnd = null;

  try {
    let sttAudio = audioContent;
    if (process.env.STT_TRIM === '1') {
      const trimmed = trimSilencePcm(audioContent, sampleRate);
      sttAudio = trimmed.content;
      if (trimmed.info) {
        console.log(
          '[STT_TRIM]',
          trimmed.info.beforeMs + 'ms →',
          trimmed.info.afterMs + 'ms',
          '(threshold ' + trimmed.info.threshold +
          ', noise ' + trimmed.info.noiseFloor + ')'
        );
      }
    }

    const sttBody = JSON.stringify({
      config: {
        encoding: 'LINEAR16',
        sampleRateHertz: sampleRate,
        languageCode: 'en-US',
        model: 'default'
      },
      audio: {
        content: sttAudio
      }
    });

    transcript = await new Promise(
      (resolve, reject) => {
        const options = {
          hostname: 'speech.googleapis.com',
          path:
            '/v1/speech:recognize?key=' +
            encodeURIComponent(
              GOOGLE_API_KEY
            ),
          method: 'POST',
          agent: googleAgent,
          headers: {
            'Content-Type':
              'application/json',
            'Content-Length':
              Buffer.byteLength(sttBody)
          }
        };

        const sttReq = https.request(
          options,
          sttRes => {
            let data = '';

            sttRes.on('data', chunk => {
              data += chunk;
            });

            sttRes.on('end', () => {
              try {
                const parsed =
                  JSON.parse(data);

                if (
                  sttRes.statusCode !== 200
                ) {
                  return reject(
                    new Error(
                      'STT error: ' +
                      sttRes.statusCode
                    )
                  );
                }

                if (
                  !parsed.results ||
                  parsed.results.length === 0
                ) {
                  return resolve('');
                }

                // Google splits longer audio at pauses into SEVERAL results.
                // Join them all so nothing said after a pause is dropped.
                resolve(
                  parsed.results
                    .map(r =>
                      (r && r.alternatives && r.alternatives[0] &&
                        r.alternatives[0].transcript) || ''
                    )
                    .join(' ')
                    .replace(/\s+/g, ' ')
                    .trim()
                );
              } catch (err) {
                reject(err);
              }
            });
          }
        );

        sttReq.on(
          'error',
          err => reject(err)
        );

        sttReq.write(sttBody);
        sttReq.end();
      }
    );
  } catch (err) {
    console.error(
      'STT error:',
      err.message
    );

    return res.status(500).json({
      error: 'STT failed',
      detail: err.message
    });
  }

  tSttEnd = Date.now();

  console.log(
    'STT transcript:',
    transcript,
    `(${tSttEnd - tSttStart}ms)`
  );

  if (
    !transcript ||
    transcript.trim().length === 0
  ) {
    return res.json({
      transcript: '',
      empty: true
    });
  }

  // ── Step 2: Claude ──
  const tClaudeStart = Date.now();

  let tClaudeEnd = null;
  let fullText = '';
  let streamState = null;

  try {
    const systemText = buildTurnSystemText(
      mode,
      transcript.trim(),
      req.body && req.body.progress
    );

    getHistory();

    addToHistory(
      'user',
      transcript.trim()
    );

    const messages = [
      ...conversationHistory
    ];

    injectProgress(
      messages,
      req.body && req.body.progress,
      req.body && req.body.steps,
      mode
    );
    persistStructuredStartHeader(messages, req.body && req.body.progress);

    const claudeBodyObj = {
      model: CLAUDE_MODEL,
      max_tokens: 4000,
      system: cachedSystem(systemText),
      messages
    };
    const claudeBody = JSON.stringify(claudeBodyObj);

    const wantStream =
      process.env.CLAUDE_STREAM === '1' &&
      process.env.TTS_SPLIT === '1' &&
      req.body && req.body.chunked === true && req.body.stream === true;

    if (wantStream) {
      const s2 = startClaudeStream(JSON.stringify({ ...claudeBodyObj, stream: true }));
      let firstText;
      try {
        firstText = await s2.early;
      } catch (err) {
        conversationHistory.pop();
        throw err;
      }
      if (firstText) {
        streamState = { s: s2, firstText };
      } else {
        // No early sentence (short answer): wait for the whole reply, normal path.
        let r;
        try {
          r = await s2.done;
        } catch (err) {
          conversationHistory.pop();
          throw err;
        }
        logClaudeCache('stt-claude-tts', r.usage);
        console.log('stop_reason:', r.stop_reason, 'blocks:', r.blocks.join(','));
        console.log('stt-claude-tts Claude:', r.text.slice(0, 80));
        fullText = r.text;
      }
    } else
    fullText = await new Promise(
      (resolve, reject) => {
        const options = {
          hostname:
            'api.anthropic.com',
          path: '/v1/messages',
          method: 'POST',
          headers: {
            'Content-Type':
              'application/json',
            'x-api-key':
              ANTHROPIC_API_KEY,
            'anthropic-version':
              '2023-06-01',
            'Content-Length':
              Buffer.byteLength(
                claudeBody
              )
          }
        };

        const claudeReq =
          https.request(
            options,
            claudeRes => {
              let data = '';

              claudeRes.on(
                'data',
                chunk => {
                  data += chunk;
                }
              );

              claudeRes.on(
                'end',
                () => {
                  try {
                    const parsed =
                      JSON.parse(data);

                    if (
                      claudeRes.statusCode
                      !== 200
                    ) {
                      conversationHistory.pop();

                      return reject(
                        new Error(
                          'Claude error: ' +
                          claudeRes.statusCode
                        )
                      );
                    }

                    logClaudeCache(
                      'stt-claude-tts',
                      parsed.usage
                    );

                    console.log('stop_reason:', parsed.stop_reason, 'blocks:', (parsed.content || []).map(b => b.type).join(','));

                    const text =
                      extractClaudeText(parsed);

                    // Store raw model text only after the outer handler parses,
                    // validates, and normalizes it. This keeps conversational
                    // history consistent with what the student/product actually saw.
                    console.log(
                      'stt-claude-tts Claude:',
                      text.slice(0, 80)
                    );

                    resolve(text);
                  } catch (err) {
                    conversationHistory.pop();
                    reject(err);
                  }
                }
              );
            }
          );

        claudeReq.on(
          'error',
          err => {
            conversationHistory.pop();
            reject(err);
          }
        );

        claudeReq.write(claudeBody);
        claudeReq.end();
      }
    );
  } catch (err) {
    console.error(
      'Claude error:',
      err.message
    );

    return res.status(500).json({
      error: 'Claude failed',
      detail: err.message
    });
  }

  tClaudeEnd = Date.now();

  if (streamState) {
    return respondStreamedTurn(req, res, {
      s: streamState.s,
      firstText: streamState.firstText,
      transcript,
      mode,
      tHandlerStart,
      tSttStart,
      tSttEnd,
      tClaudeStart
    });
  }

  // ── Step 3: TTS ──
  const parsedPipe = parsePipeResponse(fullText);
  const recoveredPipe = recoverMisplacedViziCommand(parsedPipe);
  const spoken = cleanSpokenFormatting(recoveredPipe.spoken);
  const rawCommands = recoveredPipe.commands;

  const validation = validateViziCommands(rawCommands, {
    mode,
    steps: req.body && req.body.steps,
    userMessage: transcript
  });
  const commands = validation.commands;
  const normalizedAssistantText = normalizedPipeResponse(spoken, commands);
  addToHistory('assistant', normalizedAssistantText);

  if (validation.blocked) {
    console.warn('[VIZI COMMAND BLOCKED]', validation.reason, '| raw:', rawCommands);
  }

  enqueueFretboardCommands(
    commands
  );

  if (!spoken) {
    return res.status(500).json({
      error:
        'Empty spoken text from Claude'
    });
  }

  const tTtsStart = Date.now();

  try {
    let audioBuffer;
    let moreId = null;
    if (req.body && req.body.chunked === true && process.env.TTS_SPLIT === '1') {
      ({ audio: audioBuffer, moreId } = await synthesizeFirstThenMore(spoken));
    } else {
      audioBuffer = await synthesizeSpoken(spoken);
    }

    const tTtsEnd = Date.now();

    console.log(
      'stt-claude-tts complete — transcript:',
      transcript,
      'spoken:',
      spoken.slice(0, 60)
    );

    const timing = {
      total:
        tTtsEnd - tHandlerStart,
      stt:
        tSttEnd - tSttStart,
      claude:
        tClaudeEnd - tClaudeStart,
      tts:
        tTtsEnd - tTtsStart
    };

    console.log(
      'stt-claude-tts timing:',
      timing
    );

    res.set({
      'Content-Type': 'audio/mpeg',
      'Content-Length':
        audioBuffer.length,
      'X-Vizi-Transcript':
        encodeURIComponent(
          transcript.substring(0, 200)
        ),
      'X-Vizi-Text':
        encodeURIComponent(
          spoken.substring(0, 900)
        ),
      'X-Vizi-Commands':
        encodeURIComponent(
          commands.substring(0, 500)
        ),
      'X-Vizi-Timing':
        encodeURIComponent(
          JSON.stringify(timing)
        ),
      'Cache-Control': 'no-cache'
    });

    if (moreId) res.set('X-Vizi-More', moreId);

    res.send(audioBuffer);
  } catch (err) {
    console.error(
      'TTS error:',
      err.message
    );

    res.status(500).json({
      error: 'TTS failed',
      detail: err.message
    });
  }
});

// ─── Google STT standalone ───────────────────────────────────────────────────
app.post('/stt', (req, res) => {
  console.log('POST /stt received');

  if (!GOOGLE_API_KEY) {
    return res.status(500).json({
      error: 'GOOGLE_API_KEY not set'
    });
  }

  const audioContent =
    req.body && req.body.audio;

  const sampleRate =
    (req.body && req.body.sampleRate) ||
    17000;

  if (!audioContent) {
    return res.status(400).json({
      error: 'Missing audio content'
    });
  }

  const sttBody = JSON.stringify({
    config: {
      encoding: 'LINEAR16',
      sampleRateHertz: sampleRate,
      languageCode: 'en-US',
      model: 'default'
    },
    audio: {
      content: audioContent
    }
  });

  const options = {
    hostname:
      'speech.googleapis.com',
    path:
      '/v1/speech:recognize?key=' +
      encodeURIComponent(
        GOOGLE_API_KEY
      ),
    method: 'POST',
    agent: googleAgent,
    headers: {
      'Content-Type':
        'application/json',
      'Content-Length':
        Buffer.byteLength(sttBody)
    }
  };

  const googleReq =
    https.request(
      options,
      googleRes => {
        let data = '';

        googleRes.on(
          'data',
          chunk => {
            data += chunk;
          }
        );

        googleRes.on(
          'end',
          () => {
            try {
              const parsed =
                JSON.parse(data);

              if (
                googleRes.statusCode
                !== 200
              ) {
                return res
                  .status(
                    googleRes.statusCode
                  )
                  .json({
                    error:
                      'Google STT error',
                    detail: parsed
                  });
              }

              if (
                !parsed.results ||
                parsed.results.length === 0
              ) {
                return res.json({
                  transcript: '',
                  confidence: 0
                });
              }

              const transcript =
                parsed.results[0]
                  .alternatives[0]
                  .transcript ||
                '';

              const confidence =
                parsed.results[0]
                  .alternatives[0]
                  .confidence ||
                0;

              res.json({
                transcript,
                confidence
              });
            } catch (err) {
              res.status(500).json({
                error:
                  'STT parse error',
                detail:
                  err.message
              });
            }
          }
        );
      }
    );

  googleReq.on(
    'error',
    err => {
      res.status(500).json({
        error:
          'STT request failed',
        detail: err.message
      });
    }
  );

  googleReq.write(sttBody);
  googleReq.end();
});

// ─── Song Preview ────────────────────────────────────────────────────────────
app.post('/song-preview', async (req, res) => {
  const query =
    req.body && req.body.query;

  if (!query) {
    return res.status(400).json({
      error: 'Missing query'
    });
  }

  const fallbackUrl =
    'https://www.youtube.com/results?search_query=' +
    encodeURIComponent(query);

  if (!YOUTUBE_API_KEY) {
    return res.json({
      videoUrl: fallbackUrl,
      title: query,
      query,
      fallback: true
    });
  }

  try {
    const searchPath =
      '/youtube/v3/search?part=snippet&type=video&maxResults=1' +
      '&q=' +
      encodeURIComponent(query) +
      '&key=' +
      encodeURIComponent(
        YOUTUBE_API_KEY
      );

    const result =
      await new Promise(
        (resolve, reject) => {
          const options = {
            hostname:
              'www.googleapis.com',
            path: searchPath,
            method: 'GET'
          };

          const ytReq =
            https.request(
              options,
              ytRes => {
                let data = '';

                ytRes.on(
                  'data',
                  chunk => {
                    data += chunk;
                  }
                );

                ytRes.on(
                  'end',
                  () => {
                    try {
                      resolve({
                        status:
                          ytRes.statusCode,
                        data:
                          JSON.parse(data)
                      });
                    } catch (err) {
                      reject(err);
                    }
                  }
                );
              }
            );

          ytReq.on(
            'error',
            err => reject(err)
          );

          ytReq.end();
        }
      );

    const items =
      result.data.items;

    if (
      !items ||
      items.length === 0
    ) {
      return res.json({
        videoUrl: fallbackUrl,
        title: query,
        query,
        fallback: true
      });
    }

    const videoId =
      items[0].id.videoId;

    const title =
      items[0].snippet.title;

    res.json({
      videoUrl:
        'https://www.youtube.com/watch?v=' +
        videoId,
      title,
      query,
      fallback: false
    });
  } catch (err) {
    res.json({
      videoUrl: fallbackUrl,
      title: query,
      query,
      fallback: true
    });
  }
});

// ─── Claude standalone ───────────────────────────────────────────────────────
app.post('/claude', (req, res) => {
  let message =
    req.body && req.body.message;

  const mode =
    req.body && req.body.mode;

  if (!message) {
    return res.status(400).json({
      error: 'Missing message'
    });
  }

  if (!ANTHROPIC_API_KEY) {
    return res.status(500).json({
      error:
        'ANTHROPIC_API_KEY not set'
    });
  }

  message = message
    .replace(/[\r\n]+/g, ' ')
    .trim();

  const systemText = buildTurnSystemText(
    mode,
    message,
    req.body && req.body.progress
  );

  getHistory();

  addToHistory(
    'user',
    message
  );

  const messages = [
    ...conversationHistory
  ];

  injectProgress(
    messages,
    req.body && req.body.progress,
    req.body && req.body.steps,
    mode
  );
  persistStructuredStartHeader(messages, req.body && req.body.progress);

  const claudeBody =
    JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 4000,
      system:
        cachedSystem(systemText),
      messages
    });

  const options = {
    hostname:
      'api.anthropic.com',
    path:
      '/v1/messages',
    method:
      'POST',
    headers: {
      'Content-Type':
        'application/json',
      'x-api-key':
        ANTHROPIC_API_KEY,
      'anthropic-version':
        '2023-06-01',
      'Content-Length':
        Buffer.byteLength(
          claudeBody
        )
    }
  };

  const claudeReq =
    https.request(
      options,
      claudeRes => {
        let data = '';

        claudeRes.on(
          'data',
          chunk => {
            data += chunk;
          }
        );

        claudeRes.on(
          'end',
          () => {
            try {
              const parsed =
                JSON.parse(data);

              if (
                claudeRes.statusCode
                !== 200
              ) {
                conversationHistory.pop();

                return res
                  .status(
                    claudeRes.statusCode
                  )
                  .json({
                    error:
                      'Claude API error',
                    detail: parsed
                  });
              }

              logClaudeCache(
                'claude',
                parsed.usage
              );

              const text =
                extractClaudeText(parsed);

              addToHistory(
                'assistant',
                text
              );

              res.json({
                text
              });
            } catch (err) {
              conversationHistory.pop();

              res.status(500).json({
                error:
                  'Parse error',
                detail:
                  err.message
              });
            }
          }
        );
      }
    );

  claudeReq.on(
    'error',
    err => {
      conversationHistory.pop();

      res.status(500).json({
        error:
          'Claude request failed',
        detail: err.message
      });
    }
  );

  claudeReq.write(claudeBody);
  claudeReq.end();
});

// ─── Session endpoints ───────────────────────────────────────────────────────
app.post('/session-create', (req, res) => {
  const songTitle =
    (req.body &&
      req.body.songTitle) ||
    '';

  const id =
    createSession(songTitle);

  res.json({
    sessionId: id,
    uploadUrl:
      `https://aivisualguitar.com/upload?session=${id}`,
    qrContent:
      `https://aivisualguitar.com/upload?session=${id}`
  });
});

app.get('/session-create', (req, res) => {
  const songTitle =
    req.query.song || '';

  const id =
    createSession(songTitle);

  res.json({
    sessionId: id,
    uploadUrl:
      `https://aivisualguitar.com/upload?session=${id}`,
    qrContent:
      `https://aivisualguitar.com/upload?session=${id}`
  });
});

app.get('/session-status/:id', (req, res) => {
  const id =
    req.params.id
      .trim()
      .toUpperCase();

  const session =
    sessions[id];

  if (!session) {
    return res
      .status(404)
      .json({
        error:
          'Session not found',
        id
      });
  }

  res.json({
    sessionId: id,
    status:
      session.status,
    songTitle:
      session.songTitle,
    type:
      session.type,
    chords:
      session.chords,
    progression:
      session.progression,
    tabTokens:
      session.tabTokens,
    error:
      session.error
  });
});

// ─── Strumming patterns ──────────────────────────────────────────────────────
const STRUM_PATTERNS = {
  'Pattern 1 — All Down': {
    name: 'All Down',
    arrows: '↓ ↓ ↓ ↓',
    counts: '1 2 3 4',
    spoken:
      'down, down, down, down'
  },

  'Pattern 2 — Down Up': {
    name: 'Down Up',
    arrows: '↓ ↑ ↓ ↑',
    counts: '1 and 2 and',
    spoken:
      'down, up, down, up'
  },

  'Pattern 3 — Common Pop Rock': {
    name: 'Common Pop Rock',
    arrows: '↓ ↓ ↑ ↑ ↓ ↑',
    counts:
      '1 2 and and 4 and',
    spoken:
      'down, down, up, up, down, up'
  },

  'Pattern 4 — Reggae Skank': {
    name: 'Reggae Skank',
    arrows: '✗ ↑ ✗ ↑',
    counts: '1 and 2 and',
    spoken:
      'skip, up, skip, up'
  },

  'Pattern 5 — Ballad': {
    name: 'Ballad',
    arrows: '↓ ↓ ↑ ↓ ↑',
    counts: '1 2 and 3 and',
    spoken:
      'down, down, up, down, up'
  }
};

// ─── Song assignment: chord simplification + practice progressions ───────────
// Built in code so the spoken lesson, the Chords-stage screen, and the chord
// counts always agree. Rules mirror the Song prompt's CHORD SIMPLIFICATION.
const SLASH_CHORDS_OK = ['Am/F#','Am7/G','C/B','C/G','D/A','D/F#','Em/B','Em/G','F/A','G/B','G/F#'];
const FLAT_TO_SHARP = { Db:'C#', Eb:'D#', Gb:'F#', Ab:'G#', Bb:'A#' };
const NATURAL_ROOTS = ['C','D','E','F','G','A','B'];
const QUAL_SUFFIX = { '':'', m:'m', '7':'7', m7:'m7', maj7:'maj7', '6':'6', m6:'m6' };

function normNoteName(n) {
  const t = String(n).charAt(0).toUpperCase() + String(n).slice(1);
  return FLAT_TO_SHARP[t] || t;
}

// Returns { name, changed, literal } or null when the token is not a chord.
function parseSongChord(token) {
  const literal = String(token || '').replace(/\([^)]*\)/g, '').replace(/[,;:.]+$/, '').trim();
  const m = literal.match(/^([A-G](?:#|b)?)([^\/]*)(?:\/([A-G](?:#|b)?))?$/);
  if (!m) return null;
  const root = normNoteName(m[1]);
  const q = m[2];
  const natural = NATURAL_ROOTS.indexOf(root) >= 0;
  let qual = null;
  let changed = false;

  if (/^(maj|Maj|M|Δ)/.test(q)) {
    const rest = q.replace(/^(maj|Maj|M|Δ)/, '');
    if (rest === '') qual = '';
    else if (/^7$/.test(rest)) qual = 'maj7';
    else if (/^(9|11|13)$/.test(rest)) { qual = 'maj7'; changed = true; }
    else if (/^(add|sus|6|2|4)/.test(rest)) { qual = ''; changed = true; }
  } else if (/^(m|min|-)/.test(q)) {
    const rest = q.replace(/^(min|m|-)/, '');
    if (rest === '') qual = 'm';
    else if (rest === '7') qual = 'm7';
    else if (/^(7|9|11|13)/.test(rest)) { qual = 'm7'; changed = true; }
    else if (rest === '6') { qual = natural ? 'm6' : 'm'; changed = !natural; }
    else if (/^(add|sus|2|4|b5|5|6)/.test(rest)) { qual = 'm'; changed = true; }
  } else {
    if (q === '') qual = '';
    else if (q === '7') qual = '7';
    else if (/^7sus/.test(q)) { qual = '7'; changed = true; }
    else if (/^7/.test(q)) { qual = '7'; changed = true; }
    else if (/^(9|11|13)$/.test(q)) { qual = '7'; changed = true; }
    else if (q === '6') { qual = natural ? '6' : ''; changed = !natural; }
    else if (/^(add|sus|2|4|5|6\/9|69)/.test(q)) { qual = ''; changed = true; }
    else if (/^(dim|o|°|ø)/.test(q)) { qual = 'm'; changed = true; }
    else if (/^(aug|\+)/.test(q)) { qual = ''; changed = true; }
  }
  if (qual === null) return null;

  let name = root + QUAL_SUFFIX[qual];
  if (m[3]) {
    const cand = name + '/' + normNoteName(m[3]);
    if (SLASH_CHORDS_OK.indexOf(cand) >= 0) name = cand;
    else if (normNoteName(m[3]) !== root) changed = true;
  }
  return { name, changed, literal };
}

function speakSongChord(name) {
  const m = String(name).match(/^([A-G])(#?)(maj7|m7|m6|m|7|6)?(?:\/([A-G])(#?))?$/);
  if (!m) return String(name);
  const words = { m: ' minor', '7': ' seven', m7: ' minor seven', maj7: ' major seven', '6': ' six', m6: ' minor six' };
  let out = m[1] + (m[2] ? ' sharp' : '') + (words[m[3] || ''] || '');
  if (m[4]) out += ' over ' + m[4] + (m[5] ? ' sharp' : '');
  return out;
}

function chordsFromProgressionText(text) {
  const out = [];
  String(text || '').replace(/\[[^\]]*\]/g, ' ').split(/[\s|]+/).forEach(tok => {
    const p = parseSongChord(tok);
    if (p) out.push(p);
  });
  return out;
}

function collapseRuns(arr) {
  const out = [];
  arr.forEach(x => { if (out[out.length - 1] !== x) out.push(x); });
  return out;
}

function fallbackProgressions(seq) {
  const c = collapseRuns(seq);
  const out = [];
  const covered = new Set();
  let i = 0;
  while (out.length < 3 && i < c.length) {
    const win = c.slice(i, i + 4);
    if (win.length >= 2) out.push(win);
    win.forEach(x => covered.add(x));
    const j = c.findIndex((x, idx) => idx > i && !covered.has(x));
    if (j < 0) break;
    i = Math.max(j - 1, i + 1);
  }
  return out;
}

function buildAssignment(session) {
  let parsedSeq = chordsFromProgressionText(session.progression);
  if (parsedSeq.length < 2) {
    parsedSeq = [];
    (session.chords || []).forEach(c => { const p = parseSongChord(c); if (p) parsedSeq.push(p); });
  }
  const seq = parsedSeq.map(p => p.name);
  const unique = [];
  seq.forEach(n => { if (unique.indexOf(n) < 0) unique.push(n); });

  const simplified = [];
  parsedSeq.forEach(p => {
    if (p.changed && !simplified.some(x => x.from === p.literal)) simplified.push({ from: p.literal, to: p.name });
  });

  const seen = new Set();
  let progressions = [];
  (Array.isArray(session.progressions) ? session.progressions : []).forEach(raw => {
    const toks = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,→>-]+/);
    const names = collapseRuns(toks.map(t => parseSongChord(t)).filter(Boolean).map(p => p.name))
      .filter(n => unique.indexOf(n) >= 0);
    const key = names.join('>');
    if (names.length >= 2 && !seen.has(key)) { seen.add(key); progressions.push(names.slice(0, 4)); }
  });
  progressions = progressions.slice(0, 3);
  if (!progressions.length) progressions = fallbackProgressions(seq);

  const pat = STRUM_PATTERNS[session.strummingPattern] || null;
  const target = session.suggestedBpm || null;
  let practice = target ? Math.max(50, Math.round((target * 0.75) / 5) * 5) : null;
  if (practice !== null && practice >= target) practice = null;

  return {
    title: session.songTitle || '',
    capo: session.capo || 0,
    key: session.key || '',
    chords: unique.map(name => ({ name, speak: speakSongChord(name) })),
    simplified: simplified.slice(0, 3),
    progressions,
    strum: pat ? { name: pat.name, arrows: pat.arrows, counts: pat.counts, spoken: pat.spoken } : null,
    bpm: target ? { target, practice } : null
  };
}

function assignmentMessageText(a) {
  const ord = ['first', 'second', 'third'];
  let t = 'ASSIGNMENT FROM THE APP (final, already simplified — speak exactly these chord names and never re-derive them; do not say the word assignment): ' +
    'Chords to practice (' + a.chords.length + '): ' + a.chords.map(c => c.speak).join(', ') + '. ';
  if (a.simplified.length) {
    t += 'Simplified from the sheet: ' + a.simplified.map(x => x.from + ' became ' + x.to).join('; ') + '. ';
  }
  if (a.progressions.length) {
    t += 'The Chords stage screen lists ' + a.progressions.length + ' practice progression(s) for the student; DO NOT speak them unless the student asks (reference: ' +
      a.progressions.map((p, i) => ord[i] + ': ' + p.map(speakSongChord).join(', ')).join('. ') + '). ';
  }
  return t;
}

// ─── Song prompt endpoint ────────────────────────────────────────────────────
app.get('/session-prompt/:id', (req, res) => {
  const id =
    req.params.id
      .trim()
      .toUpperCase();

  const session =
    sessions[id];

  if (!session) {
    return res
      .status(404)
      .json({
        ready: false,
        error:
          'Session not found',
        id
      });
  }

  if (
    session.status !==
    'ready'
  ) {
    return res.json({
      ready: false,
      status:
        session.status,
      id
    });
  }

  const songTitle =
    session.songTitle ||
    'this song';

  const progression =
    session.progression ||
    '';

  const type =
    session.type ||
    'chords';

  const chords =
    session.chords ||
    [];

  const capo =
    session.capo ||
    0;

  const key =
    session.key ||
    '';

  const timeSignature =
    session.timeSignature ||
    '';

  const strummingPattern =
    session.strummingPattern ||
    '';

  const suggestedBpm =
    session.suggestedBpm;

  const chordList =
    chords.length > 0
      ? chords.join(', ')
      : 'various chords';

  const patternInfo =
    STRUM_PATTERNS[
      strummingPattern
    ] || null;

  let message =
    'SONG RECEIVED: ' +
    songTitle +
    '. ';

  const assignment = buildAssignment(session);

  if (progression) {
    message +=
      'Sheet progression (reference only — when you speak chord names, use the ASSIGNMENT names below): ' +
      progression +
      '. ';
  }

  message += assignmentMessageText(assignment);

  if (key) {
    message +=
      'Estimated key: ' +
      key +
      '. ';
  }

  if (timeSignature) {
    message +=
      'Time signature: ' +
      timeSignature +
      '. ';
  }

  if (patternInfo) {
    message +=
      'Suggested strumming pattern: ' +
      patternInfo.name +
      ' — the motion is ' +
      patternInfo.spoken +
      '. ';

    message +=
      'This exact pattern is shown visually on screen. ';
  }

  if (suggestedBpm) {
    message +=
      'Suggested metronome tempo: ' +
      suggestedBpm +
      ' BPM. ';
  }

  if (capo > 0) {
    message +=
      'Capo is on fret ' +
      capo +
      '. ';
  } else {
    message +=
      'No capo for this song. ';
  }

  if (
    type === 'tab' ||
    type === 'mixed'
  ) {
    message +=
      'This song also includes tab and melody sections. ';
  }

  message +=
    'You now have this song loaded. Follow your Song Mode initial response rules exactly. ' +
    'Your spoken introduction must come first, then append the CAPO command as a pipe command ' +
    'at the very end of your response.';

  res.json({
    ready: true,
    sessionId: id,
    songTitle,
    message,
    assignment,
    mode: 'song',
    key: key || null,
    timeSignature:
      timeSignature || null,
    suggestedBpm:
      suggestedBpm || null,
    strumPattern:
      patternInfo
        ? {
            name:
              patternInfo.name,
            arrows:
              patternInfo.arrows,
            counts:
              patternInfo.counts
          }
        : null
  });
});

// ─── Song Upload ─────────────────────────────────────────────────────────────
app.post('/song-upload', (req, res, next) => {
  if (!multer) {
    return res.status(500).json({
      error:
        'File upload not available'
    });
  }

  upload.single('file')(
    req,
    res,
    err => {
      if (err) {
        return res
          .status(400)
          .json({
            error:
              'File upload error',
            detail:
              err.message
          });
      }

      handleSongUpload(
        req,
        res
      );
    }
  );
});

async function handleSongUpload(req, res) {
  const sessionId =
    (req.body &&
      req.body.session) ||
    (req.query &&
      req.query.session);

  const pastedText =
    req.body &&
    req.body.text;

  const file =
    req.file;

  // IMPORTANT:
  // songs.html sends the uploaded filename,
  // without its extension, as the authoritative title.
  const submittedSongTitle =
    (
      (req.body &&
        req.body.songTitle) ||
      ''
    )
      .trim()
      .slice(0, 180);

  if (!sessionId) {
    return res
      .status(400)
      .json({
        error:
          'Missing session ID'
      });
  }

  const id =
    sessionId.toUpperCase();

  const session =
    sessions[id];

  if (!session) {
    return res
      .status(404)
      .json({
        error:
          'Session not found or expired',
        id
      });
  }

  if (
    !file &&
    !pastedText
  ) {
    return res
      .status(400)
      .json({
        error:
          'No file or text provided'
      });
  }

  if (!ANTHROPIC_API_KEY) {
    return res
      .status(500)
      .json({
        error:
          'ANTHROPIC_API_KEY not set'
      });
  }

  session.status =
    'processing';

  // The filename title wins before analysis begins.
  if (submittedSongTitle) {
    session.songTitle =
      submittedSongTitle;
  }

  try {
    let claudeContent = [];

    if (file) {
      const mimeType =
        file.mimetype ||
        'image/jpeg';

      const base64Data =
        file.buffer.toString(
          'base64'
        );

      if (
        mimeType ===
        'application/pdf'
      ) {
        claudeContent = [
          {
            type:
              'document',
            source: {
              type:
                'base64',
              media_type:
                'application/pdf',
              data:
                base64Data
            }
          },
          {
            type:
              'text',
            text:
              buildAnalysisPrompt(
                session.songTitle
              )
          }
        ];
      } else {
        claudeContent = [
          {
            type:
              'image',
            source: {
              type:
                'base64',
              media_type:
                mimeType,
              data:
                base64Data
            }
          },
          {
            type:
              'text',
            text:
              buildAnalysisPrompt(
                session.songTitle
              )
          }
        ];
      }
    } else {
      claudeContent = [
        {
          type:
            'text',
          text:
            buildTextAnalysisPrompt(
              pastedText,
              session.songTitle
            )
        }
      ];
    }

    const claudeBody =
      JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: 1500,
        system:
          `You are a music analysis assistant for the Vizi AI guitar tutor system. ` +
          `Your job is to extract chord and tab information from uploaded music and return it as structured JSON. ` +
          `Always respond with ONLY valid JSON — no markdown, no explanation, no code fences.`,
        messages: [
          {
            role: 'user',
            content:
              claudeContent
          }
        ]
      });

    const result =
      await callClaudeAPI(
        claudeBody
      );

    const parsed =
      parseClaudeAnalysis(
        result
      );

    session.type =
      parsed.type;

    session.chords =
      parsed.chords ||
      [];

    session.progression =
      parsed.progression ||
      '';

    session.progressions =
      Array.isArray(parsed.progressions)
        ? parsed.progressions
        : [];

    session.tabTokens =
      parsed.tabTokens ||
      [];

    session.rawText =
      parsed.rawText ||
      '';

    // AUTHORITATIVE TITLE RULE:
    // Uploaded filename wins.
    // AI may infer a title only when the client supplied none.
    session.songTitle =
      submittedSongTitle ||
      session.songTitle ||
      parsed.songTitle ||
      '';

    session.capo =
      parsed.capo ||
      0;

    session.key =
      parsed.key ||
      '';

    session.timeSignature =
      parsed.timeSignature ||
      '4/4';

    session.strummingPattern =
      parsed.strummingPattern ||
      '';

    session.suggestedBpm =
      normalizeBpm(
        parsed.suggestedBpm
      );

    session.status =
      'ready';

    res.json({
      status: 'ready',
      sessionId: id,
      type:
        session.type,
      chords:
        session.chords,
      progression:
        session.progression,
      message:
        'Song uploaded successfully. Vizi is ready!'
    });
  } catch (err) {
    session.status =
      'error';

    session.error =
      err.message;

    res.status(500).json({
      error:
        'Failed to process upload',
      detail:
        err.message
    });
  }
}

// ─── Song analysis prompt ────────────────────────────────────────────────────
function buildAnalysisPrompt(songTitle) {
  return `Analyze this image of sheet music, a chord chart, or guitar tab.
${songTitle
  ? `AUTHORITATIVE SONG TITLE FROM THE UPLOAD: "${songTitle}". Copy this EXACTLY into songTitle. Do NOT rename, correct, reinterpret, or replace it based on the page contents.`
  : 'No authoritative title was supplied; infer songTitle only if it is clearly visible.'}

Return ONLY this JSON structure (no markdown, no explanation):
{"songTitle":"song name if visible or provided","type":"chords","capo":0,"key":"G major","timeSignature":"4/4","strummingPattern":"Pattern 3 — Common Pop Rock","suggestedBpm":90,"chords":["G","Em","C","D"],"progression":"[Verse] G Em C D | [Chorus] C G Am F","progressions":[["G","Em","C","D"],["C","G","Am","F"]],"tabTokens":[],"rawText":"any text you extracted"}

RULES:
- "type" must be "chords", "tab", or "mixed"
- "progressions" is up to 3 practice progressions for a beginner, each 2-4 chords in the real song order, using only chords that appear in the progression (e.g. a recurring loop or the main section phrases). No two progressions may be identical.
- "capo" must be a number — 0 if no capo
- "key" is your best-guess overall key of the song (e.g. "G major", "A minor"), based on the chords and progression
- "timeSignature" is your best-guess time signature (e.g. "4/4", "3/4", "6/8") — default to "4/4" if you cannot determine it
- "strummingPattern" must be exactly one of these five:
  "Pattern 1 — All Down"
  "Pattern 2 — Down Up"
  "Pattern 3 — Common Pop Rock"
  "Pattern 4 — Reggae Skank"
  "Pattern 5 — Ballad"
- "suggestedBpm" is a single number — your best estimate of the song's tempo, typically between 60 and 140
- "chords" must use standard chord names
- "progression" should preserve section labels if visible
- "tabTokens" only for tab/mixed. String codes: He=high E, B, G, D, A, Le=low E
- If you cannot read clearly, return type:"chords" with empty chords array`;
}

function buildTextAnalysisPrompt(text, songTitle) {
  return `Analyze this guitar chord chart or tab text.
${songTitle
  ? `AUTHORITATIVE SONG TITLE FROM THE UPLOAD: "${songTitle}". Copy this EXACTLY into songTitle. Do NOT rename, correct, reinterpret, or replace it based on the page contents.`
  : 'No authoritative title was supplied; infer songTitle only if it is clearly visible.'}

TEXT:
${text}

Return ONLY this JSON structure (no markdown, no explanation):
{"songTitle":"song name if visible or provided","type":"chords","capo":0,"key":"G major","timeSignature":"4/4","strummingPattern":"Pattern 3 — Common Pop Rock","suggestedBpm":90,"chords":["G","Em","C","D"],"progression":"[Verse] G Em C D | [Chorus] C G Am F","progressions":[["G","Em","C","D"],["C","G","Am","F"]],"tabTokens":[],"rawText":"${text.replace(/"/g, "'").slice(0, 200)}"}

RULES:
- "type" must be "chords", "tab", or "mixed"
- "progressions" is up to 3 practice progressions for a beginner, each 2-4 chords in the real song order, using only chords that appear in the progression (e.g. a recurring loop or the main section phrases). No two progressions may be identical.
- "chords" must list every unique chord used
- "capo" must be a number — 0 if no capo
- "key" is your best-guess overall key of the song
- "timeSignature" is your best-guess time signature — default to "4/4" if uncertain
- "strummingPattern" must be exactly one of the five approved patterns
- "suggestedBpm" is a single number, normally between 60 and 140
- "tabTokens" only for tab sections. String codes: He=high E, B, G, D, A, Le=low E`;
}

// ─── Claude analysis helper ──────────────────────────────────────────────────
function callClaudeAPI(claudeBody) {
  return new Promise(
    (resolve, reject) => {
      const options = {
        hostname:
          'api.anthropic.com',
        path:
          '/v1/messages',
        method:
          'POST',
        headers: {
          'Content-Type':
            'application/json',
          'x-api-key':
            ANTHROPIC_API_KEY,
          'anthropic-version':
            '2023-06-01',
          'Content-Length':
            Buffer.byteLength(
              claudeBody
            )
        }
      };

      const apiReq =
        https.request(
          options,
          claudeRes => {
            let data = '';

            claudeRes.on(
              'data',
              chunk => {
                data += chunk;
              }
            );

            claudeRes.on(
              'end',
              () => {
                try {
                  const parsed =
                    JSON.parse(data);

                  if (
                    claudeRes.statusCode
                    !== 200
                  ) {
                    return reject(
                      new Error(
                        `Claude API ${claudeRes.statusCode}: ${JSON.stringify(parsed)}`
                      )
                    );
                  }

                  resolve(
                    extractClaudeText(parsed)
                  );
                } catch (err) {
                  reject(err);
                }
              }
            );
          }
        );

      apiReq.on(
        'error',
        err => reject(err)
      );

      apiReq.write(
        claudeBody
      );

      apiReq.end();
    }
  );
}

function parseClaudeAnalysis(text) {
  const clean =
    text
      .replace(
        /```json|```/g,
        ''
      )
      .trim();

  try {
    return JSON.parse(clean);
  } catch(e) {
    return {
      type: 'chords',
      chords: [],
      progression: '',
      progressions: [],
      tabTokens: [],
      rawText: text,
      key: '',
      timeSignature: '4/4',
      strummingPattern: '',
      suggestedBpm: null
    };
  }
}

function normalizeBpm(value) {
  const n =
    parseInt(value, 10);

  if (
    Number.isNaN(n)
  ) {
    return null;
  }

  if (
    n < 40 ||
    n > 220
  ) {
    return null;
  }

  return n;
}

// ─── Start ───────────────────────────────────────────────────────────────────
const PORT =
  process.env.PORT ||
  3000;

app.listen(PORT, () => {
  console.log(
    'Vizi TTS Proxy listening on port ' +
    PORT
  );

  console.log(
    'Voice:',
    VOICE_NAME
  );

  console.log(
    'Claude ready:',
    !!ANTHROPIC_API_KEY
  );

  console.log(
    'YouTube ready:',
    !!YOUTUBE_API_KEY
  );

  console.log(
    'Multer ready:',
    !!multer
  );

  console.log(
    'Song prompt ready:',
    !!SONG_PROMPT
  );
});
