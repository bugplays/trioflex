import readline from 'node:readline';
import { formatCalgaryTime, runShellOnMachine, shellQuote, spawnOnMachine } from './env.mjs';

/**
 * 清理 Gemini USER_INPUT 中的 <USER_REQUEST> 标签包裹
 */
export function extractGeminiUserText(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  return (m ? m[1] : s).trim();
}

/**
 * 解析 Gemini transcript.jsonl 文本为 Trio 消息数组
 */
export function parseGeminiTranscriptJsonl(jsonlText) {
  const messages = [];
  const lines = String(jsonlText || '').split(/\r?\n/);
  let pendingTools = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
      const text = extractGeminiUserText(obj.content);
      if (text) {
        pendingTools = [];
        messages.push({
          id: `hist_gem_u_${obj.step_index ?? messages.length}`,
          role: 'user',
          text,
          createdAt: obj.created_at || new Date().toISOString(),
        });
      }
      continue;
    }

    if (obj.type === 'PLANNER_RESPONSE') {
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          pendingTools.push({
            id: tc.id || `hist_tc_${pendingTools.length}`,
            name: tc.name || tc.function?.name || 'tool',
            status: 'done',
          });
        }
      }
      const content = typeof obj.content === 'string' ? obj.content.trim() : '';
      if (content) {
        messages.push({
          id: `hist_gem_a_${obj.step_index ?? messages.length}`,
          role: 'assistant',
          text: content,
          tools: pendingTools.length ? [...pendingTools] : [],
          status: 'completed',
          model: obj.model || null,
          createdAt: obj.created_at || new Date().toISOString(),
        });
        pendingTools = [];
      }
    }
  }
  return messages;
}

/**
 * 解析 Claude ~/.claude/projects/<dir>/<sessionId>.jsonl 文本为 Trio 消息数组
 */
export function parseClaudeTranscriptJsonl(jsonlText) {
  const messages = [];
  const lines = String(jsonlText || '').split(/\r?\n/);
  let pendingTools = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const msg = obj.message;
    if (!msg || typeof msg !== 'object') continue;

    if (obj.type === 'user' && msg.role === 'user') {
      let text = '';
      if (typeof msg.content === 'string') {
        text = msg.content.trim();
      } else if (Array.isArray(msg.content)) {
        // 跳过纯 tool_result 的内部回传消息，只取真实用户输入文本
        const textParts = msg.content
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text.trim())
          .filter(Boolean);
        text = textParts.join('\n');
      }
      if (text) {
        pendingTools = [];
        messages.push({
          id: obj.uuid || `hist_cla_u_${messages.length}`,
          role: 'user',
          text,
          createdAt: obj.timestamp || new Date().toISOString(),
        });
      }
      continue;
    }

    if (obj.type === 'assistant' && msg.role === 'assistant') {
      let text = '';
      if (typeof msg.content === 'string') {
        text = msg.content.trim();
      } else if (Array.isArray(msg.content)) {
        const textParts = [];
        for (const b of msg.content) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'tool_use') {
            pendingTools.push({
              id: b.id || `hist_cla_t_${pendingTools.length}`,
              name: b.name || 'tool',
              status: 'done',
              input: b.input || null,
            });
          } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            textParts.push(b.text.trim());
          }
        }
        text = textParts.join('\n');
      }
      if (text) {
        // 若上一条已经是同一轮的 assistant 文本，合并以防碎片化
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'assistant' && prev.id === (obj.uuid || '__none__')) {
          prev.text = `${prev.text}\n${text}`;
        } else {
          messages.push({
            id: obj.uuid || `hist_cla_a_${messages.length}`,
            role: 'assistant',
            text,
            tools: pendingTools.length ? [...pendingTools] : [],
            status: 'completed',
            model: msg.model || null,
            createdAt: obj.timestamp || new Date().toISOString(),
          });
          pendingTools = [];
        }
      }
    }
  }
  return messages;
}

/**
 * 解析 Codex `thread/read` 返回的 thread 对象为 Trio 消息数组
 */
export function parseCodexThreadTurns(thread) {
  const messages = [];
  if (!thread || !Array.isArray(thread.turns)) return messages;

  for (const turn of thread.turns) {
    const items = Array.isArray(turn.items) ? turn.items : [];
    const tools = [];
    const ts = turn.completedAt ? new Date(turn.completedAt * 1000).toISOString() : new Date().toISOString();

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'userMessage') {
        const text = (Array.isArray(item.content) ? item.content : [])
          .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
          .map((c) => c.text.trim())
          .filter(Boolean)
          .join('\n');
        if (text) {
          messages.push({
            id: item.id || `hist_cdx_u_${messages.length}`,
            role: 'user',
            text,
            createdAt: ts,
          });
        }
      } else if (item.type === 'commandExecution' || item.type === 'fileChange' || item.type === 'mcpToolCall') {
        tools.push({
          id: item.id || `hist_cdx_t_${tools.length}`,
          name:
            item.type === 'commandExecution'
              ? 'shell'
              : item.type === 'fileChange'
                ? 'edit_file'
                : item.tool || 'mcp_tool',
          status: item.status === 'failed' || item.exitCode > 0 ? 'error' : 'done',
          input: item.command || item.changes || item.arguments || null,
          output: (item.aggregatedOutput || '').slice(0, 600),
        });
      } else if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
        messages.push({
          id: item.id || `hist_cdx_a_${messages.length}`,
          role: 'assistant',
          text: item.text.trim(),
          tools: [...tools],
          status: turn.status === 'interrupted' ? 'interrupted' : 'completed',
          createdAt: ts,
        });
      }
    }
  }
  return messages;
}

/**
 * 调一次临时 codex app-server 执行单条 JSON-RPC 查询（list / read）
 */
function codexRpcOnce(machine, method, params, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const { child } = spawnOnMachine(machine, '/tmp', 'codex', ['app-server'], { stdinMode: 'pipe' });
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error(`Codex ${method} 超时`)), timeoutMs);
    const send = (obj) => {
      try {
        child.stdin.write(JSON.stringify(obj) + '\n');
      } catch {}
    };
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method, params });
      } else if (msg.id === 2) {
        clearTimeout(timer);
        if (msg.error) finish(new Error(msg.error.message || JSON.stringify(msg.error)));
        else finish(null, msg.result);
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      finish(err);
    });
    child.on('close', () => {
      clearTimeout(timer);
      finish(new Error('codex app-server 提前退出'));
    });
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'trio-history', title: 'Trio History', version: '3.0.0' } },
    });
  });
}

function encodeClaudeProjectDir(cwd) {
  return String(cwd || '').replace(/[^a-zA-Z0-9-]/g, '-');
}

/**
 * 列出指定机器、指定项目目录的最近已有历史会话（最多 20 条）
 */
export async function listRemoteSessions({ provider, machine, projectPath }) {
  if (provider === 'codex') {
    const res = await codexRpcOnce(machine, 'thread/list', {
      ...(projectPath ? { cwd: projectPath } : {}),
      limit: 20,
    });
    const list = Array.isArray(res?.data) ? res.data : [];
    return list.map((t) => ({
      id: t.id,
      preview: (t.name || t.preview || `会话 ${t.id.slice(0, 8)}`).replace(/\s+/g, ' ').slice(0, 60),
      updatedAt: formatCalgaryTime(t.updatedAt || t.createdAt),
    }));
  }

  if (provider === 'claude') {
    const py = `
import glob, json, os, re, sys
base = os.path.expanduser("~/.claude/projects")
cwd = sys.argv[1]
candidates = []
for p in [cwd, os.path.realpath(cwd) if cwd else ""]:
    if p:
        enc = re.sub(r"[^a-zA-Z0-9-]", "-", p)
        if enc not in candidates:
            candidates.append(enc)
files = []
for enc in candidates:
    target_dir = os.path.join(base, enc)
    if os.path.isdir(target_dir):
        files.extend(glob.glob(os.path.join(target_dir, "*.jsonl")))
files = list(set(files))
files.sort(key=os.path.getmtime, reverse=True)
out = []
for fp in files[:20]:
    sid = os.path.splitext(os.path.basename(fp))[0]
    preview = ""
    try:
        with open(fp, encoding="utf-8", errors="ignore") as f:
            for line in f:
                try: d = json.loads(line)
                except: continue
                if d.get("type") == "user":
                    m = d.get("message") or {}
                    c = m.get("content")
                    if isinstance(c, str) and c.strip():
                        preview = c.strip()
                        break
                    if isinstance(c, list):
                        for b in c:
                            if isinstance(b, dict) and b.get("type") == "text" and b.get("text", "").strip():
                                preview = b["text"].strip()
                                break
                        if preview: break
    except: pass
    out.append({"id": sid, "preview": " ".join(preview.split())[:60] or sid[:8], "mtime": int(os.path.getmtime(fp))})
print(json.dumps(out, ensure_ascii=False))
`;
    const res = await runShellOnMachine(machine, `python3 -c ${shellQuote(py)} ${shellQuote(projectPath || '')}`, {
      timeoutMs: 12_000,
    });
    if (res.code !== 0 || !res.stdout) return [];
    const arr = JSON.parse(res.stdout);
    return arr.map((x) => ({
      id: x.id,
      preview: x.preview,
      updatedAt: formatCalgaryTime(x.mtime),
    }));
  }

  if (provider === 'gemini') {
    const py = `
import glob, json, os, re
files = glob.glob(os.path.expanduser("~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl"))
files.sort(key=os.path.getmtime, reverse=True)
out = []
for fp in files[:20]:
    cid = os.path.basename(os.path.dirname(os.path.dirname(os.path.dirname(fp))))
    preview = ""
    try:
        with open(fp, encoding="utf-8", errors="ignore") as f:
            for line in f:
                try: d = json.loads(line)
                except: continue
                if d.get("type") == "USER_INPUT" and d.get("source") == "USER_EXPLICIT":
                    c = str(d.get("content") or "")
                    m = re.search(r"<USER_REQUEST>\\s*([\\s\\S]*?)\\s*</USER_REQUEST>", c, re.I)
                    preview = (m.group(1) if m else c).strip()
                    if preview: break
    except: pass
    out.append({"id": cid, "preview": " ".join(preview.split())[:60] or cid[:8], "mtime": int(os.path.getmtime(fp))})
print(json.dumps(out, ensure_ascii=False))
`;
    const res = await runShellOnMachine(machine, `python3 -c ${shellQuote(py)}`, { timeoutMs: 12_000 });
    if (res.code !== 0 || !res.stdout) return [];
    const arr = JSON.parse(res.stdout);
    return arr.map((x) => ({
      id: x.id,
      preview: x.preview,
      updatedAt: formatCalgaryTime(x.mtime),
    }));
  }

  return [];
}

/**
 * 读取指定会话 ID 的完整历史对话记录
 */
export async function loadSessionHistory({ provider, machine, projectPath, sessionId }) {
  const safeId = String(sessionId || '').trim();
  if (!safeId || !/^[a-zA-Z0-9_-]+$/.test(safeId)) {
    throw new Error('无效的会话 ID');
  }

  if (provider === 'codex') {
    const res = await codexRpcOnce(machine, 'thread/read', { threadId: safeId, includeTurns: true }, 20_000);
    return parseCodexThreadTurns(res?.thread);
  }

  if (provider === 'gemini') {
    const script = `
      f="$HOME/.gemini/antigravity-cli/brain/${safeId}/.system_generated/logs/transcript.jsonl"
      [ -f "$f" ] && cat "$f"
    `;
    const res = await runShellOnMachine(machine, script, { timeoutMs: 15_000 });
    if (res.code !== 0 || !res.stdout) return [];
    return parseGeminiTranscriptJsonl(res.stdout);
  }

  if (provider === 'claude') {
    const encoded = encodeClaudeProjectDir(projectPath);
    const script = `
      f="$HOME/.claude/projects/${encoded}/${safeId}.jsonl"
      if [ ! -f "$f" ]; then
        f="$(find "$HOME/.claude/projects" -maxdepth 2 -name "${safeId}.jsonl" 2>/dev/null | head -n 1)"
      fi
      [ -n "$f" ] && [ -f "$f" ] && cat "$f"
    `;
    const res = await runShellOnMachine(machine, script, { timeoutMs: 15_000 });
    if (res.code !== 0 || !res.stdout) return [];
    return parseClaudeTranscriptJsonl(res.stdout);
  }

  return [];
}
