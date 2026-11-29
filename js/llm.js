// Optional: richer explanations from a local LLM via Ollama (https://ollama.com), if the user happens to run it.
// Nothing here is required — the built-in coach works without it. No accounts, no keys, nothing leaves the machine.

const BASE = 'http://localhost:11434';

export async function detectOllama() {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 900);
    const r = await fetch(BASE + '/api/tags', { signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const j = await r.json();
    return (j.models || []).map((m) => m.name);
  } catch {
    return null;
  }
}

const SYSTEM = `You are a friendly, concise chess coach. You are given engine-verified facts about one move.
Explain in 2-4 short sentences why the move is good or bad and what the key idea is.
Rules: only mention moves and lines that appear in the facts; never invent variations or piece locations;
use the evaluation only to support the explanation; no headings or lists.`;

export async function explainWithLLM(model, facts, onText) {
  const r = await fetch(BASE + '/api/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, system: SYSTEM, prompt: facts, stream: true, options: { temperature: 0.3 } }),
  });
  if (!r.ok || !r.body) throw new Error('Ollama request failed (' + r.status + ')');
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let text = '', buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const l of lines) {
      if (!l.trim()) continue;
      try {
        const j = JSON.parse(l);
        if (j.response) { text += j.response; onText(text); }
      } catch { /* partial line */ }
    }
  }
  return text;
}
