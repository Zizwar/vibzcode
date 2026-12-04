const http = require('http');
const https = require('https');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { ZipArchive } = require('archiver');
const { WebSocketServer } = require('ws');
const { execFile } = require('child_process');
const pty = require('node-pty');
const { setupRemoteMcp } = require('./lib/remoteMcp');
const { executeEngineTask } = require('./lib/engines');
const modelsRegistry = require('./lib/modelsRegistry');
const scheduler = require('./lib/scheduler');
const { defaultClient: memoryz } = require('./lib/memoryzClient');
const { defaultJobsManager: jobsManager } = require('./lib/jobsManager');
const {
  CHAT_LOGS_DIR,
  ensureChatDir,
  getSessionChatMessages,
  saveSessionChatMessages,
  appendSessionChatMessage,
  truncateSessionChatMessages,
  hydrateSessionChatFromJobs,
  hydrateAllSessionsFromJobs
} = require('./lib/chatLogger');
const { getSettings, updateSettings } = require('./lib/jevClient');
const { loadEnv, checkKeysStatus, saveKeys } = require('./lib/envHelper');
const ChannelManager = require('./lib/channels');
const { defaultMasterAgent: masterAgent, MASTER_SESSION_ID } = require('./lib/masterAgent');

// Automatically load .env if available
loadEnv(true);

let PORT = process.env.PORT || 3333;
let ADMIN_USER = process.env.ADMIN_USER || 'admin';
let ADMIN_PASS = process.env.ADMIN_PASS || 'Vibz@123456';

// Master Admin Session Secret
function computeAdminSecret(user, pass) {
  return crypto.createHash('sha256').update(`${user}:${pass}:agyz_master_salt_2026`).digest('hex');
}
let ADMIN_SECRET = computeAdminSecret(ADMIN_USER, ADMIN_PASS);
process.env.ADMIN_SECRET = ADMIN_SECRET;

// HMAC-Signed Download Tickets (Allows secure, one-click or automated file fetches)
function generateDownloadTicket(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  const resolved = path.resolve(filePath.trim());
  return crypto.createHmac('sha256', ADMIN_SECRET).update(`download:${resolved}`).digest('hex');
}

function verifyDownloadTicket(filePath, ticket) {
  if (!filePath || !ticket || typeof ticket !== 'string') return false;
  try {
    const resolved = path.resolve(filePath.trim());
    const expected = generateDownloadTicket(resolved);
    return crypto.timingSafeEqual(Buffer.from(ticket), Buffer.from(expected));
  } catch (e) {
    return false;
  }
}

// Data storage
const DATA_DIR = path.join(__dirname, 'data');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const TEMP_UPLOADS_DIR = path.join(DATA_DIR, 'temp_uploads');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(CHAT_LOGS_DIR)) fs.mkdirSync(CHAT_LOGS_DIR, { recursive: true });
if (!fs.existsSync(TEMP_UPLOADS_DIR)) fs.mkdirSync(TEMP_UPLOADS_DIR, { recursive: true });

// Configure Multer for workspace file/folder uploads
const upload = multer({
  dest: TEMP_UPLOADS_DIR,
  limits: { fileSize: 100 * 1024 * 1024 } // 100MB
});

// Load / Save Sessions
function loadSessions() {
  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      const loaded = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
      return loaded.map(s => ({
        ...s,
        engine: s.engine || 'agy',
        model: s.model || '',
        role: s.role || s.assignee || 'عضو الفريق',
        systemPrompt: s.systemPrompt || '',
        namespace: s.namespace || 'default'
      }));
    }
  } catch (err) {
    console.error('Error loading sessions:', err);
  }
  // Default Initial Sessions
  const initial = [
    {
      id: 'sess_default_01',
      name: 'وكيل البرمجة والمشاريع (Default Agent)',
      assignee: 'فريق التطوير',
      role: 'مطور رئيسي',
      systemPrompt: '',
      namespace: 'default',
      token: 'vibz_' + crypto.randomBytes(16).toString('hex'),
      targetDir: process.cwd(),
      engine: 'agy',
      model: '',
      sandbox: true,
      autoApprove: true,
      continueSession: true,
      allowedModes: 'both', // 'chat', 'terminal', 'both'
      enableMcp: true, // MemoryZ MCP support
      status: 'active',
      createdAt: new Date().toISOString(),
      lastActive: new Date().toISOString(),
      stats: { messagesCount: 0 }
    }
  ];
  saveSessions(initial);
  return initial;
}

function saveSessions(sessions) {
  try {
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2), 'utf8');
  } catch (err) {
    console.error('Error saving sessions:', err);
  }
}

let sessions = loadSessions();

// Track active processes and background jobs per session
const activeChatProcesses = new Map();
const activeChatJobs = new Map();

// Synchronize and hydrate sessions from previous jobs
hydrateAllSessionsFromJobs(sessions, jobsManager, saveSessions);

// Ensure MemoryZ MCP server is registered in agy
function ensureMemoryzMcp() {
  execFile('agy', ['mcp', 'list'], (err, stdout) => {
    if (!err && !stdout.includes('memoryz')) {
      execFile('agy', ['mcp', 'add', 'memoryz', 'npx', '-y', 'memoryz', 'mcp'], (addErr) => {
        if (!addErr) console.log('✔ Automatically registered MemoryZ MCP server in agy');
      });
    }
  });
}
ensureMemoryzMcp();

const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Helper Middleware
function getAuthToken(req) {
  const authHeader = req.headers['authorization'];
  if (authHeader) {
    return authHeader.replace(/^Bearer\s+/i, '').trim();
  }
  return req.headers['x-token'] || req.headers['x-api-key'] || req.body?.token || req.query?.token;
}

function requireAdmin(req, res, next) {
  const token = getAuthToken(req);
  if (token === ADMIN_SECRET) {
    return next();
  }
  return res.status(401).json({ success: false, error: 'غير مصرح به كمسؤول (Unauthorized Admin)' });
}

function getSessionByToken(token) {
  if (!token) return null;
  return sessions.find(s => s.token === token && s.status !== 'closed');
}

// Initialize VibzCode Remote MCP Server (Session + Orchestrator control planes)
setupRemoteMcp(app, {
  getSessionByToken,
  ADMIN_SECRET,
  sessions,
  saveSessions,
  appendSessionChatMessage,
  activeChatJobs,
  activeChatProcesses,
  generateDownloadTicket
});

// Initialize VibzCode Channel Manager (Telegram & Bot Connectors)
const channelManager = new ChannelManager({
  dataDir: DATA_DIR,
  getSessions: () => sessions,
  saveSessions: saveSessions,
  dispatchChat: async (opts) => {
    return await dispatchSessionChatTask(opts);
  },
  masterAgent,
  logger: console
});

// Bind live server state to the Resident Master Orchestrator Agent
masterAgent.bindServerContext({
  getSessions: () => sessions,
  saveSessions: (updated) => saveSessions(updated || sessions),
  activeChatJobs,
  activeChatProcesses,
  jobsManager,
  memoryz,
  dispatchSessionChatTask: async (opts) => await dispatchSessionChatTask(opts),
  channelManager,
  getAdminSecret: () => ADMIN_SECRET,
  getSessionByToken: (t) => getSessionByToken(t),
  publicBaseUrl: () => process.env.PUBLIC_URL || 'https://vibz.10rg.com'
});

// Start Native Orchestrator Scheduler (cron & sub-minute recurring dispatches)
scheduler.start({
  isJobRunningFn: (jobId) => {
    const j = jobsManager.getJob(jobId);
    return !!(j && j.status === 'running');
  },
  dispatchFn: async (sched) => {
    let targetSession = sched.session_id
      ? sessions.find(s => s.id === sched.session_id || s.name === sched.session_id)
      : null;

    const defaultM = modelsRegistry.getDefaultModel(sched.engine || targetSession?.engine || 'agy');
    const resolvedEngine = sched.engine || targetSession?.engine || 'agy';
    const resolvedModel = sched.model || targetSession?.model || defaultM.id;
    const inferredEffort = modelsRegistry.inferEffortFromId(resolvedModel);
    const resolvedEffort = modelsRegistry.isClaudeModel(resolvedModel)
      ? ''
      : (inferredEffort || sched.effort || targetSession?.effort || defaultM.effort || 'low');

    const effectiveSession = targetSession
      ? {
          ...targetSession,
          engine: resolvedEngine,
          model: resolvedModel,
          effort: resolvedEffort,
          systemPrompt: sched.system_prompt || targetSession.systemPrompt || ''
        }
      : {
          id: `sched_${sched.id}`,
          name: sched.name,
          engine: resolvedEngine,
          model: resolvedModel,
          effort: resolvedEffort,
          targetDir: path.resolve(sched.target_dir || '/root/workspaces'),
          sandbox: false,
          autoApprove: true,
          continueSession: false,
          systemPrompt: sched.system_prompt || ''
        };

    const job = await jobsManager.createJob({
      sessionId: effectiveSession.id,
      engine: effectiveSession.engine,
      model: resolvedModel,
      effort: resolvedEffort,
      targetDir: effectiveSession.targetDir,
      prompt: sched.prompt,
      memoryRefs: sched.memory_refs || [],
      callbacks: sched.callbacks || []
    });

    // Build prompt with MemoryZ refs if provided
    let finalPrompt = sched.prompt;
    if (Array.isArray(sched.memory_refs) && sched.memory_refs.length > 0) {
      try {
        const memXml = await memoryz.resolveMemoryAttachments(sched.memory_refs);
        if (memXml) finalPrompt = `${memXml}${finalPrompt}`;
      } catch (e) {}
    }

    // Fire asynchronously without blocking the scheduler tick loop
    executeEngineTask(effectiveSession, finalPrompt, {
      conversationId: null,
      continueSession: false,
      model: resolvedModel,
      effort: resolvedEffort,
      systemPrompt: effectiveSession.systemPrompt,
      onSpawn: (child) => {
        jobsManager.registerProcess(job.jobId, child);
      }
    }).then(async (res) => {
      if (res && res.isError) {
        await jobsManager.failJob(job.jobId, res.responseText || 'Scheduled task failed', {
          duration: res.duration,
          usage: res.usage,
          model: res.model || resolvedModel
        });
      } else {
        await jobsManager.completeJob(job.jobId, res?.responseText || '', {
          conversationId: res?.conversationId,
          duration: res?.duration,
          usage: res?.usage,
          model: res?.model || resolvedModel
        });
        if (sched.record_to_memoryz && res?.responseText) {
          try {
            await memoryz.storeMemory({
              content: `[Scheduled Run: ${sched.name} (${sched.id})]\nPrompt: ${sched.prompt}\nResult:\n${String(res.responseText).slice(0, 1500)}`,
              type: 'note',
              namespace: effectiveSession.namespace || 'default',
              tags: ['scheduler', sched.id]
            });
          } catch (e) {}
        }
      }
    }).catch(async (err) => {
      await jobsManager.failJob(job.jobId, err.message || 'Scheduled task crashed');
    });

    return job;
  }
});

// ==================== AUTH & ADMIN APIS ====================

// Admin Login
app.post('/api/admin/login', (req, res) => {
  const { username, password } = req.body;
  if (username === ADMIN_USER && password === ADMIN_PASS) {
    return res.json({ success: true, token: ADMIN_SECRET, username: ADMIN_USER });
  }
  return res.status(401).json({ success: false, error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
});

// Admin Verify
app.post('/api/admin/verify', (req, res) => {
  const token = getAuthToken(req);
  if (token === ADMIN_SECRET) {
    return res.json({ valid: true });
  }
  return res.status(401).json({ valid: false });
});

// Admin System Settings (Jev AI & Engine Configuration)
app.get('/api/admin/settings', requireAdmin, (req, res) => {
  try {
    const settings = getSettings();
    const hasKey = !!(process.env.JEV_AI_KEY || settings.jevApiKey);
    return res.json({
      success: true,
      settings: {
        jevEnabled: settings.jevEnabled === true,
        jevKeyConfigured: hasKey,
        updatedAt: settings.updatedAt || null,
        reason: settings.reason || ''
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/settings', requireAdmin, (req, res) => {
  try {
    const { jevEnabled, jevApiKey } = req.body;
    const patch = {};
    if (typeof jevEnabled === 'boolean') {
      patch.jevEnabled = jevEnabled;
      patch.reason = jevEnabled ? 'Enabled by administrator' : 'Disabled by administrator to prevent API credit exhaustion';
    }
    if (typeof jevApiKey === 'string') {
      patch.jevApiKey = jevApiKey.trim();
    }
    const updated = updateSettings(patch);
    console.log(`[Admin Settings] ⚙️ Updated settings: Jev AI enabled=${updated.jevEnabled}`);
    return res.json({
      success: true,
      settings: {
        jevEnabled: updated.jevEnabled === true,
        jevKeyConfigured: !!(process.env.JEV_AI_KEY || updated.jevApiKey),
        updatedAt: updated.updatedAt,
        reason: updated.reason
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// System Keys Status API (detects if keys exist, safe to query on startup)
app.get('/api/system/keys-status', (req, res) => {
  const status = checkKeysStatus();
  return res.json({
    success: true,
    ...status
  });
});

// Save Keys to .env API (allows entering keys from UI)
app.post('/api/system/save-keys', (req, res) => {
  const token = getAuthToken(req);
  const status = checkKeysStatus();
  const isAdmin = token === ADMIN_SECRET;

  // Allow saving if admin OR if system is unconfigured
  if (!isAdmin && status.isReady && status.keys.adminPass.configured) {
    return res.status(401).json({ success: false, error: 'يتطلب حفظ المفاتيح تسجيل الدخول كمسؤول' });
  }

  try {
    const result = saveKeys(req.body);
    if (req.body.adminPass) {
      ADMIN_PASS = String(req.body.adminPass).trim();
      ADMIN_SECRET = computeAdminSecret(ADMIN_USER, ADMIN_PASS);
    }
    if (req.body.adminUser) {
      ADMIN_USER = String(req.body.adminUser).trim();
      ADMIN_SECRET = computeAdminSecret(ADMIN_USER, ADMIN_PASS);
    }
    console.log(`[VibzCode Config] 🔑 Saved keys to ${result.envPath} (count: ${result.updatedCount})`);
    return res.json({
      success: true,
      message: 'تم حفظ وتفعيل المفاتيح بنجاح',
      adminToken: isAdmin || !status.keys.adminPass.configured ? ADMIN_SECRET : undefined,
      status: checkKeysStatus()
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Build folder-only directory tree for Admin Session creation
function buildDirectoryOnlyTree(dirPath, depth = 0, maxDepth = 3) {
  if (depth > maxDepth) return null;
  const ignoreList = new Set(['.git', 'node_modules', '.tmp', 'dist', 'build', '.cache', '.npm']);
  const node = {
    name: path.basename(dirPath),
    path: dirPath,
    children: []
  };

  try {
    const items = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const item of items) {
      if (item.isDirectory() && !item.name.startsWith('.') && !ignoreList.has(item.name)) {
        const fullPath = path.join(dirPath, item.name);
        const sub = buildDirectoryOnlyTree(fullPath, depth + 1, maxDepth);
        if (sub) {
          node.children.push(sub);
        }
      }
    }
  } catch (e) {}

  return node;
}

// Admin List Available Folders (Flat list)
app.get('/api/admin/folders', requireAdmin, (req, res) => {
  const candidateDirs = ['/root/workspaces', '/root/wino', '/root/test', '/root/remote'];
  const folders = [];

  for (const base of candidateDirs) {
    try {
      if (fs.existsSync(base)) {
        folders.push({ path: base, name: path.basename(base), base });
        const items = fs.readdirSync(base, { withFileTypes: true });
        for (const item of items) {
          if (item.isDirectory() && !item.name.startsWith('.')) {
            folders.push({
              path: path.join(base, item.name),
              name: `${path.basename(base)}/${item.name}`,
              base
            });
          }
        }
      }
    } catch (e) {}
  }

  return res.json({ success: true, folders });
});

// Admin List Available Folders as an Elegant Tree
app.get('/api/admin/folders/tree', requireAdmin, (req, res) => {
  const candidateDirs = ['/root/workspaces', '/root/wino', '/root/test', '/root/remote'];
  const tree = [];

  for (const base of candidateDirs) {
    if (fs.existsSync(base)) {
      const node = buildDirectoryOnlyTree(base, 0, 3);
      if (node) tree.push(node);
    }
  }

  return res.json({ success: true, tree });
});

// Admin List Sessions
// ==================== AI MODELS REGISTRY (Single Source of Truth) ====================
app.get('/api/models', (req, res) => {
  const engine = req.query.engine || null;
  const models = modelsRegistry.getModels(engine);
  const defaultModel = modelsRegistry.getDefaultModel(engine || 'agy');
  return res.json({
    success: true,
    models,
    defaultModel,
    efforts: modelsRegistry.AVAILABLE_EFFORTS
  });
});

app.post('/api/admin/models', requireAdmin, (req, res) => {
  try {
    const { id, name, engine, effort, description, isDefault } = req.body || {};
    const models = modelsRegistry.addModel({ id, name, engine, effort, description, isDefault });
    return res.json({ success: true, models, defaultModel: modelsRegistry.getDefaultModel() });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/models/default', requireAdmin, (req, res) => {
  try {
    const { id } = req.body || {};
    const models = modelsRegistry.setDefaultModel(id);
    return res.json({ success: true, models, defaultModel: modelsRegistry.getDefaultModel() });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/models/sync', requireAdmin, async (req, res) => {
  try {
    const result = await modelsRegistry.syncFromAgyCli();
    return res.json({
      success: true,
      models: result.models,
      defaultModel: modelsRegistry.getDefaultModel(),
      addedCount: result.addedCount,
      discoveredCount: result.discoveredCount
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/admin/models/:id', requireAdmin, (req, res) => {
  try {
    const models = modelsRegistry.removeModel(req.params.id);
    return res.json({ success: true, models, defaultModel: modelsRegistry.getDefaultModel() });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== NATIVE ORCHESTRATOR SCHEDULER APIS ====================
app.get('/api/admin/schedules', requireAdmin, (req, res) => {
  return res.json({ success: true, schedules: scheduler.listSchedules() });
});

app.post('/api/admin/schedules', requireAdmin, (req, res) => {
  try {
    const sched = scheduler.createSchedule(req.body || {});
    return res.json({ success: true, schedule: sched });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/schedules/:id/toggle', requireAdmin, (req, res) => {
  try {
    const enabled = req.body && req.body.enabled !== undefined ? req.body.enabled : null;
    const sched = scheduler.toggleSchedule(req.params.id, enabled);
    return res.json({ success: true, schedule: sched });
  } catch (err) {
    return res.status(404).json({ success: false, error: err.message });
  }
});

app.delete('/api/admin/schedules/:id', requireAdmin, (req, res) => {
  try {
    const removed = scheduler.deleteSchedule(req.params.id);
    return res.json({ success: true, removed });
  } catch (err) {
    return res.status(404).json({ success: false, error: err.message });
  }
});

app.get('/api/admin/sessions', requireAdmin, (req, res) => {
  return res.json({ success: true, sessions });
});

// Admin Create Session
app.post('/api/admin/sessions', requireAdmin, (req, res) => {
  const { name, assignee, targetDir, sandbox, autoApprove, continueSession, allowedModes } = req.body;

  if (!name || !targetDir) {
    return res.status(400).json({ success: false, error: 'يرجى تحديد اسم الجلسة ومجلد الساندبوكس' });
  }

  // Validate directory exists
  if (!fs.existsSync(targetDir)) {
    try {
      fs.mkdirSync(targetDir, { recursive: true });
    } catch (e) {
      return res.status(400).json({ success: false, error: 'المجلد المحدد غير موجود وتعذر إنشاؤه' });
    }
  }

  const newSession = {
    id: 'sess_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex'),
    name: name.trim(),
    assignee: (assignee || 'عضو الفريق').trim(),
    role: (req.body.role || assignee || 'عضو الفريق').trim(),
    systemPrompt: (req.body.systemPrompt || '').trim(),
    namespace: (req.body.namespace || 'default').trim(),
    token: 'vibz_' + crypto.randomBytes(16).toString('hex'),
    targetDir: path.resolve(targetDir),
    engine: ['master', 'agy', 'opencode', 'codex', 'vibe', 'claude', 'dsh'].includes(req.body.engine) ? req.body.engine : 'dsh',
    model: (req.body.model || '').trim(),
    sandbox: sandbox !== false,
    autoApprove: autoApprove !== false,
    continueSession: continueSession !== false,
    allowedModes: allowedModes || 'both',
    enableMcp: req.body.enableMcp !== false,
    timeout: req.body.timeout !== undefined ? (parseInt(req.body.timeout, 10) || 0) : 0,
    telegram: req.body.telegram ? {
      enabled: req.body.telegram.enabled === true,
      botToken: (req.body.telegram.botToken || '').trim(),
      chatId: (req.body.telegram.chatId || '').trim(),
      savedConfigId: (req.body.telegram.savedConfigId || '').trim()
    } : { enabled: false },
    status: 'active',
    createdAt: new Date().toISOString(),
    lastActive: new Date().toISOString(),
    stats: { messagesCount: 0 }
  };

  // If new telegram config should be saved globally
  if (req.body.telegram && req.body.telegram.saveNewToConfigs && req.body.telegram.botToken) {
    channelManager.telegram.addOrUpdateConfig({
      name: `${name} Bot`,
      botToken: req.body.telegram.botToken,
      chatId: req.body.telegram.chatId,
      enabled: true
    });
  }

  sessions.unshift(newSession);
  saveSessions(sessions);
  channelManager.telegram.restartAllListeners();

  return res.json({ success: true, session: newSession });
});

// Admin Get Available Engines
app.get('/api/admin/engines', requireAdmin, (req, res) => {
  return res.json({
    success: true,
    engines: [
      { id: 'master', name: '👑 الوكيل العام السيادي (Master Orchestrator - Gemini Flash)', desc: 'وكيل عام ذكي يفهم السياق ويتذكر عبر MemoryZ ويتحكم بجميع الوكلاء والجلسات تلقائياً' },
      { id: 'agy', name: 'Google Antigravity CLI (agy)', desc: 'المحرك الرسمي لـ Antigravity مع دعم الساندبوكس وعزل المجلدات' },
      { id: 'dsh', name: 'DeepSeek Harness (dsh)', desc: 'محرك DeepSeek Harness بموديل DeepSeek V4.1 Flash عبر OpenRouter، وهو المحرك الافتراضي للجلسات الجديدة' },
      { id: 'opencode', name: 'OpenCode CLI (opencode)', desc: 'محرك OpenCode مفتوح المصدر متعدد النماذج مع دعم Auto-Approve' },
      { id: 'codex', name: 'OpenAI Codex CLI (codex)', desc: 'محرك OpenAI Codex المتطور للبرمجة مع دعم الفحص والتنفيذ' },
      { id: 'vibe', name: 'Mistral Vibe CLI (vibe)', desc: 'محرك Mistral AI Vibe للوكلاء التوليديين مع دعم كامل للمشاريع' },
      { id: 'claude', name: 'Anthropic Claude Code (claude)', desc: 'محرك Claude Code الرسمي مع دعم كامل للطرفية ومشاريع الأكواد' }
    ]
  });
});

// Admin Update Session
app.patch('/api/admin/sessions/:id', requireAdmin, (req, res) => {
  const { id } = req.params;
  const index = sessions.findIndex(s => s.id === id);
  if (index === -1) {
    return res.status(404).json({ success: false, error: 'الجلسة غير موجودة' });
  }

  const allowedUpdates = ['name', 'assignee', 'role', 'systemPrompt', 'namespace', 'targetDir', 'engine', 'model', 'sandbox', 'autoApprove', 'continueSession', 'allowedModes', 'enableMcp', 'timeout', 'status', 'isPinned', 'isFavorite', 'telegram'];
  for (const key of allowedUpdates) {
    if (req.body[key] !== undefined) {
      if (key === 'targetDir') {
        sessions[index][key] = path.resolve(req.body[key]);
      } else if (key === 'timeout') {
        sessions[index][key] = parseInt(req.body[key], 10) || 0;
      } else if (key === 'telegram') {
        sessions[index][key] = req.body[key] ? {
          enabled: req.body[key].enabled === true,
          botToken: (req.body[key].botToken || '').trim(),
          chatId: (req.body[key].chatId || '').trim(),
          savedConfigId: (req.body[key].savedConfigId || '').trim()
        } : { enabled: false };
      } else {
        sessions[index][key] = req.body[key];
      }
    }
  }

  saveSessions(sessions);
  channelManager.telegram.restartAllListeners();
  return res.json({ success: true, session: sessions[index] });
});

// Admin Toggle Session Flag (isPinned, isFavorite)
app.post('/api/admin/sessions/:id/toggle-flag', requireAdmin, (req, res) => {
  const { id } = req.params;
  const { flag } = req.body;
  if (!['isPinned', 'isFavorite'].includes(flag)) {
    return res.status(400).json({ success: false, error: 'خاصية غير صالحة' });
  }

  const session = sessions.find(s => s.id === id);
  if (!session) {
    return res.status(404).json({ success: false, error: 'الجلسة غير موجودة' });
  }

  session[flag] = !session[flag];
  saveSessions(sessions);
  return res.json({ success: true, session, [flag]: session[flag] });
});

// Admin Delete Session
app.delete('/api/admin/sessions/:id', requireAdmin, (req, res) => {
  const { id } = req.params;
  const index = sessions.findIndex(s => s.id === id);
  if (index === -1) {
    return res.status(404).json({ success: false, error: 'الجلسة غير موجودة' });
  }

  const removed = sessions.splice(index, 1)[0];
  saveSessions(sessions);

  // Abort any running process for this session
  if (activeChatProcesses.has(removed.token)) {
    try {
      activeChatProcesses.get(removed.token).kill('SIGTERM');
      activeChatProcesses.delete(removed.token);
    } catch (e) {}
  }

  return res.json({ success: true, message: 'تم حذف الجلسة بنجاح' });
});

// ==================== TELEGRAM INTEGRATION APIS ====================

// Get Saved Telegram Configs
app.get('/api/admin/telegram/configs', requireAdmin, (req, res) => {
  return res.json({ success: true, configs: channelManager.telegram.getConfigs() });
});

// Save or Update Telegram Config
app.post('/api/admin/telegram/configs', requireAdmin, (req, res) => {
  const { id, name, botToken, chatId, enabled } = req.body;
  if (!botToken || !botToken.trim()) {
    return res.status(400).json({ success: false, error: 'يرجى إدخال Bot Token' });
  }
  const saved = channelManager.telegram.addOrUpdateConfig({ id, name, botToken, chatId, enabled });
  return res.json({ success: true, config: saved });
});

// Delete Telegram Config
app.delete('/api/admin/telegram/configs/:id', requireAdmin, (req, res) => {
  const { id } = req.params;
  channelManager.telegram.deleteConfig(id);
  return res.json({ success: true });
});

// Test Telegram Bot Token
app.post('/api/admin/telegram/test', requireAdmin, async (req, res) => {
  const { botToken } = req.body;
  if (!botToken || !botToken.trim()) {
    return res.status(400).json({ success: false, error: 'يرجى إدخال Bot Token' });
  }
  const testRes = await channelManager.telegram.testToken(botToken);
  return res.json(testRes);
});

// ==================== MEMBER / SESSION APIS ====================

// Verify Session Token (for Member UI)
app.post('/api/session/verify', (req, res) => {
  const token = getAuthToken(req);
  if (!token) return res.status(401).json({ valid: false, error: 'التوكن مفقود' });

  // Admin access
  if (token === ADMIN_SECRET) {
    return res.json({
      valid: true,
      isAdmin: true,
      session: {
        id: 'admin_root',
        name: 'جلسة المدير الرئيسية',
        assignee: 'Administrator',
        targetDir: '/root/workspaces',
        engine: 'agy',
        model: '',
        sandbox: true,
        autoApprove: true,
        continueSession: true,
        allowedModes: 'both',
        status: 'active'
      }
    });
  }

  const session = getSessionByToken(token);
  if (!session) {
    return res.status(401).json({ valid: false, error: 'رمز الجلسة غير صالح أو تم إغلاقها' });
  }

  if (session.status === 'paused') {
    return res.status(403).json({ valid: false, error: 'هذه الجلسة موقوفة مؤقتاً من قبل الإدارة' });
  }

  return res.json({
    valid: true,
    isAdmin: false,
    session: {
      id: session.id,
      name: session.name,
      assignee: session.assignee,
      targetDir: session.targetDir,
      engine: session.engine || 'agy',
      model: session.model || '',
      sandbox: session.sandbox,
      autoApprove: session.autoApprove,
      continueSession: session.continueSession,
      allowedModes: session.allowedModes,
      enableMcp: session.enableMcp !== false,
      status: session.status,
      parentId: session.parentId || null,
      forkedFrom: session.forkedFrom || null
    }
  });
});

// Workspace File Tree Helper
function buildFileTree(dirPath, rootPath = dirPath, depth = 0, maxDepth = 6) {
  if (depth > maxDepth) return null;
  const ignoreList = new Set(['.git', 'node_modules', '.tmp', 'dist', 'build', '.cache', '.npm']);
  const result = {};

  try {
    const items = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const item of items) {
      if (ignoreList.has(item.name)) continue;
      const fullPath = path.join(dirPath, item.name);
      const relPath = path.relative(rootPath, fullPath).replace(/\\/g, '/');

      if (item.isDirectory()) {
        const children = buildFileTree(fullPath, rootPath, depth + 1, maxDepth);
        result[item.name] = {
          type: 'directory',
          path: relPath,
          children: children || {}
        };
      } else if (item.isFile()) {
        let size = 0;
        try { size = fs.statSync(fullPath).size; } catch (e) {}
        result[item.name] = {
          type: 'file',
          path: relPath,
          size
        };
      }
    }
  } catch (err) {
    console.error(`Error reading tree at ${dirPath}:`, err.message);
  }
  return result;
}

// Workspace File Tree API
app.get('/api/session/workspace/tree', (req, res) => {
  const token = getAuthToken(req);
  const session = (token === ADMIN_SECRET)
    ? (sessions.find(s => s.id === req.query.sessionId) || { targetDir: req.query.dir || '/root/workspaces' })
    : getSessionByToken(token);

  if (!session) return res.status(401).json({ success: false, error: 'غير مصرح' });
  const targetDir = path.resolve(session.targetDir);
  if (!fs.existsSync(targetDir)) {
    return res.status(404).json({ success: false, error: 'المجلد غير موجود' });
  }

  const tree = buildFileTree(targetDir, targetDir);
  return res.json({ success: true, tree, targetDir });
});

function isSensitiveSystemPath(filePath) {
  if (!filePath || typeof filePath !== 'string') return true;
  const lower = filePath.toLowerCase();
  const base = path.basename(lower);
  if (base === '.env' || base.startsWith('.env.') || base === 'telegram_configs.json') return true;
  if (lower.includes('/.ssh/') || lower.includes('/.git/') || lower.includes('/etc/shadow') || lower.includes('/etc/passwd')) return true;
  return false;
}

// Helper to resolve workspace file path reliably (handles file://, absolute paths, and relative paths)
function resolveWorkspaceFilePath(targetDir, rawPath, session = {}, token = '') {
  if (!rawPath || typeof rawPath !== 'string') return null;
  let p = rawPath.trim();
  p = p.replace(/^file:\/\//i, '');
  p = p.split('#')[0].split('?')[0];
  try { p = decodeURIComponent(p); } catch (e) {}

  const resolvedTarget = path.resolve(targetDir);
  const isAdmin = token === ADMIN_SECRET;
  const isNoSandbox = session && session.sandbox === false;
  const hasValidSession = Boolean(session && (session.id || session.token || session.targetDir));

  if (path.isAbsolute(p)) {
    const absPath = path.resolve(p);
    if (isSensitiveSystemPath(absPath)) return null;

    // 1. Direct path inside targetDir
    if (absPath.startsWith(resolvedTarget) && fs.existsSync(absPath)) {
      return absPath;
    }
    // 2. Path written with leading slash intended relative to targetDir (e.g. /myimage.png)
    const relFromTarget = path.resolve(resolvedTarget, p.replace(/^\/+/, ''));
    if (fs.existsSync(relFromTarget) && !isSensitiveSystemPath(relFromTarget)) {
      return relFromTarget;
    }
    // 3. Admin or non-sandboxed session accessing existing system path
    if ((isAdmin || isNoSandbox) && fs.existsSync(absPath)) {
      return absPath;
    }
    // 4. Authenticated session token accessing workspace or project/media directories (e.g. /root/elevenlabs, /root/wino, /root/muz, /root/test, /tmp)
    if (hasValidSession && (absPath.startsWith('/root/') || absPath.startsWith('/home/') || absPath.startsWith('/tmp/')) && fs.existsSync(absPath)) {
      return absPath;
    }
    // 5. Default fallback if relFromTarget starts with targetDir
    if (relFromTarget.startsWith(resolvedTarget) && fs.existsSync(relFromTarget)) {
      return relFromTarget;
    }
    return null;
  }

  // Relative path
  const relPath = path.resolve(resolvedTarget, p);
  if (isSensitiveSystemPath(relPath)) return null;

  if (relPath.startsWith(resolvedTarget) && fs.existsSync(relPath)) {
    return relPath;
  }
  if ((isAdmin || isNoSandbox || hasValidSession) && fs.existsSync(relPath)) {
    return relPath;
  }
  return null;
}

// Workspace File Content Preview API
app.get('/api/session/workspace/file', (req, res) => {
  const token = getAuthToken(req);
  const session = (token === ADMIN_SECRET)
    ? (sessions.find(s => s.id === req.query.sessionId) || { targetDir: req.query.dir || '/root/workspaces' })
    : getSessionByToken(token);

  if (!session) return res.status(401).json({ success: false, error: 'غير مصرح' });
  const targetDir = path.resolve(session.targetDir);
  const requestedPath = req.query.path;
  if (!requestedPath) return res.status(400).json({ success: false, error: 'المسار مطلوب' });

  const fullPath = resolveWorkspaceFilePath(targetDir, requestedPath, session, token);
  if (!fullPath) {
    return res.status(403).json({ success: false, error: 'مسار غير مسموح' });
  }

  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    return res.status(404).json({ success: false, error: 'الملف غير موجود' });
  }

  try {
    const stat = fs.statSync(fullPath);
    if (stat.size > 2 * 1024 * 1024) {
      return res.status(400).json({ success: false, error: 'حجم الملف كبير جداً للمعاينة (> 2MB)' });
    }
    const content = fs.readFileSync(fullPath, 'utf8');
    return res.json({ success: true, path: requestedPath, content, size: stat.size });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// MIME Types Map for Media & Files
const WORKSPACE_MIME_TYPES = {
  // Images
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp',
  // Video
  mp4: 'video/mp4', webm: 'video/webm', ogg: 'video/ogg', mov: 'video/quicktime',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  // Audio
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
  // Documents & Data
  pdf: 'application/pdf', json: 'application/json', txt: 'text/plain', csv: 'text/csv', xml: 'application/xml',
  // Code & text
  html: 'text/html', css: 'text/css', js: 'application/javascript', ts: 'text/plain',
  py: 'text/plain', sh: 'text/plain', md: 'text/markdown', yml: 'text/yaml', yaml: 'text/yaml',
  // Archives
  zip: 'application/zip', tar: 'application/x-tar', gz: 'application/gzip', '7z': 'application/x-7z-compressed'
};

function getWorkspaceMimeType(filePath) {
  const ext = (filePath || '').toLowerCase().split('.').pop();
  return WORKSPACE_MIME_TYPES[ext] || 'application/octet-stream';
}

// Authenticate download or media stream requests (Supports HMAC tickets, admin secret, or session tokens via query, body, or headers)
function authenticateDownloadRequest(req) {
  const token = getAuthToken(req);
  const requestedPath = req.query.path;
  const ticket = req.query.ticket;

  // 1. Ticket-based validation (HMAC signature for the specific file)
  if (requestedPath && ticket && verifyDownloadTicket(requestedPath, ticket)) {
    return {
      isTicketAuth: true,
      isAdmin: true,
      session: { id: 'ticket_access', targetDir: '/root/wino', sandbox: false },
      token: token || ADMIN_SECRET
    };
  }

  // 2. Admin Secret validation
  if (token && token === ADMIN_SECRET) {
    const session = req.query.sessionId
      ? (sessions.find(s => s.id === req.query.sessionId) || { id: req.query.sessionId, targetDir: req.query.dir || '/root/wino', sandbox: false })
      : { id: 'admin', targetDir: req.query.dir || '/root/wino', sandbox: false };
    return { isAdmin: true, session, token };
  }

  // 3. Session Token validation
  if (token) {
    const session = getSessionByToken(token);
    if (session) {
      return { isAdmin: false, session, token };
    }
  }

  return null;
}

// Workspace Raw Media Stream API (Supports images, audio, video seeking, and documents)
app.get('/api/session/workspace/raw', (req, res) => {
  const auth = authenticateDownloadRequest(req);
  if (!auth) return res.status(401).send('Unauthorized: Valid session or admin token required');
  const targetDir = path.resolve(auth.session.targetDir || '/root/wino');
  const requestedPath = req.query.path;
  if (!requestedPath) return res.status(400).send('Path is required');

  const fullPath = resolveWorkspaceFilePath(targetDir, requestedPath, auth.session, auth.token);
  if (!fullPath || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    return res.status(404).send('File not found');
  }

  const stat = fs.statSync(fullPath);
  const fileSize = stat.size;
  const mimeType = getWorkspaceMimeType(fullPath);

  // Support Range Requests for Video/Audio streaming
  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    const chunksize = (end - start) + 1;
    const file = fs.createReadStream(fullPath, { start, end });
    const head = {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': mimeType,
    };
    res.writeHead(206, head);
    file.pipe(res);
  } else {
    const head = {
      'Content-Length': fileSize,
      'Content-Type': mimeType,
      'Accept-Ranges': 'bytes'
    };
    res.writeHead(200, head);
    fs.createReadStream(fullPath).pipe(res);
  }
});

// Workspace File Download API (Triggers browser download with Content-Disposition)
const handleFileDownload = (req, res) => {
  const auth = authenticateDownloadRequest(req);
  if (!auth) {
    return res.status(401).send('Unauthorized: Valid session or admin token required (passed via ?token=..., ?ticket=..., or Authorization header)');
  }

  const requestedPath = req.query.path;
  if (!requestedPath) return res.status(400).send('Path is required');

  const targetDir = path.resolve(auth.session.targetDir || '/root/wino');
  const fullPath = resolveWorkspaceFilePath(targetDir, requestedPath, auth.session, auth.token);
  if (!fullPath || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    return res.status(404).send('File not found');
  }

  const filename = req.query.filename ? path.basename(String(req.query.filename)) : path.basename(fullPath);
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
  res.setHeader('Content-Type', getWorkspaceMimeType(fullPath));
  fs.createReadStream(fullPath).pipe(res);
};

app.get('/api/session/workspace/download', handleFileDownload);
app.get('/api/files/download', handleFileDownload);

// Workspace ZIP Download API (Supports single folder or multi-select items)
app.all('/api/session/workspace/zip', (req, res) => {
  const token = getAuthToken(req);
  const session = (token === ADMIN_SECRET)
    ? (sessions.find(s => s.id === (req.query.sessionId || req.body?.sessionId)) || { targetDir: req.query.dir || req.body?.dir || '/root/workspaces' })
    : getSessionByToken(token);

  if (!session) return res.status(401).send('Unauthorized');
  const targetDir = path.resolve(session.targetDir);
  if (!fs.existsSync(targetDir)) return res.status(404).send('Project directory not found');

  // Accept single path (via query param ?path=...) OR multiple paths (via body { paths: [...] } or query ?paths=a,b,c)
  let itemsToZip = [];
  if (req.body && Array.isArray(req.body.paths) && req.body.paths.length > 0) {
    itemsToZip = req.body.paths;
  } else if (req.query.paths) {
    itemsToZip = req.query.paths.split(',').map(s => s.trim()).filter(Boolean);
  } else if (req.query.path) {
    itemsToZip = [req.query.path.trim()];
  } else {
    itemsToZip = [''];
  }

  let archiveName = 'archive';
  if (itemsToZip.length === 1 && itemsToZip[0]) {
    archiveName = path.basename(itemsToZip[0]);
  } else {
    archiveName = path.basename(targetDir) + '_archive';
  }

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(archiveName)}.zip"`);

  const archive = new ZipArchive({
    zlib: { level: 6 }
  });

  archive.on('error', (err) => {
    console.error('Archiver error:', err);
    if (!res.headersSent) res.status(500).send('Archiving error: ' + err.message);
  });

  archive.pipe(res);

  for (const relItem of itemsToZip) {
    const safeRel = (relItem || '').replace(/^file:\/\//i, '').replace(/^(\.\.[\/\\])+/, '');
    const fullPath = resolveWorkspaceFilePath(targetDir, relItem, session, token) || path.resolve(targetDir, safeRel);

    if (!fullPath || !fullPath.startsWith(targetDir) || !fs.existsSync(fullPath)) {
      continue;
    }

    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) {
      const folderName = safeRel ? path.basename(fullPath) : '';
      archive.directory(fullPath, folderName || false, (entry) => {
        if (entry.name.includes('.git') || entry.name.includes('node_modules') || entry.name.includes('.tmp')) {
          return false;
        }
        return entry;
      });
    } else if (stat.isFile()) {
      archive.file(fullPath, { name: safeRel || path.basename(fullPath) });
    }
  }

  archive.finalize();
});

// Workspace File & Folder Upload API
app.post('/api/session/workspace/upload', upload.array('files', 100), (req, res) => {
  const token = getAuthToken(req);
  const session = (token === ADMIN_SECRET)
    ? (sessions.find(s => s.id === req.body.sessionId) || { targetDir: req.body.targetDir || '/root/workspaces' })
    : getSessionByToken(token);

  if (!session) {
    if (req.files) req.files.forEach(f => { try { fs.unlinkSync(f.path); } catch(e){} });
    return res.status(401).json({ success: false, error: 'غير مصرح' });
  }

  const targetDir = path.resolve(session.targetDir);
  if (!fs.existsSync(targetDir)) {
    if (req.files) req.files.forEach(f => { try { fs.unlinkSync(f.path); } catch(e){} });
    return res.status(404).json({ success: false, error: 'مجلد المشروع غير موجود' });
  }

  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ success: false, error: 'لم يتم استلام أي ملفات' });
  }

  let relPaths = req.body.relPaths;
  if (typeof relPaths === 'string') {
    try { relPaths = JSON.parse(relPaths); } catch(e) { relPaths = [relPaths]; }
  } else if (!Array.isArray(relPaths)) {
    relPaths = [];
  }

  const uploadedList = [];

  try {
    for (let i = 0; i < req.files.length; i++) {
      const file = req.files[i];
      const relPath = relPaths[i] || file.originalname;
      const safeRel = relPath.replace(/^(\.\.[\/\\])+/, '');
      const destPath = path.resolve(targetDir, safeRel);

      if (!destPath.startsWith(targetDir)) {
        try { fs.unlinkSync(file.path); } catch(e) {}
        continue;
      }

      const destDir = path.dirname(destPath);
      if (!fs.existsSync(destDir)) {
        fs.mkdirSync(destDir, { recursive: true });
      }

      fs.renameSync(file.path, destPath);
      uploadedList.push({ name: path.basename(destPath), path: safeRel, size: file.size });
    }

    return res.json({
      success: true,
      message: `تم رفع ${uploadedList.length} ملف بنجاح إلى مجلد المشروع`,
      uploaded: uploadedList
    });
  } catch (err) {
    if (req.files) req.files.forEach(f => { try { fs.unlinkSync(f.path); } catch(e){} });
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Helper to fetch file from URL (follows redirects up to 5 times)
function downloadFileFromUrl(urlStr, destPath, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    if (maxRedirects < 0) return reject(new Error('تجاوز الحد الأقصى لإعادة التوجيه (Too many redirects)'));

    let parsedUrl;
    try {
      parsedUrl = new URL(urlStr);
    } catch (e) {
      return reject(new Error('رابط URL غير صالح'));
    }

    const client = parsedUrl.protocol === 'https:' ? https : http;
    const req = client.get(urlStr, { timeout: 30000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const nextUrl = new URL(res.headers.location, urlStr).toString();
        return resolve(downloadFileFromUrl(nextUrl, destPath, maxRedirects - 1));
      }

      if (res.statusCode !== 200) {
        return reject(new Error(`فشل التحميل من الرابط، كود الاستجابة: ${res.statusCode}`));
      }

      const fileStream = fs.createWriteStream(destPath);
      let downloadedBytes = 0;
      const MAX_SIZE = 100 * 1024 * 1024; // 100MB

      res.on('data', (chunk) => {
        downloadedBytes += chunk.length;
        if (downloadedBytes > MAX_SIZE) {
          req.destroy();
          fileStream.close();
          try { fs.unlinkSync(destPath); } catch (e) {}
          return reject(new Error('حجم الملف المحمل تجاوز الحد الأقصى (100MB)'));
        }
      });

      res.pipe(fileStream);

      fileStream.on('finish', () => {
        fileStream.close(() => resolve({ size: downloadedBytes }));
      });

      fileStream.on('error', (err) => {
        try { fs.unlinkSync(destPath); } catch (e) {}
        reject(err);
      });
    });

    req.on('timeout', () => {
      req.destroy();
      try { fs.unlinkSync(destPath); } catch (e) {}
      reject(new Error('انتهت مهلة الاتصال بالرابط (Connection timeout)'));
    });

    req.on('error', (err) => {
      try { fs.unlinkSync(destPath); } catch (e) {}
      reject(err);
    });
  });
}

// Workspace Fetch URL API
app.post('/api/session/workspace/fetch-url', async (req, res) => {
  const token = getAuthToken(req);
  const session = (token === ADMIN_SECRET)
    ? (sessions.find(s => s.id === req.body.sessionId) || { targetDir: req.body.targetDir || '/root/workspaces' })
    : getSessionByToken(token);

  if (!session) return res.status(401).json({ success: false, error: 'غير مصرح' });

  const targetDir = path.resolve(session.targetDir);
  if (!fs.existsSync(targetDir)) {
    return res.status(404).json({ success: false, error: 'مجلد المشروع غير موجود' });
  }

  const { url, filename, subDir } = req.body;
  if (!url || typeof url !== 'string' || !url.trim().startsWith('http')) {
    return res.status(400).json({ success: false, error: 'يرجى تقديم رابط صالح يبدأ بـ http أو https' });
  }

  const cleanUrl = url.trim();
  let targetFilename = (filename || '').trim();
  if (!targetFilename) {
    try {
      const u = new URL(cleanUrl);
      targetFilename = path.basename(u.pathname) || 'downloaded_' + Date.now();
    } catch (e) {
      targetFilename = 'downloaded_' + Date.now();
    }
  }

  targetFilename = path.basename(targetFilename).replace(/[^a-zA-Z0-9._\-\u0600-\u06FF]/g, '_');

  let destDir = targetDir;
  if (subDir && typeof subDir === 'string') {
    const safeSub = subDir.replace(/^(\.\.[\/\\])+/, '');
    destDir = path.resolve(targetDir, safeSub);
    if (!destDir.startsWith(targetDir)) destDir = targetDir;
  }

  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }

  const destPath = path.join(destDir, targetFilename);

  try {
    const result = await downloadFileFromUrl(cleanUrl, destPath);
    const rel = path.relative(targetDir, destPath).replace(/\\/g, '/');
    return res.json({
      success: true,
      message: `تم جلب وحفظ الملف بنجاح: ${targetFilename}`,
      file: {
        name: targetFilename,
        path: rel,
        size: result.size
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'تعذر جلب الرابط: ' + err.message });
  }
});

// Central Session Chat Dispatcher (Shared by Web API, Telegram Bot, and external channels)
async function dispatchSessionChatTask({
  session,
  prompt,
  memoryRefs = [],
  conversationId = null,
  continueSession = true,
  isFirstForkTurn = false,
  isEditedTurn = false,
  isAdmin = false,
  model = null,
  effort = null,
  source = 'web',
  telegramMeta = null
}) {
  const userPrompt = (prompt || '').trim();
  if (!userPrompt) {
    throw new Error('نص البرومبت فارغ');
  }

  const TAINTED_ID = 'a04fae20-6df7-4954-aff2-a9d6147fdbcd';
  let effectiveConvId = (conversationId && conversationId !== TAINTED_ID) ? conversationId : null;
  if (!effectiveConvId && continueSession && session.conversationId && session.conversationId !== TAINTED_ID) {
    effectiveConvId = session.conversationId;
  }

  // 1. Attach MemoryZ memories if provided
  let finalPrompt = userPrompt;
  if (Array.isArray(memoryRefs) && memoryRefs.length > 0) {
    try {
      const memoryXml = await memoryz.resolveMemoryAttachments(memoryRefs);
      if (memoryXml) {
        finalPrompt = `${memoryXml}${finalPrompt}`;
      }
    } catch (e) {
      console.warn('Could not attach MemoryZ references:', e.message);
    }
  }

  // 1b. If session is forked or edited, inject clean context up to this point
  const shouldInjectContext = (session.forkedFrom && (!conversationId || isFirstForkTurn)) ||
                              isEditedTurn ||
                              (!conversationId && session.parentId);

  if (shouldInjectContext) {
    try {
      let pastMessages = getSessionChatMessages(session.id);
      if (Array.isArray(pastMessages) && pastMessages.length > 0) {
        // Exclude intermediate steps and error messages to keep context pure and compact
        pastMessages = pastMessages.filter(m => !m.isIntermediate && !m.isError && (m.content || '').trim().length > 0);

        // Keep at most the last 12 relevant turns prior to this point to prevent prompt bloating
        if (pastMessages.length > 12) {
          pastMessages = pastMessages.slice(-12);
        }

        const contextTurns = pastMessages.map(m => {
          const roleLabel = m.role === 'user' ? 'المستخدم (User)' : 'المساعد (AI Assistant)';
          let text = (m.content || '').trim();
          // Cap long assistant responses to 500 characters
          if (m.role === 'assistant' && text.length > 500) {
            text = text.slice(0, 500) + '... [تم اختصار الرد السابق للحفاظ على سرعة الاستجابة]';
          }
          return `[${roleLabel}]:\n${text}`;
        }).join('\n\n---\n\n');

        const noticeHeader = isEditedTurn
          ? `[تنبيه تعديل مسار الحوار / Conversation Branch Edited]:
تم تعديل الحوار واستئناف الدردشة ابتداءً من هذه النقطة. تم حذف كافة الردود والرسائل اللاحقة، والمطلوب إكمال العمل بناءً على سياق الحوار السابق فقط واستبعاد أي افتراضات أو خطوات لرسائل لاحقة محذوفة:`
          : (session.forkedFrom
              ? `[تنبيه سياق التفريع / Forked Branch Context]:
هذه جلسة متفرعة (Fork) من الجلسة: "${session.forkedFrom.sessionName}".
المطلوب منك هو إكمال العمل على المسار الجديد بناءً على سياق الحوار السابق حتى نقطة التفريع، واستبعاد أي مهام أو أحداث لم تكن موجودة في هذا السياق:`
              : `[سياق الحوار السابق / Prior Conversation Context]:`);

        const contextNotice = `${noticeHeader}

--- بداية سياق الحوار السابق ---
${contextTurns}
--- نهاية سياق الحوار السابق ---

`;
        finalPrompt = `${contextNotice}${finalPrompt}`;
      }
    } catch (e) {
      console.warn('Could not inject context:', e.message);
    }
  }

  // 2. Immediately record user prompt in server chat log
  appendSessionChatMessage(session.id, {
    id: Date.now(),
    role: 'user',
    content: userPrompt,
    source: source || 'web',
    time: new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })
  });

  const startTime = Date.now();

  // 3. Register job in persistent jobs manager
  const isAgy = (session.engine || 'agy').toLowerCase() === 'agy';
  const defaultAgyModel = modelsRegistry.getDefaultModel('agy');
  const chosenModel = model || session.model || (isAgy ? defaultAgyModel.id : '');
  const inferredEffort = modelsRegistry.inferEffortFromId(chosenModel);
  const chosenEffort = inferredEffort || effort || session.effort || (isAgy ? (defaultAgyModel.effort || 'low') : '');
  const job = await jobsManager.createJob({
    sessionId: session.id,
    engine: session.engine || 'agy',
    model: chosenModel,
    targetDir: session.targetDir,
    prompt: userPrompt,
    memoryRefs
  });

  // 4. Register job state for active client polling & workflow tracking
  const jobRecord = {
    jobId: job.jobId,
    sessionId: session.id,
    prompt: userPrompt,
    startTime,
    status: 'running',
    response: null,
    currentStep: null,
    partialText: '',
    intermediateMessages: [],
    steps: []
  };
  activeChatJobs.set(session.id, jobRecord);

  // 5. Execute engine asynchronously with real-time progress callbacks
  const configuredTimeout = session.timeoutMs ?? (session.timeout ? session.timeout * 60000 : 0) ?? (process.env.SESSION_TIMEOUT_MS ? parseInt(process.env.SESSION_TIMEOUT_MS, 10) : 0);

  return new Promise((resolve, reject) => {
    executeEngineTask(session, finalPrompt, {
      conversationId: isEditedTurn ? null : effectiveConvId,
      continueSession,
      model: chosenModel,
      effort: chosenEffort,
      timeout: configuredTimeout,
      systemPrompt: session.systemPrompt,
      onSpawn: (child) => {
        activeChatProcesses.set(session.token, child);
        jobsManager.registerProcess(job.jobId, child);
      },
      onUpdate: (evt) => {
        if (evt.type === 'tool_start') {
          const cmd = evt.toolInfo?.parameters?.CommandLine || evt.toolInfo?.parameters?.command || evt.toolInfo?.parameters?.TargetFile || '';
          jobRecord.currentStep = {
            name: evt.toolName,
            detail: cmd,
            startTime: Date.now(),
            status: 'running'
          };
        } else if (evt.type === 'tool_end') {
          if (jobRecord.currentStep && jobRecord.currentStep.status === 'running') {
            jobRecord.currentStep.status = 'done';
            jobRecord.currentStep.duration = evt.duration;
          }
          jobRecord.steps.push({
            name: evt.toolName,
            detail: evt.toolInfo?.parameters?.CommandLine || evt.toolInfo?.parameters?.command || '',
            duration: evt.duration,
            status: 'done'
          });
        } else if (evt.type === 'text_delta') {
          jobRecord.partialText = (jobRecord.partialText || '') + evt.delta;
        } else if (evt.type === 'intermediate_message' && evt.intermediateMessage) {
          const msgText = (evt.intermediateMessage.content || evt.text || '').trim();
          if (msgText) {
            const intermediateObj = {
              id: Date.now(),
              role: 'assistant',
              content: msgText,
              isIntermediate: true,
              time: new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })
            };
            jobRecord.intermediateMessages.push(intermediateObj);
            appendSessionChatMessage(session.id, intermediateObj);
          }
        }
      }
    }).then(async (result) => {
      activeChatProcesses.delete(session.token);

      // Update Session Stats & Persist Isolated Conversation ID
      if (!isAdmin) {
        session.lastActive = new Date().toISOString();
        session.stats.messagesCount = (session.stats.messagesCount || 0) + 1;
        if (result.conversationId && result.conversationId !== 'a04fae20-6df7-4954-aff2-a9d6147fdbcd') {
          session.conversationId = result.conversationId;
        }
        if (chosenModel && chosenModel !== session.model) {
          session.model = chosenModel;
        }
        if (chosenEffort && chosenEffort !== session.effort) {
          session.effort = chosenEffort;
        }
        saveSessions(sessions);
      }

      // Determine final content - if an intermediate message was already posted, avoid repeating it
      let finalContent = (result.responseText || '').trim();
      if (jobRecord.intermediateMessages && jobRecord.intermediateMessages.length > 0) {
        for (const im of jobRecord.intermediateMessages) {
          const imContent = (im.content || '').trim();
          if (imContent && finalContent.startsWith(imContent)) {
            finalContent = finalContent.slice(imContent.length).trim();
          }
        }
      }

      const hasFinalText = finalContent.length > 0;
      const contentToPost = hasFinalText ? finalContent : (jobRecord.intermediateMessages.length === 0 ? (result.responseText || 'تمت العملية بنجاح') : null);

      let assistantMsg = null;
      if (contentToPost) {
        assistantMsg = {
          id: Date.now(),
          role: 'assistant',
          content: contentToPost,
          conversationId: result.conversationId,
          duration: result.duration,
          isError: result.isError,
          usage: result.usage || null,
          model: chosenModel || result.model || null,
          effort: chosenEffort || result.effort || null,
          steps: jobRecord.steps && jobRecord.steps.length > 0 ? jobRecord.steps : undefined,
          time: new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })
        };
        appendSessionChatMessage(session.id, assistantMsg);
      }

      // Complete persistent job
      await jobsManager.completeJob(job.jobId, {
        responseText: result.responseText,
        conversationId: result.conversationId,
        duration: result.duration,
        isError: result.isError,
        error: result.error,
        usage: result.usage,
        model: chosenModel || result.model,
        effort: chosenEffort || result.effort
      });

      // Update memory job record for legacy polling
      jobRecord.status = result.isError ? 'error' : 'done';
      jobRecord.response = result.responseText;
      jobRecord.conversationId = result.conversationId;
      jobRecord.duration = result.duration;
      jobRecord.isError = result.isError;
      jobRecord.completedAt = Date.now();
      jobRecord.currentStep = null;

      setTimeout(() => {
        if (activeChatJobs.get(session.id) === jobRecord) {
          activeChatJobs.delete(session.id);
        }
      }, 180000);

      // Broadcast Agent Response to active channels (e.g. Telegram)
      if (channelManager) {
        channelManager.broadcastAgentResponse(session, contentToPost || result.responseText, {
          duration: result.duration,
          isError: result.isError,
          source
        });
      }

      resolve({
        success: !result.isError,
        response: result.responseText,
        responseText: result.responseText,
        conversationId: result.conversationId,
        duration: result.duration,
        status: 'completed',
        usage: result.usage || null,
        model: chosenModel || result.model || null,
        effort: chosenEffort || result.effort || null,
        isError: result.isError,
        steps: jobRecord.steps
      });
    }).catch(async (err) => {
      activeChatProcesses.delete(session.token);

      const errorMsg = err.message || 'خطأ أثناء تنفيذ العملية';
      const assistantMsg = {
        id: Date.now(),
        role: 'assistant',
        content: errorMsg,
        isError: true,
        time: new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })
      };
      appendSessionChatMessage(session.id, assistantMsg);

      await jobsManager.completeJob(job.jobId, {
        responseText: '',
        isError: true,
        error: errorMsg
      });

      jobRecord.status = 'error';
      jobRecord.response = errorMsg;
      jobRecord.isError = true;
      jobRecord.completedAt = Date.now();

      if (channelManager) {
        channelManager.broadcastAgentResponse(session, `❌ خطأ أثناء تنفيذ العملية: ${errorMsg}`, {
          duration: '0s',
          isError: true,
          source
        });
      }

      reject(err);
    });
  });
}

// Member / Agent Chat Execution (Background-Persistent with Multi-Engine & MemoryZ Support)
app.post('/api/session/chat', async (req, res) => {
  const token = getAuthToken(req);
  let session = null;
  let isAdmin = false;

  if (token === ADMIN_SECRET) {
    isAdmin = true;
    const targetDir = req.body.targetDir || '/root/workspaces';
    session = {
      id: req.body.sessionId || 'admin_exec',
      token: ADMIN_SECRET,
      targetDir: targetDir,
      engine: req.body.engine || 'agy',
      model: req.body.model || '',
      systemPrompt: req.body.systemPrompt || '',
      sandbox: req.body.sandbox !== false,
      autoApprove: req.body.autoApprove !== false,
      continueSession: req.body.continueSession !== false
    };
  } else {
    session = getSessionByToken(token);
  }

  if (!session) {
    return res.status(401).json({ success: false, error: 'رمز الجلسة غير صالح أو مغلق' });
  }

  if (session.status === 'paused') {
    return res.status(403).json({ success: false, error: 'الجلسة موقوفة حالياً من قبل الإدارة' });
  }

  // Check if a task is already executing for this session
  const existingJob = activeChatJobs.get(session.id);
  if (existingJob && existingJob.status === 'running') {
    return res.json({
      success: true,
      jobAlreadyRunning: true,
      job: {
        jobId: existingJob.jobId,
        prompt: existingJob.prompt,
        elapsedSeconds: ((Date.now() - existingJob.startTime) / 1000).toFixed(1),
        startTime: existingJob.startTime,
        status: 'running'
      }
    });
  }

  // Disable socket timeouts for this request so long-running operations never get prematurely dropped
  req.setTimeout(0);
  res.setTimeout(0);

  const { prompt, conversationId, continueSession, isFirstForkTurn, isEditedTurn, model, effort } = req.body;
  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
    return res.status(400).json({ success: false, error: 'نص البرومبت فارغ' });
  }

  try {
    const outcome = await dispatchSessionChatTask({
      session,
      prompt,
      memoryRefs: req.body.memoryRefs || req.body.memory_refs || [],
      conversationId: isEditedTurn ? null : conversationId,
      continueSession: isEditedTurn ? false : continueSession,
      model,
      effort,
      isFirstForkTurn,
      isEditedTurn: !!isEditedTurn,
      isAdmin,
      source: 'web'
    });

    if (outcome.isError) {
      return res.status(500).json({
        success: false,
        error: outcome.responseText,
        duration: outcome.duration,
        conversationId: outcome.conversationId
      });
    }

    return res.json({
      success: true,
      response: outcome.responseText,
      conversationId: outcome.conversationId,
      duration: outcome.duration,
      status: 'completed',
      usage: outcome.usage,
      model: outcome.model,
      effort: outcome.effort
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ أثناء تنفيذ العملية' });
  }
});

// Check Active Background Chat Job for Session
app.get('/api/session/chat/active/:sessionId', (req, res) => {
  const token = getAuthToken(req);
  const session = (token === ADMIN_SECRET)
    ? (sessions.find(s => s.id === req.params.sessionId) || { id: req.params.sessionId })
    : getSessionByToken(token);

  if (!session) return res.status(401).json({ success: false, error: 'غير مصرح' });

  let job = activeChatJobs.get(session.id);
  if (!job && jobsManager && typeof jobsManager.getActiveJobForSession === 'function') {
    const mgrJob = jobsManager.getActiveJobForSession(session.id);
    if (mgrJob) {
      job = {
        jobId: mgrJob.jobId,
        prompt: mgrJob.prompt,
        startTime: mgrJob.startTime,
        status: mgrJob.status,
        currentStep: mgrJob.currentStep,
        partialText: mgrJob.partialOutput || '',
        intermediateMessages: [],
        steps: mgrJob.steps || []
      };
    }
  }

  if (!job) {
    return res.json({ success: true, active: false });
  }

  if (job.status === 'running') {
    const elapsedSeconds = ((Date.now() - job.startTime) / 1000).toFixed(1);
    return res.json({
      success: true,
      active: true,
      job: {
        jobId: job.jobId,
        prompt: job.prompt,
        startTime: job.startTime,
        elapsedSeconds,
        status: 'running',
        currentStep: job.currentStep || null,
        partialText: job.partialText || '',
        intermediateCount: (job.intermediateMessages || []).length,
        steps: job.steps || []
      }
    });
  }

  return res.json({
    success: true,
    active: false,
    completed: true,
    job: {
      jobId: job.jobId,
      status: job.status,
      response: job.response,
      conversationId: job.conversationId,
      duration: job.duration,
      isError: job.isError
    }
  });
});

// Get Live Job Progress / Status (Protected by Session Token or Admin Secret)
app.get(['/api/session/job/progress/:jobId', '/api/jobs/:jobId/progress'], (req, res) => {
  const token = getAuthToken(req);
  if (!token) return res.status(401).json({ success: false, error: 'غير مصرح (Missing token)' });

  const job = jobsManager.getJob(req.params.jobId);
  if (!job) return res.status(404).json({ success: false, error: 'المهمة غير موجودة' });

  // Verify access: Admin or session owner
  if (token !== ADMIN_SECRET) {
    const session = getSessionByToken(token);
    if (!session || (job.sessionId && session.id !== job.sessionId)) {
      return res.status(403).json({ success: false, error: 'غير مصرح للوصول إلى هذه المهمة' });
    }
  }

  return res.json({
    success: true,
    job: {
      jobId: job.jobId,
      sessionId: job.sessionId,
      engine: job.engine,
      model: job.model,
      status: job.status,
      elapsedSeconds: job.currentElapsed,
      startTime: job.startTime,
      endTime: job.endTime,
      currentStep: job.currentStep || null,
      stepsCount: (job.steps || []).length,
      recentSteps: (job.steps || []).slice(-10),
      progressHistory: (job.progressHistory || []).slice(-15),
      partialOutput: (job.partialOutput || '').slice(-2500),
      hasResult: Boolean(job.response),
      error: job.error
    }
  });
});

// Abort Chat Task for Session
app.post('/api/session/chat/abort', (req, res) => {
  const token = getAuthToken(req);
  const session = (token === ADMIN_SECRET)
    ? (sessions.find(s => s.id === req.body.sessionId) || { token: ADMIN_SECRET, id: req.body.sessionId || 'admin_exec' })
    : getSessionByToken(token);

  if (!session) return res.status(401).json({ success: false, error: 'غير مصرح' });

  if (activeChatProcesses.has(session.token)) {
    try {
      activeChatProcesses.get(session.token).kill('SIGTERM');
      activeChatProcesses.delete(session.token);
    } catch (e) {}
  }

  if (activeChatJobs.has(session.id)) {
    const job = activeChatJobs.get(session.id);
    job.status = 'aborted';
    activeChatJobs.delete(session.id);
  }

  return res.json({ success: true, message: 'تم إيقاف تنفيذ المهمة' });
});

// Get / Save Session Chat Messages (Persistent Chat across devices with auto-hydration)
app.get('/api/session/messages/:sessionId', (req, res) => {
  const token = getAuthToken(req);
  const session = (token === ADMIN_SECRET) ? sessions.find(s => s.id === req.params.sessionId) : getSessionByToken(token);
  if (!session) return res.status(401).json({ success: false, error: 'غير مصرح' });

  // Auto-hydrate messages from jobsManager in case external MCP commands arrived
  const messages = hydrateSessionChatFromJobs(session.id, jobsManager);
  return res.json({ success: true, messages });
});

app.post('/api/session/messages/:sessionId', (req, res) => {
  const token = getAuthToken(req);
  const session = (token === ADMIN_SECRET) ? sessions.find(s => s.id === req.params.sessionId) : getSessionByToken(token);
  if (!session) return res.status(401).json({ success: false, error: 'غير مصرح' });

  const { messages } = req.body;
  if (Array.isArray(messages)) {
    const ok = saveSessionChatMessages(session.id, messages);
    if (ok) return res.json({ success: true });
    return res.status(500).json({ success: false, error: 'تعذر حفظ الرسائل على الخادم' });
  }
  return res.status(400).json({ success: false, error: 'بيانات غير صالحة' });
});

// ==================== FORK & BRANCHING APIS ====================

// Fork a new session from a specific message / turn
app.post('/api/session/fork', async (req, res) => {
  const token = getAuthToken(req);
  if (!token) return res.status(401).json({ success: false, error: 'غير مصرح' });

  let parentSession = null;
  if (token === ADMIN_SECRET) {
    const parentId = req.body.sessionId;
    parentSession = sessions.find(s => s.id === parentId);
  } else {
    parentSession = getSessionByToken(token);
  }

  if (!parentSession) {
    return res.status(404).json({ success: false, error: 'الجلسة غير موجودة أو تم إغلاقها' });
  }

  const { messageId, messageIndex, name } = req.body;
  const parentMessages = getSessionChatMessages(parentSession.id);

  if (!parentMessages || parentMessages.length === 0) {
    return res.status(400).json({ success: false, error: 'لا توجد رسائل في هذه الجلسة للتفريع منها' });
  }

  // Find index of target message
  let targetIndex = -1;
  if (messageId !== undefined && messageId !== null) {
    targetIndex = parentMessages.findIndex(m => String(m.id) === String(messageId));
  }
  if (targetIndex === -1 && typeof messageIndex === 'number' && messageIndex >= 0 && messageIndex < parentMessages.length) {
    targetIndex = messageIndex;
  }
  if (targetIndex === -1) {
    targetIndex = parentMessages.length - 1;
  }

  const targetMessage = parentMessages[targetIndex];
  // Slice messages up to and including target message
  const forkedMessages = parentMessages.slice(0, targetIndex + 1);

  // Generate branch snippet for default naming
  const rawSnippet = (targetMessage.content || '').replace(/\s+/g, ' ').trim();
  const snippet = rawSnippet.length > 30 ? rawSnippet.slice(0, 30) + '...' : rawSnippet;

  const forkedSessionId = 'sess_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
  const forkedToken = 'vibz_' + crypto.randomBytes(16).toString('hex');

  const forkedSession = {
    id: forkedSessionId,
    name: (name && name.trim()) ? name.trim() : `${parentSession.name} (فرع: ${snippet || '#' + (targetIndex + 1)})`,
    assignee: parentSession.assignee || 'عضو الفريق',
    role: parentSession.role || parentSession.assignee || 'عضو الفريق',
    systemPrompt: parentSession.systemPrompt || '',
    namespace: parentSession.namespace || 'default',
    token: forkedToken,
    targetDir: path.resolve(parentSession.targetDir),
    engine: parentSession.engine || 'agy',
    model: parentSession.model || '',
    sandbox: parentSession.sandbox !== false,
    autoApprove: parentSession.autoApprove !== false,
    continueSession: parentSession.continueSession !== false,
    allowedModes: parentSession.allowedModes || 'both',
    enableMcp: parentSession.enableMcp !== false,
    status: 'active',
    createdAt: new Date().toISOString(),
    lastActive: new Date().toISOString(),
    parentId: parentSession.id,
    forkedFrom: {
      sessionId: parentSession.id,
      sessionName: parentSession.name,
      messageId: targetMessage.id,
      messageRole: targetMessage.role,
      messageSnippet: snippet,
      atIndex: targetIndex,
      totalMessages: forkedMessages.length,
      forkedAt: new Date().toISOString()
    },
    stats: {
      messagesCount: forkedMessages.filter(m => m.role === 'user').length
    }
  };

  // Prepend to sessions list and persist
  sessions.unshift(forkedSession);
  saveSessions(sessions);

  // Persist sliced messages for this forked session
  saveSessionChatMessages(forkedSessionId, forkedMessages);

  return res.json({
    success: true,
    session: forkedSession,
    url: `/agent.html?token=${forkedToken}`,
    message: 'تم تفريع الجلسة بنجاح'
  });
});

// Edit message and truncate subsequent conversation history in current session
app.post('/api/session/message/edit', async (req, res) => {
  const token = getAuthToken(req);
  if (!token) return res.status(401).json({ success: false, error: 'غير مصرح' });

  let session = null;
  if (token === ADMIN_SECRET) {
    const sId = req.body.sessionId;
    session = sessions.find(s => s.id === sId);
  } else {
    session = getSessionByToken(token);
  }

  if (!session) {
    return res.status(404).json({ success: false, error: 'الجلسة غير موجودة أو تم إغلاقها' });
  }

  const { messageId, messageIndex, newContent, action } = req.body;
  if (typeof newContent !== 'string' || !newContent.trim()) {
    return res.status(400).json({ success: false, error: 'نص الرسالة فارغ' });
  }

  const messages = getSessionChatMessages(session.id);
  if (!messages || messages.length === 0) {
    return res.status(400).json({ success: false, error: 'لا توجد رسائل في هذه الجلسة' });
  }

  // Find index of target message
  let targetIndex = -1;
  if (messageId !== undefined && messageId !== null) {
    targetIndex = messages.findIndex(m => String(m.id) === String(messageId));
  }
  if (targetIndex === -1 && typeof messageIndex === 'number' && messageIndex >= 0 && messageIndex < messages.length) {
    targetIndex = messageIndex;
  }
  if (targetIndex === -1) {
    return res.status(404).json({ success: false, error: 'الرسالة المطلوبة غير موجودة' });
  }

  const targetMessage = messages[targetIndex];
  const targetTimestamp = targetMessage.id || Date.now();

  // Abort any active execution for this session
  if (activeChatProcesses.has(session.token)) {
    try {
      activeChatProcesses.get(session.token).kill('SIGTERM');
      activeChatProcesses.delete(session.token);
    } catch (e) {}
  }
  if (activeChatJobs.has(session.id)) {
    activeChatJobs.delete(session.id);
  }

  const isSaveOnly = action === 'save_only' || targetMessage.role === 'assistant';
  const result = truncateSessionChatMessages(session.id, targetIndex, newContent, isSaveOnly);
  if (!result) {
    return res.status(500).json({ success: false, error: 'تعذر تعديل وحفظ الرسائل' });
  }

  // Prune any persistent jobs from jobsManager that started after this point
  if (jobsManager && typeof jobsManager.pruneJobsForSessionAfter === 'function') {
    jobsManager.pruneJobsForSessionAfter(session.id, targetTimestamp - 500);
  }

  // Update session message stats
  if (!session.stats) session.stats = { messagesCount: 0 };
  session.stats.messagesCount = result.truncated.filter(m => m.role === 'user').length;
  session.lastActive = new Date().toISOString();
  saveSessions(sessions);

  return res.json({
    success: true,
    message: isSaveOnly ? 'تم حفظ التعديل وحذف الردود اللاحقة بنجاح' : 'تم تهيئة المحادثة لاستئناف الدردشة من الرسالة المعدلة',
    messages: result.truncated,
    targetIndex,
    deletedCount: Math.max(0, messages.length - (isSaveOnly ? targetIndex + 1 : targetIndex))
  });
});

// Get branches / family tree for a session
app.get('/api/session/branches/:sessionId?', (req, res) => {
  const token = getAuthToken(req);
  if (!token) return res.status(401).json({ success: false, error: 'غير مصرح' });

  let currentSession = null;
  if (token === ADMIN_SECRET) {
    const sId = req.params.sessionId || req.query.sessionId;
    currentSession = sessions.find(s => s.id === sId) || sessions[0];
  } else {
    currentSession = getSessionByToken(token);
  }

  if (!currentSession) {
    return res.status(404).json({ success: false, error: 'الجلسة غير موجودة' });
  }

  // Find root session
  let rootSession = currentSession;
  const visited = new Set([rootSession.id]);
  while (rootSession.parentId) {
    const parent = sessions.find(s => s.id === rootSession.parentId);
    if (!parent || visited.has(parent.id)) break;
    visited.add(parent.id);
    rootSession = parent;
  }

  // Collect all family sessions in this tree
  function getDescendants(parentId) {
    const children = sessions.filter(s => s.parentId === parentId);
    let result = [...children];
    for (const child of children) {
      result = result.concat(getDescendants(child.id));
    }
    return result;
  }

  const allTreeSessions = [rootSession, ...getDescendants(rootSession.id)];
  // Remove duplicates
  const uniqueTreeSessions = Array.from(new Map(allTreeSessions.map(s => [s.id, s])).values());

  const family = uniqueTreeSessions.map(s => ({
    id: s.id,
    name: s.name,
    token: s.token,
    parentId: s.parentId || null,
    forkedFrom: s.forkedFrom || null,
    engine: s.engine || 'agy',
    targetDir: s.targetDir,
    createdAt: s.createdAt,
    lastActive: s.lastActive,
    messagesCount: s.stats?.messagesCount || 0,
    isCurrent: s.id === currentSession.id
  }));

  const directForks = sessions.filter(s => s.parentId === currentSession.id).map(s => ({
    id: s.id,
    name: s.name,
    token: s.token,
    forkedFrom: s.forkedFrom || null,
    createdAt: s.createdAt,
    messagesCount: s.stats?.messagesCount || 0
  }));

  const parent = currentSession.parentId ? sessions.find(s => s.id === currentSession.parentId) : null;

  return res.json({
    success: true,
    currentSessionId: currentSession.id,
    rootSession: { id: rootSession.id, name: rootSession.name, token: rootSession.token },
    parent: parent ? { id: parent.id, name: parent.name, token: parent.token } : null,
    directForks,
    family
  });
});

// ==================== MCP (MEMORYZ) APIS ====================

// Check MCP / MemoryZ status
app.get('/api/mcp/status', (req, res) => {
  execFile('agy', ['mcp', 'list'], (error, stdout) => {
    const isConfigured = !error && stdout.includes('memoryz');
    return res.json({
      success: true,
      mcpEnabled: true,
      serverName: 'memoryz',
      configured: isConfigured,
      rawList: stdout || ''
    });
  });
});

// Recall memories from MemoryZ (Native HTTP SDK with CLI fallback)
app.post('/api/mcp/memoryz/recall', async (req, res) => {
  const { query, limit, namespace } = req.body;
  const q = (query || '').trim();
  const lim = limit ? parseInt(limit, 10) : 5;

  try {
    const data = await memoryz.recallMemory({ query: q || 'all', namespace, limit: lim, format: 'full' });
    const memories = Array.isArray(data) ? data : (data?.memories || data?.results || []);
    return res.json({ success: true, memories });
  } catch (sdkErr) {
    const args = ['recall', q || 'all', '--json', `--limit=${lim}`];
    execFile('memoryz', args, { timeout: 15000 }, (err, stdout) => {
      if (err && !stdout) {
        return res.status(500).json({ success: false, error: sdkErr.message });
      }
      try {
        const memories = JSON.parse(stdout.trim());
        return res.json({ success: true, memories });
      } catch (e) {
        return res.json({ success: true, memories: [], raw: stdout });
      }
    });
  }
});

// Store a new memory atom into MemoryZ (Native HTTP SDK with CLI fallback)
app.post('/api/mcp/memoryz/store', async (req, res) => {
  const { type, content, title, namespace } = req.body;
  if (!content || !content.trim()) {
    return res.status(400).json({ success: false, error: 'المحتوى مطلوب' });
  }

  try {
    const stored = await memoryz.storeMemory({
      content: content.trim(),
      title: title ? title.trim() : undefined,
      type: type || 'note',
      namespace: namespace || 'vibzcode',
      agentId: 'web-console',
      source: 'vibzcode:web'
    });
    return res.json({ success: true, message: 'تم حفظ الذاكرة بنجاح', memory: stored });
  } catch (sdkErr) {
    const args = ['store', `--type=${type || 'note'}`, `--content=${content.trim()}`];
    if (title && title.trim()) args.push(`--title=${title.trim()}`);
    execFile('memoryz', args, { timeout: 15000 }, (err, stdout) => {
      if (err && !stdout) {
        return res.status(500).json({ success: false, error: sdkErr.message });
      }
      return res.json({ success: true, message: stdout.trim() || 'تم حفظ الذاكرة بنجاح' });
    });
  }
});

// Get Context block for prompt injection (Native HTTP SDK)
app.post('/api/mcp/memoryz/context', async (req, res) => {
  const { query, namespace } = req.body;
  const q = (query || '').trim();

  try {
    const data = await memoryz.recallMemory({ query: q || 'general', namespace, limit: 5, format: 'full' });
    const list = Array.isArray(data) ? data : (data?.memories || data?.results || []);
    let xml = '<memoryz_context>\n';
    for (const m of list) {
      xml += `  <memory type="${m.type || 'note'}" title="${(m.title || '').replace(/"/g, '&quot;')}" hash="${m.hash || ''}">\n    ${m.content || ''}\n  </memory>\n`;
    }
    xml += '</memoryz_context>';
    return res.json({ success: true, context: xml });
  } catch (sdkErr) {
    execFile('memoryz', ['context', q || 'general'], { timeout: 15000 }, (err, stdout) => {
      if (err && !stdout) {
        return res.status(500).json({ success: false, error: sdkErr.message });
      }
      return res.json({ success: true, context: stdout.trim() });
    });
  }
});

// ==================== MASTER ORCHESTRATOR AGENT APIS ====================

// Chat directly with the Resident Master Orchestrator Agent
app.post('/api/orchestrator/master', async (req, res) => {
  const token = getAuthToken(req);
  if (token !== ADMIN_SECRET && !getSessionByToken(token)) {
    return res.status(401).json({ success: false, error: 'غير مصرح' });
  }

  const { prompt, model, sessionId } = req.body;
  if (!prompt || !String(prompt).trim()) {
    return res.status(400).json({ success: false, error: 'يرجى إدخال الأمر الموجه للوكيل العام' });
  }

  try {
    const outcome = await masterAgent.chat(String(prompt).trim(), {
      model,
      sessionId: sessionId || MASTER_SESSION_ID,
      sender: 'Web Orchestrator'
    });
    return res.json({
      success: !outcome.isError,
      response: outcome.responseText,
      model: outcome.model,
      duration: outcome.duration,
      steps: outcome.steps,
      usage: outcome.usage
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Get Master Orchestrator Chat History
app.get('/api/orchestrator/master/history', (req, res) => {
  const token = getAuthToken(req);
  if (token !== ADMIN_SECRET && !getSessionByToken(token)) {
    return res.status(401).json({ success: false, error: 'غير مصرح' });
  }
  const messages = getSessionChatMessages(req.query.sessionId || MASTER_SESSION_ID);
  return res.json({ success: true, messages });
});

// Clear Master Orchestrator Chat History
app.delete('/api/orchestrator/master/history', (req, res) => {
  const token = getAuthToken(req);
  if (token !== ADMIN_SECRET && !getSessionByToken(token)) {
    return res.status(401).json({ success: false, error: 'غير مصرح' });
  }
  saveSessionChatMessages(req.query.sessionId || MASTER_SESSION_ID, []);
  return res.json({ success: true, message: 'تم مسح سجل الوكيل العام' });
});

// Serve VibzCode Agent Skill File ($BASE_URL/vibzcode.skill.md)
app.get('/vibzcode.skill.md', (req, res) => {
  const skillFile = path.join(__dirname, 'public', 'vibzcode.skill.md');
  if (fs.existsSync(skillFile)) {
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    return res.sendFile(skillFile);
  }
  return res.status(404).type('text/plain').send('Skill file not found');
});

// Serve Static Assets
app.use(express.static(path.join(__dirname, 'public')));
app.use('/docs', express.static(path.join(__dirname, 'docs')));

// Create HTTP and WebSocket Server
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

// Handle WebSocket Upgrade
server.on('upgrade', (request, socket, head) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    const token = url.searchParams.get('token');

    let targetDir = '/root/workspaces';
    let sessionName = 'admin';
    let engine = 'agy';

    if (token === ADMIN_SECRET) {
      targetDir = url.searchParams.get('dir') || '/root/workspaces';
      sessionName = 'admin_' + crypto.randomBytes(4).toString('hex');
      engine = url.searchParams.get('engine') || 'agy';
    } else {
      const sess = getSessionByToken(token);
      if (!sess || sess.status === 'paused' || sess.allowedModes === 'chat') {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      targetDir = sess.targetDir;
      sessionName = sess.id;
      engine = sess.engine || 'agy';
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      ws.targetDir = targetDir;
      ws.sessionName = sessionName;
      ws.engine = engine;
      wss.emit('connection', ws, request);
    });
  } catch (err) {
    socket.destroy();
  }
});

wss.on('connection', (ws) => {
  const targetDir = ws.targetDir || '/root/workspaces';
  const sessionName = ws.sessionName || 'agyz_term';
  const engine = ws.engine || 'agy';

  console.log(`[WS] Terminal connected for [${sessionName}] in [${targetDir}] using [${engine}]`);

  const shell = 'tmux';
  let execCmd = ['agy', '--sandbox', '--add-dir', targetDir];
  if (engine === 'codex') {
    execCmd = ['codex', '-C', targetDir];
  } else if (engine === 'claude') {
    execCmd = ['claude'];
  } else if (engine === 'vibe') {
    execCmd = ['vibe', '--workdir', targetDir];
  } else if (engine === 'opencode') {
    execCmd = ['opencode'];
  }
  const args = ['new-session', '-A', '-s', sessionName, '-c', targetDir, ...execCmd];

  const childEnv = { ...process.env };
  delete childEnv.ANTIGRAVITY_LS_ADDRESS;
  delete childEnv.ANTIGRAVITY_CSRF_TOKEN;
  delete childEnv.ANTIGRAVITY_CONVERSATION_ID;
  delete childEnv.ANTIGRAVITY_TRAJECTORY_ID;
  delete childEnv.ANTIGRAVITY_AGENT;
  delete childEnv.ANTIGRAVITY_SOURCE_METADATA;

  const ptyProcess = pty.spawn(shell, args, {
    name: 'xterm-256color',
    cols: 100,
    rows: 30,
    cwd: targetDir,
    env: {
      ...childEnv,
      TERM: 'xterm-256color',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8'
    }
  });

  ptyProcess.onData((data) => {
    try {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'output', data }));
      }
    } catch (e) {}
  });

  ptyProcess.onExit(({ exitCode, signal }) => {
    try {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'exit', exitCode, signal }));
        ws.close();
      }
    } catch (e) {}
  });

  ws.on('message', (message) => {
    try {
      const msg = JSON.parse(message.toString());
      if (msg.type === 'input' && typeof msg.data === 'string') {
        ptyProcess.write(msg.data);
      } else if (msg.type === 'resize' && msg.cols && msg.rows) {
        ptyProcess.resize(Math.max(10, msg.cols), Math.max(5, msg.rows));
      }
    } catch (e) {
      ptyProcess.write(message.toString());
    }
  });

  ws.on('close', () => {
    try {
      ptyProcess.kill();
    } catch (e) {}
  });
});

// Configure server socket and request timeouts to 0 (unlimited) so long running jobs are never dropped
server.timeout = 0;
server.requestTimeout = 0;
server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`=======================================================`);
  console.log(`🚀 VibzCode Sovereign Multi-Engine Platform & Orchestrator`);
  console.log(`📡 Port: ${PORT}`);
  console.log(`🔑 Admin URL: http://localhost:${PORT}/`);
  console.log(`🧠 Orchestrator MCP: http://localhost:${PORT}/mcp/orchestrator?token=<ADMIN_SECRET>`);
  console.log(`=======================================================`);

  // Initialize channels (Telegram bot & listeners)
  channelManager.init();
});
