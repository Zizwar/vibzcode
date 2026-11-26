const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const SCHEDULES_FILE = path.join(DATA_DIR, 'schedules.json');

/**
 * Parses a single cron field (e.g. "*", "step-5", "1-5", "1,3,5", "0-30/5")
 * into a Set of valid integers within [min, max], or null if invalid.
 */
function parseCronField(field, min, max) {
  const result = new Set();
  const parts = String(field || '').trim().split(',');

  for (const part of parts) {
    if (!part) return null;
    const [rangePart, stepStr] = part.split('/');
    const step = stepStr !== undefined ? parseInt(stepStr, 10) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;

    let start = min;
    let end = max;

    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [sStr, eStr] = rangePart.split('-');
        start = parseInt(sStr, 10);
        end = parseInt(eStr, 10);
      } else {
        start = parseInt(rangePart, 10);
        end = stepStr !== undefined ? max : start;
      }
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
        return null;
      }
    }

    for (let v = start; v <= end; v += step) {
      result.add(v);
    }
  }
  return result.size > 0 ? result : null;
}

/**
 * Validates and compiles a standard 5-field cron expression:
 * minute (0-59) hour (0-23) dayOfMonth (1-31) month (1-12) dayOfWeek (0-6, 0=Sun)
 */
function compileCron(expr) {
  const tokens = String(expr || '').trim().split(/\s+/);
  if (tokens.length !== 5) return null;
  const minute = parseCronField(tokens[0], 0, 59);
  const hour = parseCronField(tokens[1], 0, 23);
  const dom = parseCronField(tokens[2], 1, 31);
  const month = parseCronField(tokens[3], 1, 12);
  const dow = parseCronField(tokens[4].replace(/7/g, '0'), 0, 6);
  if (!minute || !hour || !dom || !month || !dow) return null;

  return {
    matches(date) {
      return (
        minute.has(date.getMinutes()) &&
        hour.has(date.getHours()) &&
        dom.has(date.getDate()) &&
        month.has(date.getMonth() + 1) &&
        dow.has(date.getDay())
      );
    }
  };
}

class SchedulerService {
  constructor() {
    this.schedules = [];
    this.timer = null;
    this.dispatchFn = null;
    this.isJobRunningFn = null;
    this.load();
  }

  ensureDataDir() {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  }

  load() {
    this.ensureDataDir();
    try {
      if (fs.existsSync(SCHEDULES_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(SCHEDULES_FILE, 'utf8'));
        if (Array.isArray(parsed)) {
          this.schedules = parsed;
        }
      }
    } catch (e) {
      console.warn('[Scheduler] Failed to load schedules.json:', e.message);
      this.schedules = [];
    }
  }

  save() {
    this.ensureDataDir();
    try {
      fs.writeFileSync(SCHEDULES_FILE, JSON.stringify(this.schedules, null, 2), 'utf8');
    } catch (e) {
      console.error('[Scheduler] Failed to save schedules.json:', e.message);
    }
  }

  start({ dispatchFn, isJobRunningFn }) {
    this.dispatchFn = dispatchFn;
    this.isJobRunningFn = isJobRunningFn;
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 1000);
    console.log(`[Scheduler] Started native orchestrator scheduler (${this.schedules.length} schedule(s) loaded).`);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  createSchedule({
    name,
    session_id,
    engine,
    model,
    effort,
    target_dir,
    prompt,
    every_seconds,
    cron,
    max_runs,
    expires_at,
    memory_refs = [],
    callbacks = [],
    system_prompt = '',
    skip_if_running = true,
    record_to_memoryz = false,
    sender = 'Scheduler'
  }) {
    if (!prompt || !String(prompt).trim()) {
      throw new Error('prompt is required');
    }
    if (!every_seconds && !cron) {
      throw new Error('Either every_seconds or cron expression must be provided');
    }
    if (every_seconds !== undefined && every_seconds !== null) {
      const sec = Number(every_seconds);
      if (!Number.isFinite(sec) || sec < 10) {
        throw new Error('every_seconds must be a number >= 10 seconds');
      }
    }
    if (cron && !compileCron(cron)) {
      throw new Error(`Invalid 5-field cron expression: "${cron}"`);
    }

    let expiresAtMs = null;
    if (expires_at) {
      const ts = typeof expires_at === 'number' ? expires_at : Date.parse(expires_at);
      if (!Number.isFinite(ts)) {
        throw new Error(`Invalid expires_at timestamp: "${expires_at}"`);
      }
      expiresAtMs = ts;
    }

    const now = Date.now();
    const id = `sched_${now.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const intervalSec = every_seconds ? Number(every_seconds) : null;

    const record = {
      id,
      name: (name || prompt.slice(0, 48)).trim(),
      enabled: true,
      session_id: session_id || null,
      engine: engine || null,
      model: model || null,
      effort: effort || null,
      target_dir: target_dir || null,
      prompt: String(prompt).trim(),
      every_seconds: intervalSec,
      cron: cron ? String(cron).trim() : null,
      max_runs: max_runs ? Number(max_runs) : null,
      expires_at: expiresAtMs ? new Date(expiresAtMs).toISOString() : null,
      memory_refs: Array.isArray(memory_refs) ? memory_refs : [],
      callbacks: Array.isArray(callbacks) ? callbacks : [],
      system_prompt: system_prompt || '',
      skip_if_running: skip_if_running !== false,
      record_to_memoryz: !!record_to_memoryz,
      sender,
      runCount: 0,
      lastRunAt: null,
      nextRunAt: intervalSec ? new Date(now + intervalSec * 1000).toISOString() : null,
      lastCronMinuteKey: null,
      lastJobId: null,
      lastError: null,
      createdAt: new Date(now).toISOString()
    };

    this.schedules.unshift(record);
    this.save();
    return record;
  }

  listSchedules() {
    return this.schedules;
  }

  deleteSchedule(id) {
    const idx = this.schedules.findIndex(s => s.id === id);
    if (idx === -1) {
      throw new Error(`Schedule '${id}' not found`);
    }
    const [removed] = this.schedules.splice(idx, 1);
    this.save();
    return removed;
  }

  toggleSchedule(id, enabled = null) {
    const s = this.schedules.find(x => x.id === id);
    if (!s) {
      throw new Error(`Schedule '${id}' not found`);
    }
    s.enabled = enabled !== null ? !!enabled : !s.enabled;
    if (s.enabled && s.every_seconds) {
      s.nextRunAt = new Date(Date.now() + s.every_seconds * 1000).toISOString();
    }
    this.save();
    return s;
  }

  async tick() {
    if (!this.dispatchFn || this.schedules.length === 0) return;

    const nowMs = Date.now();
    const nowDate = new Date(nowMs);
    const minuteKey = `${nowDate.getFullYear()}-${nowDate.getMonth() + 1}-${nowDate.getDate()} ${nowDate.getHours()}:${nowDate.getMinutes()}`;
    let dirty = false;

    for (const sched of this.schedules) {
      if (!sched.enabled) continue;

      // Check expiration
      if (sched.expires_at && nowMs >= Date.parse(sched.expires_at)) {
        sched.enabled = false;
        dirty = true;
        continue;
      }

      // Check max_runs
      if (sched.max_runs && sched.runCount >= sched.max_runs) {
        sched.enabled = false;
        dirty = true;
        continue;
      }

      let shouldFire = false;
      if (sched.every_seconds) {
        const nextMs = sched.nextRunAt ? Date.parse(sched.nextRunAt) : 0;
        if (nowMs >= nextMs) {
          shouldFire = true;
          sched.nextRunAt = new Date(nowMs + sched.every_seconds * 1000).toISOString();
          dirty = true;
        }
      } else if (sched.cron) {
        if (sched.lastCronMinuteKey !== minuteKey) {
          const compiled = compileCron(sched.cron);
          if (compiled && compiled.matches(nowDate)) {
            shouldFire = true;
            sched.lastCronMinuteKey = minuteKey;
            dirty = true;
          }
        }
      }

      if (!shouldFire) continue;

      // Skip if previous job is still running
      if (sched.skip_if_running && sched.lastJobId && this.isJobRunningFn && this.isJobRunningFn(sched.lastJobId)) {
        continue;
      }

      sched.runCount += 1;
      sched.lastRunAt = new Date(nowMs).toISOString();
      if (sched.max_runs && sched.runCount >= sched.max_runs) {
        sched.enabled = false;
      }
      dirty = true;

      try {
        const job = await this.dispatchFn(sched);
        if (job && job.jobId) {
          sched.lastJobId = job.jobId;
          sched.lastError = null;
        }
      } catch (err) {
        sched.lastError = err.message;
        console.error(`[Scheduler] Dispatch error for ${sched.id}:`, err.message);
      }
    }

    if (dirty) {
      this.save();
    }
  }
}

module.exports = new SchedulerService();
