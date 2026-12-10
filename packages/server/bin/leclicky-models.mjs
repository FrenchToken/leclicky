#!/usr/bin/env node
import { createLeClickyRuntime } from '../dist/index.js';

const runtime = createLeClickyRuntime();
const cmd = process.argv[2] ?? 'status';

function fmtBytes(bytes) {
  if (!bytes) return '';
  const gb = bytes / (1024 ** 3);
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(bytes / (1024 ** 2))} MB`;
}

if (cmd === 'status') {
  const s = await runtime.models.status();
  console.log('\nLeClicky Model Runtime Status');
  console.log('─'.repeat(52));
  console.log(`Default provider : ${s.defaultProvider} (resolved -> ${s.resolvedDefaultProvider ?? 'none'})`);
  console.log(
    `OpenAI           : ${s.openai.ready ? 'READY' : 'NOT READY'} (key: ${s.openai.keySource}, realtime: ${s.openai.realtimeModel}, vlm: ${s.openai.vlmModel}, tts: ${s.openai.ttsModel}, voice: ${s.openai.voice})`,
  );
  console.log(
    `Antigravity      : ${s.antigravity.ready ? 'READY' : 'NOT FOUND'} (${s.antigravity.binary ?? 'agy missing'} | fast: ${s.antigravity.models.fast}, balanced: ${s.antigravity.models.balanced}, deep: ${s.antigravity.models.deep})`,
  );
  console.log(
    `Local Ollama     : ${s.local.ollama.reachable ? 'REACHABLE' : 'OFFLINE'} (${s.local.ollama.baseUrl}) — ${s.local.ollama.models.length} loaded weight(s)`,
  );
  for (const m of s.local.ollama.models) {
    console.log(`                   • ${m.name}${m.sizeBytes ? ` (${fmtBytes(m.sizeBytes)})` : ''}`);
  }
  console.log(
    `Local vLLM/MLX   : ${s.local.vllm.reachable ? 'REACHABLE' : 'OFFLINE'} (${s.local.vllm.baseUrl}) — ${s.local.vllm.models.length} loaded weight(s)`,
  );
  for (const m of s.local.vllm.models) {
    console.log(`                   • ${m.name}`);
  }
  console.log(
    `Claude Code      : ${s.claudeCode.ready ? 'READY' : 'NOT FOUND'} (${s.claudeCode.binary ?? 'claude missing'})`,
  );
  console.log(
    `Codex            : ${s.codex.ready ? 'READY' : 'NOT FOUND'} (${s.codex.binary ?? 'codex missing'})`,
  );
  console.log('');
} else if (cmd === 'pull') {
  const model = process.argv[3] || runtime.config.local.defaultModel;
  console.log(`Ensuring local weights for "${model}"...`);
  let lastStatus = '';
  const res = await runtime.models.ensureLocalWeights(model, {
    pullIfMissing: true,
    onProgress(status, completed, total) {
      const pct = completed && total ? ` (${Math.round((completed / total) * 100)}%)` : '';
      const line = `${status}${pct}`;
      if (line !== lastStatus) {
        console.log(`  ${line}`);
        lastStatus = line;
      }
    },
  });
  console.log(res.message);
  process.exit(res.ready ? 0 : 1);
} else {
  console.error('Usage: leclicky-models.mjs [status | pull <model>]');
  process.exit(1);
}
