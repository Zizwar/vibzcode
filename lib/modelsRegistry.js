const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const DATA_DIR = path.join(__dirname, '..', 'data');
const MODELS_FILE = path.join(DATA_DIR, 'models.json');

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

const DEFAULT_MODELS = [
  {
    id: 'deepseek/deepseek-v4.1-flash-1017',
    name: 'DeepSeek V4.1 Flash (OpenRouter)',
    engine: 'dsh',
    effort: 'low',
    isDefault: true,
    description: 'DeepSeek Harness default model: DeepSeek V4.1 Flash via OpenRouter, pinned in the dsh headless profile'
  },
  {
    id: 'gemini-4-hydrogen-low',
    name: 'Gemini 4 Hydrogen (Low)',
    engine: 'agy',
    effort: 'low',
    isDefault: true,
    description: 'Default fast & intelligent coding with low reasoning latency'
  },
  {
    id: 'gemini-4-hydrogen-medium',
    name: 'Gemini 4 Hydrogen (Medium)',
    engine: 'agy',
    effort: 'medium',
    isDefault: false,
    description: 'Balanced speed and deeper reasoning'
  },
  {
    id: 'gemini-4-hydrogen-high',
    name: 'Gemini 4 Hydrogen (High)',
    engine: 'agy',
    effort: 'high',
    isDefault: false,
    description: 'Deep reasoning for complex refactoring & architecture'
  },
  {
    id: 'gemini-4-hydrogen-xhigh',
    name: 'Gemini 4 Hydrogen (XHigh)',
    engine: 'agy',
    effort: 'xhigh',
    isDefault: false,
    description: 'Extra-high reasoning effort for hardest tasks'
  },
  {
    id: 'gemini-3.8-flash-low',
    name: 'Gemini 3.8 Flash (Low)',
    engine: 'agy',
    effort: 'low',
    isDefault: false,
    description: 'Legacy fast lightweight model'
  },
  {
    id: 'gemini-3.8-flash-medium',
    name: 'Gemini 3.8 Flash (Medium)',
    engine: 'agy',
    effort: 'medium',
    isDefault: false,
    description: 'Legacy balanced model'
  },
  {
    id: 'gemini-3.8-flash-high',
    name: 'Gemini 3.8 Flash (High)',
    engine: 'agy',
    effort: 'high',
    isDefault: false,
    description: 'Legacy deep thinking model'
  },
  {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6 (Thinking)',
    engine: 'agy',
    effort: 'high',
    isDefault: false,
    description: 'Claude Sonnet 4.6 with thinking'
  },
  {
    id: 'claude-opus-4-6-thinking',
    name: 'Claude Opus 4.6 (Thinking)',
    engine: 'agy',
    effort: 'high',
    isDefault: false,
    description: 'Claude Opus 4.6 maximum depth thinking'
  },
  {
    id: 'gpt-oss-120b-medium',
    name: 'GPT-OSS 120B (Medium)',
    engine: 'agy',
    effort: 'medium',
    isDefault: false,
    description: 'Open-weights 120B model'
  }
];

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function inferEffortFromId(modelId) {
  if (!modelId || typeof modelId !== 'string') return null;
  const m = modelId.trim().match(EFFORT_SUFFIX_RE);
  return m ? m[1].toLowerCase() : null;
}

function hasEncodedEffort(modelId) {
  return inferEffortFromId(modelId) !== null;
}

function isClaudeModel(modelId) {
  return typeof modelId === 'string' && /^claude-/i.test(modelId.trim());
}

/**
 * Returns true only if the agy CLI accepts an independent --effort flag for this model.
 * Suffix-encoded models (e.g. *-low, *-medium) and Claude models reject --effort on agy CLI.
 */
function supportsEffortFlag(modelId) {
  if (!modelId || typeof modelId !== 'string') return true;
  if (hasEncodedEffort(modelId)) return false;
  if (isClaudeModel(modelId)) return false;
  return true;
}

/**
 * Validates model + effort combinations for agy engine.
 * Returns { valid: true } or { valid: false, error: string }.
 */
function validateModelEffort(modelId, effort) {
  if (!modelId || !effort) return { valid: true };
  const inferred = inferEffortFromId(modelId);
  if (inferred && inferred !== String(effort).trim().toLowerCase()) {
    return {
      valid: false,
      error: `Model "${modelId}" already encodes effort "${inferred}" and conflicts with effort "${effort}". Omit effort or use "${inferred}".`
    };
  }
  return { valid: true };
}

function loadModels() {
  ensureDataDir();
  try {
    if (fs.existsSync(MODELS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8'));
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map(m => ({
          id: String(m.id || '').trim(),
          name: String(m.name || m.id || '').trim(),
          engine: String(m.engine || 'agy').trim(),
          effort: inferEffortFromId(m.id) || String(m.effort || 'low').trim(),
          effortEncodedInId: hasEncodedEffort(m.id),
          isDefault: !!m.isDefault,
          description: String(m.description || '').trim()
        })).filter(m => m.id);
      }
    }
  } catch (e) {
    console.warn('[ModelsRegistry] Failed to read models.json, using defaults:', e.message);
  }
  const seeded = DEFAULT_MODELS.map(m => ({
    ...m,
    effortEncodedInId: hasEncodedEffort(m.id)
  }));
  saveModels(seeded);
  return seeded;
}

function saveModels(models) {
  ensureDataDir();
  const normalized = models.map(m => ({
    id: String(m.id || '').trim(),
    name: String(m.name || m.id || '').trim(),
    engine: String(m.engine || 'agy').trim(),
    effort: inferEffortFromId(m.id) || String(m.effort || 'low').trim(),
    effortEncodedInId: hasEncodedEffort(m.id),
    isDefault: !!m.isDefault,
    description: String(m.description || '').trim()
  })).filter(m => m.id);

  // Ensure at least one default exists
  if (normalized.length > 0 && !normalized.some(m => m.isDefault)) {
    normalized[0].isDefault = true;
  }

  fs.writeFileSync(MODELS_FILE, JSON.stringify(normalized, null, 2), 'utf8');
  return normalized;
}

function getModels(engine = null) {
  const all = loadModels();
  if (!engine) return all;
  return all.filter(m => m.engine === engine);
}

function getDefaultModel(engine = 'dsh') {
  const list = getModels(engine);
  const found = list.find(m => m.isDefault) || list[0];
  if (found) return found;
  const all = loadModels();
  return all.find(m => m.isDefault) || all[0] || {
    id: 'gemini-4-hydrogen-low',
    name: 'Gemini 4 Hydrogen (Low)',
    engine: 'agy',
    effort: 'low',
    effortEncodedInId: true,
    isDefault: true
  };
}

function setDefaultModel(modelId) {
  const models = loadModels();
  const target = models.find(m => m.id === modelId);
  if (!target) {
    throw new Error(`Model '${modelId}' not found in registry`);
  }
  const updated = models.map(m => ({
    ...m,
    isDefault: m.id === modelId
  }));
  return saveModels(updated);
}

function addModel({ id, name, engine = 'agy', effort = 'low', description = '', isDefault = false }) {
  const cleanId = String(id || '').trim();
  if (!cleanId) {
    throw new Error('Model ID is required');
  }
  const models = loadModels();
  if (models.some(m => m.id === cleanId)) {
    throw new Error(`Model '${cleanId}' already exists`);
  }
  const inferred = inferEffortFromId(cleanId);
  const entry = {
    id: cleanId,
    name: String(name || cleanId).trim(),
    engine: String(engine || 'agy').trim(),
    effort: inferred || String(effort || 'low').trim(),
    effortEncodedInId: inferred !== null,
    isDefault: !!isDefault,
    description: String(description || '').trim()
  };

  let next = [...models, entry];
  if (entry.isDefault) {
    next = next.map(m => ({ ...m, isDefault: m.id === cleanId }));
  }
  return saveModels(next);
}

function removeModel(modelId) {
  const models = loadModels();
  const next = models.filter(m => m.id !== modelId);
  if (next.length === models.length) {
    throw new Error(`Model '${modelId}' not found`);
  }
  if (next.length === 0) {
    throw new Error('Cannot delete the last remaining model');
  }
  return saveModels(next);
}

/**
 * Queries `agy models` CLI and merges any newly discovered models into the registry.
 */
function syncFromAgyCli() {
  return new Promise((resolve, reject) => {
    execFile('agy', ['models'], { timeout: 25000 }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error(stderr || err.message || 'Failed to run agy models'));
      }
      // Strip ANSI spinner/escape sequences
      const clean = (stdout || '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\r/g, '\n');
      const lines = clean.split('\n').map(l => l.trim()).filter(Boolean);
      const parsed = [];
      for (const line of lines) {
        if (line.startsWith('Fetching available models')) continue;
        const match = line.match(/^([a-zA-Z0-9._:/-]+)\s{2,}(.+)$/);
        if (match) {
          parsed.push({ id: match[1].trim(), name: match[2].trim() });
        }
      }
      if (parsed.length === 0) {
        return reject(new Error('No models parsed from agy models output'));
      }

      const existing = loadModels();
      const byId = new Map(existing.map(m => [m.id, m]));
      let addedCount = 0;

      for (const item of parsed) {
        if (!byId.has(item.id)) {
          const inferred = inferEffortFromId(item.id);
          existing.push({
            id: item.id,
            name: item.name,
            engine: 'agy',
            effort: inferred || 'medium',
            effortEncodedInId: inferred !== null,
            isDefault: false,
            description: 'Synced from agy models CLI'
          });
          addedCount++;
        } else {
          // Keep existing default/description, refresh display name if empty
          const cur = byId.get(item.id);
          if (!cur.name) cur.name = item.name;
        }
      }

      const saved = saveModels(existing);
      resolve({ models: saved, addedCount, discoveredCount: parsed.length });
    });
  });
}

module.exports = {
  EFFORT_SUFFIX_RE,
  inferEffortFromId,
  hasEncodedEffort,
  isClaudeModel,
  supportsEffortFlag,
  validateModelEffort,
  getModels,
  getDefaultModel,
  setDefaultModel,
  addModel,
  removeModel,
  syncFromAgyCli,
  AVAILABLE_EFFORTS: ['low', 'medium', 'high', 'xhigh', 'max']
};
