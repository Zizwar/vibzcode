const { spawn } = require('child_process');
const modelsRegistry = require('./modelsRegistry');

const SUPPORTED_ENGINES = ['master', 'agy', 'claude', 'codex', 'vibe', 'opencode', 'dsh'];

/**
 * Builds CLI command and arguments for the chosen AI engine.
 */
function buildEngineCommand(session, prompt, options = {}) {
  const engine = (session.engine || 'dsh').toLowerCase();
  const targetDir = session.targetDir || process.cwd();
  const conversationId = options.conversationId || null;
  const continueSession = options.continueSession !== false && session.continueSession !== false;
  const systemPrompt = options.systemPrompt || session.systemPrompt || '';

  const trimmedPrompt = prompt.trim();
  const workflowDirective = `[Orchestrator Workflow & Progress Directive]:
إذا كانت المهمة تتطلب تشغيل أدوات أو أوامر في الخلفية (كالتثبيت أو الفحص أو البناء أو العمليات المطولة):
1. أرسل أولاً رداً موجزاً ومطمئناً باللغة العربية يوضح ما ستبدأ بفعله في الخلفية وسير العمل (مثال: "سأبدأ الآن بتنصيب الحزم المطلوبة وسأعلمك بالنتيجة فور انتهائها").
2. نفّذ الأداة/الأمر مباشرة.
3. بعد اكتمال التنفيذ، اكتب التقرير الشامل بالنتيجة النهائية.`;

  let finalPrompt = '';
  if (trimmedPrompt.startsWith('/')) {
    // Keep slash commands (e.g. /browser, /plan, /goal) at the very start so the agy parser detects and expands them
    const firstSpace = trimmedPrompt.indexOf(' ');
    const slashCmd = firstSpace > -1 ? trimmedPrompt.slice(0, firstSpace) : trimmedPrompt;
    const restOfPrompt = firstSpace > -1 ? trimmedPrompt.slice(firstSpace + 1) : '';
    const directiveBlock = (systemPrompt && systemPrompt.trim())
      ? `\n\n[System Instructions]:\n${systemPrompt.trim()}\n\n${workflowDirective}`
      : `\n\n${workflowDirective}`;
    finalPrompt = `${slashCmd} ${restOfPrompt}${directiveBlock}`;
  } else if (systemPrompt && systemPrompt.trim()) {
    finalPrompt = `[System Instructions / Role Directive]:\n${systemPrompt.trim()}\n\n${workflowDirective}\n\n[User Task]:\n${trimmedPrompt}`;
  } else {
    finalPrompt = `${workflowDirective}\n\n[User Task]:\n${trimmedPrompt}`;
  }

  let binary = 'agy';
  const args = [];

  if (engine === 'codex') {
    binary = 'codex';
    if (conversationId) {
      args.push('exec', 'resume', conversationId, '--json');
    } else {
      args.push('exec', '--json');
    }
    if (session.autoApprove) {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else if (session.sandbox) {
      args.push('-s', 'workspace-write');
    }
    if (session.model) {
      args.push('-m', session.model);
    }
    args.push('--skip-git-repo-check', '-C', targetDir, finalPrompt);
  } else if (engine === 'claude') {
    binary = 'claude';
    args.push('-p', '--output-format', 'json');
    if (session.autoApprove) {
      args.push('--permission-mode', 'dontAsk');
    } else {
      args.push('--permission-mode', 'auto');
    }
    if (session.model) {
      args.push('--model', session.model);
    }
    if (conversationId) {
      args.push('--resume', conversationId);
    }
    args.push(finalPrompt);
  } else if (engine === 'vibe') {
    binary = 'vibe';
    args.push('-p', finalPrompt, '--output', 'json', '--trust', '--workdir', targetDir);
    if (session.autoApprove) {
      args.push('--auto-approve');
    }
    if (conversationId) {
      args.push('--resume', conversationId);
    }
  } else if (engine === 'opencode') {
    binary = 'opencode';
    args.push('run', '--format', 'json');
    if (session.autoApprove) {
      args.push('--auto');
    }
    if (session.model) {
      args.push('-m', session.model);
    }
    args.push('--dir', targetDir);
    if (conversationId) {
      args.push('-s', conversationId);
    }
    args.push(finalPrompt);
  } else if (engine === 'dsh') {
    // DeepSeek Harness (dsh), headless profile: one task per invocation, NDJSON run events.
    // The model is pinned by the dsh headless profile config (OpenRouter route,
    // deepseek/deepseek-v4.1-flash-1017); the profile resolves OPENROUTER_API_KEY
    // from the process environment, which the spawn inherits.
    binary = 'dsh';
    args.push('--profile', 'headless', '--json');
    const dshConvId = conversationId || (continueSession ? session.conversationId : null);
    if (dshConvId) {
      args.push('--session-id', dshConvId);
    }
    if (session.sandbox || session.autoApprove) {
      args.push('--permission-mode', 'workspace-write');
    }
    args.push('--approval-policy', 'never');
    // Task text goes over stdin ('-') to avoid Linux E2BIG on long prompts, same as agy.
    args.push('-');
    return { binary, args, cwd: targetDir, engine, promptPayload: finalPrompt, writeToStdin: true };
  } else {
    // Default: Antigravity (agy)
    binary = 'agy';
    if (session.sandbox) {
      args.push('--sandbox');
    }
    args.push('--add-dir', targetDir);
    if (session.autoApprove) {
      args.push('--dangerously-skip-permissions');
    }
    const TAINTED_ID = 'a04fae20-6df7-4954-aff2-a9d6147fdbcd';
    const validConvId = (conversationId && conversationId !== TAINTED_ID) ? conversationId : null;
    const validSessionConvId = (session.conversationId && session.conversationId !== TAINTED_ID) ? session.conversationId : null;

    if (validConvId) {
      args.push('--conversation', validConvId);
    } else if (continueSession && validSessionConvId) {
      args.push('--conversation', validSessionConvId);
    }

    const chosenModel = options.model || session.model || modelsRegistry.getDefaultModel('agy').id;
    if (chosenModel) {
      args.push('--model', chosenModel);
    }
    const chosenEffort = options.effort || session.effort;
    // Only pass --effort when the model supports an independent --effort flag
    // (excludes suffix-encoded models like *-medium and Claude models on agy CLI which reject --effort)
    if (chosenEffort && modelsRegistry.supportsEffortFlag(chosenModel)) {
      args.push('--effort', chosenEffort);
    }
    // Timeout for agy --print-timeout: '0' means wait indefinitely until the turn completes
    const configuredTimeout = options.timeout ?? session.timeoutMs ?? (session.timeout ? session.timeout * 60000 : null) ?? (process.env.SESSION_TIMEOUT_MS ? parseInt(process.env.SESSION_TIMEOUT_MS, 10) : 0);
    const agyTimeoutArg = (typeof configuredTimeout === 'number' && configuredTimeout > 0)
      ? `${Math.max(1, Math.round(configuredTimeout / 60000))}m`
      : '0';
    args.push('--output-format', 'stream-json', '--print-timeout', agyTimeoutArg);
    return { binary, args, cwd: targetDir, engine, promptPayload: finalPrompt, writeToStdin: true };
  }

  return { binary, args, cwd: targetDir, engine, promptPayload: finalPrompt, writeToStdin: false };
}

/**
 * Parses raw stdout and stderr output according to engine formatting.
 */
function parseEngineOutput(engine, stdout, stderr, error, elapsedSeconds) {
  let responseText = '';
  let convId = null;
  let isErr = false;
  let parsed = null;
  let usage = null;

  if (engine === 'codex') {
    const textParts = [];
    let errorMsg = null;
    const lines = (stdout || '').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const evt = JSON.parse(line.trim());
        if (evt.type === 'thread.started' && evt.thread_id) {
          convId = evt.thread_id;
        }
        if (evt.type === 'item.completed' && evt.item?.type === 'agent_message' && evt.item?.text) {
          textParts.push(evt.item.text);
        }
        if (evt.type === 'turn.completed' && evt.usage) {
          usage = evt.usage;
        }
        if (evt.type === 'error' && evt.message) {
          errorMsg = evt.message;
        }
      } catch (e) {}
    }

    isErr = !!(error && textParts.length === 0);
    if (textParts.length > 0) {
      responseText = textParts.join('\n\n');
    } else if (errorMsg) {
      responseText = errorMsg;
    } else {
      responseText = stdout?.trim() || (isErr ? (error?.message || stderr || 'حدث خطأ أثناء تنفيذ الأمر عبر Codex') : 'تمت المعالجة.');
    }
  } else if (engine === 'claude') {
    let claudeJson = null;
    try {
      claudeJson = JSON.parse(stdout.trim());
    } catch (e) {}

    if (claudeJson) {
      if (claudeJson.session_id) convId = claudeJson.session_id;
      if (claudeJson.result) responseText = claudeJson.result;
      isErr = !!claudeJson.is_error;
      usage = claudeJson.usage || null;
      parsed = {
        usage: claudeJson.usage,
        duration_seconds: claudeJson.duration_ms ? (claudeJson.duration_ms / 1000) : null
      };
    }

    if (!responseText) {
      isErr = !!(error && !stdout);
      responseText = stdout?.trim() || (isErr ? (error?.message || stderr || 'حدث خطأ أثناء تنفيذ الأمر عبر Claude Code') : 'تمت المعالجة.');
    }
  } else if (engine === 'vibe') {
    let vibeJson = null;
    try {
      vibeJson = JSON.parse(stdout.trim());
    } catch (e) {}

    if (Array.isArray(vibeJson)) {
      const assistantMessages = vibeJson.filter(m => m.role === 'assistant');
      const textParts = [];
      for (const msg of assistantMessages) {
        if (msg.sessionId) convId = msg.sessionId;
        if (Array.isArray(msg.content)) {
          for (const c of msg.content) {
            if (c.type === 'text' && c.text) textParts.push(c.text);
          }
        }
      }
      if (textParts.length > 0) {
        responseText = textParts.join('\n\n');
      }
    }

    isErr = !!(error && !responseText);
    if (!responseText) {
      responseText = stdout?.trim() || (isErr ? (error?.message || stderr || 'حدث خطأ أثناء تنفيذ الأمر عبر Vibe') : 'تمت المعالجة.');
    }
  } else if (engine === 'opencode') {
    const textParts = [];
    let errorMsg = null;
    const lines = (stdout || '').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const evt = JSON.parse(line.trim());
        if (evt.sessionID) convId = evt.sessionID;
        if (evt.type === 'text' && evt.part?.text) {
          textParts.push(evt.part.text);
        }
        if (evt.type === 'error') {
          errorMsg = evt.error?.data?.message || evt.error?.name || 'خطأ في تنفيذ الأمر عبر OpenCode';
        }
      } catch (e) {}
    }

    isErr = !!(error && textParts.length === 0);
    if (textParts.length > 0) {
      responseText = textParts.join('\n\n');
    } else if (errorMsg) {
      responseText = errorMsg;
    } else {
      responseText = stdout?.trim() || (isErr ? (error?.message || stderr || 'حدث خطأ أثناء تنفيذ الأمر عبر OpenCode') : 'تمت المعالجة.');
    }
  } else if (engine === 'dsh') {
    // dsh headless --json: NDJSON events.
    // session {sessionId} | text {text} | status step_end {usage} |
    // status turn_end {reason} | final {sessionId, reason, text}
    const textParts = [];
    let finalText = '';
    let errorMsg = null;
    const lines = (stdout || '').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const evt = JSON.parse(line.trim());
        if (evt.type === 'session' && evt.sessionId) {
          convId = evt.sessionId;
        }
        if (evt.type === 'text' && evt.text) {
          textParts.push(evt.text);
        }
        if (evt.type === 'status' && evt.phase === 'step_end' && evt.usage) {
          usage = evt.usage;
        }
        if ((evt.type === 'final' || (evt.type === 'status' && evt.phase === 'turn_end')) && evt.reason?.kind === 'error') {
          errorMsg = evt.reason.error?.message || 'خطأ في تنفيذ الأمر عبر DeepSeek Harness';
        }
        if (evt.type === 'final') {
          if (evt.sessionId) convId = evt.sessionId;
          if (typeof evt.text === 'string' && evt.text) finalText = evt.text;
        }
      } catch (e) {}
    }

    responseText = finalText || textParts.join('');
    isErr = !!(errorMsg && !responseText);
    if (!responseText) {
      responseText = errorMsg || stdout?.trim() || (isErr || error ? (error?.message || stderr || 'حدث خطأ أثناء تنفيذ الأمر عبر DeepSeek Harness') : 'تمت المعالجة.');
    }
  } else {
    // agy
    try {
      if (stdout && stdout.trim()) {
        const trimmed = stdout.trim();
        if (trimmed.includes('"event"')) {
          const lines = trimmed.split('\n');
          for (let i = lines.length - 1; i >= 0; i--) {
            const l = lines[i].trim();
            if (!l) continue;
            try {
              const evt = JSON.parse(l);
              if (evt.event === 'result' && evt.result) {
                parsed = evt.result;
                break;
              }
            } catch (e) {}
          }
        }
        if (!parsed) {
          parsed = JSON.parse(trimmed);
        }
      }
    } catch (e) {}

    isErr = !!(error && !stdout);
    responseText = parsed?.response || stdout || (isErr ? (error?.message || stderr || 'حدث خطأ أثناء تنفيذ الأمر') : 'تمت المعالجة.');
    convId = parsed?.conversation_id || null;
    if (parsed?.usage) usage = parsed.usage;
  }

  const durationVal = parsed?.duration_seconds || parseFloat(elapsedSeconds) || 0;

  return {
    responseText,
    conversationId: convId,
    duration: durationVal,
    isError: isErr,
    usage,
    rawStdout: stdout,
    rawStderr: stderr
  };
}

/**
 * Executes an engine task asynchronously with live streaming, tool tracking, and intermediate feedback.
 */
function executeEngineTask(session, prompt, options = {}) {
  if ((session?.engine || "").toLowerCase() === "master") {
    const { defaultMasterAgent } = require("./masterAgent");
    return defaultMasterAgent.executeAsEngine(session, prompt, options);
  }
  return new Promise((resolve, reject) => {
    const { binary, args, cwd, engine, promptPayload, writeToStdin } = buildEngineCommand(session, prompt, options);
    const startTime = Date.now();
    // Timeout in milliseconds: 0, null, or undefined means unlimited execution (no timeout abort)
    const timeout = (typeof options.timeout === 'number' && options.timeout > 0)
      ? options.timeout
      : (typeof session.timeoutMs === 'number' && session.timeoutMs > 0)
        ? session.timeoutMs
        : (typeof session.timeout === 'number' && session.timeout > 0)
          ? session.timeout * 60000
          : (process.env.SESSION_TIMEOUT_MS ? parseInt(process.env.SESSION_TIMEOUT_MS, 10) : 0);

    const childEnv = { ...process.env };
    delete childEnv.ANTIGRAVITY_LS_ADDRESS;
    delete childEnv.ANTIGRAVITY_CSRF_TOKEN;
    delete childEnv.ANTIGRAVITY_CONVERSATION_ID;
    delete childEnv.ANTIGRAVITY_TRAJECTORY_ID;
    delete childEnv.ANTIGRAVITY_AGENT;
    delete childEnv.ANTIGRAVITY_SOURCE_METADATA;

    let timedOut = false;
    const child = spawn(binary, args, { cwd, env: childEnv });

    // Safely pipe prompt via stdin for engines supporting it (e.g. agy) to prevent Linux E2BIG
    if (writeToStdin && promptPayload) {
      child.stdin.on('error', () => {});
      child.stdin.write(promptPayload);
      child.stdin.end();
    }

    let timer = null;
    if (timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGTERM'); } catch (e) {}
      }, timeout);
    }

    let stdoutBuffer = '';
    let rawStdout = '';
    let rawStderr = '';
    let currentStepText = '';
    let allAccumulatedText = '';
    const intermediateMessages = [];
    const stepsList = [];
    let convId = options.conversationId || null;
    let finalResult = null;
    let finalResponseText = '';
    let finalDuration = null;
    let finalUsage = null;
    let isErr = false;
    let actualError = null;

    if (options.onSpawn && typeof options.onSpawn === 'function') {
      try { options.onSpawn(child); } catch (e) {}
    }

    child.stdout.on('data', (chunk) => {
      const str = chunk.toString();
      rawStdout += str;
      stdoutBuffer += str;

      const lines = stdoutBuffer.split('\n');
      stdoutBuffer = lines.pop(); // Keep partial line in buffer

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        if (engine === 'agy') {
          try {
            const evt = JSON.parse(trimmed);
            if (evt.event === 'init') {
              convId = evt.conversation_id || evt.init?.conversation_id || convId;
              if (convId && convId !== 'a04fae20-6df7-4954-aff2-a9d6147fdbcd' && session) {
                session.conversationId = convId;
              }
            } else if (evt.event === 'step_update' && evt.step_update) {
              const su = evt.step_update;
              if (su.conversation_id) convId = su.conversation_id;

              if (su.step_type === 'agent_response') {
                if (su.text_delta) {
                  currentStepText += su.text_delta;
                  allAccumulatedText += su.text_delta;
                  if (typeof options.onUpdate === 'function') {
                    options.onUpdate({
                      type: 'text_delta',
                      delta: su.text_delta,
                      text: allAccumulatedText,
                      stepIndex: su.step_index
                    });
                  }
                }
                if (su.state === 'DONE') {
                  const seg = currentStepText.trim();
                  if (seg) {
                    const intMsg = {
                      id: Date.now() + Math.floor(Math.random() * 1000),
                      role: 'assistant',
                      content: seg,
                      stepIndex: su.step_index
                    };
                    intermediateMessages.push(intMsg);
                    if (typeof options.onUpdate === 'function') {
                      options.onUpdate({
                        type: 'intermediate_message',
                        intermediateMessage: intMsg,
                        text: seg,
                        stepIndex: su.step_index
                      });
                    }
                    currentStepText = '';
                  }
                }
              } else if (su.step_type === 'tool') {
                const toolInfo = su.tool_info || {};
                const toolName = su.tool_name || toolInfo.name || 'tool';
                if (su.state === 'ACTIVE') {
                  const cmd = toolInfo.parameters?.CommandLine || toolInfo.parameters?.command || toolInfo.parameters?.TargetFile || '';
                  const stepObj = {
                    name: toolName,
                    detail: cmd,
                    startTime: Date.now(),
                    status: 'running'
                  };
                  if (typeof options.onUpdate === 'function') {
                    options.onUpdate({
                      type: 'tool_start',
                      toolName,
                      toolInfo,
                      step: stepObj,
                      currentStep: stepObj,
                      stepIndex: su.step_index
                    });
                  }
                } else if (su.state === 'DONE') {
                  const cmd = toolInfo.parameters?.CommandLine || toolInfo.parameters?.command || toolInfo.parameters?.TargetFile || '';
                  const stepObj = {
                    name: toolName,
                    detail: cmd,
                    duration: su.duration_seconds,
                    output: toolInfo.output ? String(toolInfo.output).slice(0, 500) : '',
                    status: 'done'
                  };
                  stepsList.push(stepObj);
                  if (typeof options.onUpdate === 'function') {
                    options.onUpdate({
                      type: 'tool_end',
                      toolName,
                      toolInfo,
                      step: stepObj,
                      duration: su.duration_seconds,
                      stepIndex: su.step_index
                    });
                  }
                }
              } else if (su.step_type === 'subagent') {
                const subInfo = su.subagent_info || {};
                const subagents = subInfo.subagents || [];
                const subDesc = subagents.map(s => `${s.role || s.type_name || 'Subagent'}${s.initial_prompt ? `: ${s.initial_prompt}` : ''}`).join(' | ') || 'Executing subagent';
                const stepObj = {
                  name: 'subagent',
                  detail: subDesc,
                  duration: su.duration_seconds,
                  status: su.state === 'DONE' ? 'done' : 'running'
                };
                if (su.state === 'DONE') {
                  stepsList.push(stepObj);
                }
                if (typeof options.onUpdate === 'function') {
                  options.onUpdate({
                    type: su.state === 'DONE' ? 'tool_end' : 'tool_start',
                    toolName: 'subagent',
                    step: stepObj,
                    currentStep: su.state === 'DONE' ? null : stepObj,
                    duration: su.duration_seconds,
                    stepIndex: su.step_index
                  });
                }
              }
            } else if (evt.event === 'result' && evt.result) {
              finalResult = evt.result;
              if (evt.result.conversation_id) {
                convId = evt.result.conversation_id;
                if (convId && convId !== 'a04fae20-6df7-4954-aff2-a9d6147fdbcd' && session) {
                  session.conversationId = convId;
                }
              }
              if (evt.result.response) finalResponseText = evt.result.response;
              if (evt.result.duration_seconds) finalDuration = evt.result.duration_seconds;
              if (evt.result.usage) finalUsage = evt.result.usage;
              if (evt.result.error) actualError = evt.result.error;
              if (evt.result.status === 'ERROR') {
                // If the turn produced a substantive, successful agent response (e.g. completed task report),
                // but agy flagged status ERROR due to trajectory/transient API errors or cancelled background tasks,
                // do not mark the entire job as failed if responseText is valid and present.
                const turnHasSubstantialOutput = (evt.result.response && evt.result.response.trim().length > 50) ||
                                                 (allAccumulatedText && allAccumulatedText.trim().length > 50);
                if (!turnHasSubstantialOutput) {
                  isErr = true;
                }
              }
            }
          } catch (e) {
            // Non-JSON line from agy
          }
        } else if (engine === 'codex') {
          try {
            const evt = JSON.parse(trimmed);
            if (evt.type === 'thread.started' && evt.thread_id) convId = evt.thread_id;
            if (evt.type === 'item.completed' && evt.item?.type === 'agent_message' && evt.item?.text) {
              allAccumulatedText += (allAccumulatedText ? '\n\n' : '') + evt.item.text;
              if (typeof options.onUpdate === 'function') {
                options.onUpdate({
                  type: 'intermediate_message',
                  intermediateMessage: { id: Date.now(), role: 'assistant', content: evt.item.text },
                  text: evt.item.text
                });
              }
            }
          } catch (e) {}
        } else if (engine === 'opencode') {
          try {
            const evt = JSON.parse(trimmed);
            if (evt.sessionID) convId = evt.sessionID;
            if (evt.type === 'text' && evt.part?.text) {
              allAccumulatedText += evt.part.text;
              if (typeof options.onUpdate === 'function') {
                options.onUpdate({ type: 'text_delta', delta: evt.part.text, text: allAccumulatedText });
              }
            }
          } catch (e) {}
        } else if (engine === 'dsh') {
          try {
            const evt = JSON.parse(trimmed);
            if (evt.type === 'session' && evt.sessionId) {
              convId = evt.sessionId;
              if (session) session.conversationId = convId;
            }
            if (evt.type === 'text' && evt.text) {
              allAccumulatedText += evt.text;
              if (typeof options.onUpdate === 'function') {
                options.onUpdate({ type: 'text_delta', delta: evt.text, text: allAccumulatedText });
              }
            }
            if (evt.type === 'status' && evt.phase === 'step_end' && evt.usage) {
              finalUsage = evt.usage;
            }
            if ((evt.type === 'final' || (evt.type === 'status' && evt.phase === 'turn_end')) && evt.reason?.kind === 'error') {
              actualError = evt.reason.error?.message || actualError;
              if (!allAccumulatedText.trim()) isErr = true;
            }
            if (evt.type === 'final') {
              if (evt.sessionId) {
                convId = evt.sessionId;
                if (session) session.conversationId = convId;
              }
              if (typeof evt.text === 'string' && evt.text) finalResponseText = evt.text;
            }
          } catch (e) {}
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      rawStderr += chunk.toString();
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      isErr = true;
      reject(err);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        isErr = true;
        finalResponseText = 'انتهت المهلة الزمنية المحددة للعملية.';
      }

      const elapsedSeconds = parseFloat(((Date.now() - startTime) / 1000).toFixed(2));
      let responseText = (finalResponseText || allAccumulatedText).trim();

      if (!responseText) {
        const parsed = parseEngineOutput(engine, rawStdout, rawStderr, null, elapsedSeconds);
        responseText = parsed.responseText;
        if (!convId) convId = parsed.conversationId;
        if (parsed.isError) isErr = true;
        if (parsed.usage) finalUsage = parsed.usage;
      }

      if (isErr && !responseText) {
        return reject(new Error(rawStderr || 'Engine execution failed'));
      }

      resolve({
        responseText: responseText || (isErr ? (rawStderr || actualError || 'حدث خطأ أثناء تنفيذ الأمر') : 'تمت المعالجة بنجاح.'),
        conversationId: convId,
        duration: elapsedSeconds,
        isError: isErr || (code !== 0 && !responseText),
        error: isErr ? (actualError || rawStderr || null) : null,
        usage: finalUsage,
        intermediateMessages,
        steps: stepsList,
        rawStdout,
        rawStderr,
        engine,
        model: options.model || session.model || null,
        effort: options.effort || session.effort || null,
        targetDir: cwd,
        startTime,
        endTime: Date.now()
      });
    });
  });
}

module.exports = {
  SUPPORTED_ENGINES,
  buildEngineCommand,
  parseEngineOutput,
  executeEngineTask
};
