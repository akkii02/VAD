require('dotenv').config();
const SemanticVadLlm = require('./src/semantic/SemanticVadLlm');

const endpoint = process.env.SEMANTIC_LLM_ENDPOINT || 'https://unbraided-facing-amendable.ngrok-free.dev/chat';
const timeoutMs = Number(process.env.SEMANTIC_LLM_TIMEOUT_MS || 30000);
const concurrency = Number(process.env.SEMANTIC_TEST_CONCURRENCY || 2);

const cases = [
  ['Hello', 'ready', 'short greeting'],
  ['ठीक है', 'ready', 'short acknowledgement'],
  ['LLM और', 'wait', 'trailing connector'],
  ['मुझे पूछना था कि', 'wait', 'intro trailing ki'],
  ['Can you tell me about', 'wait', 'English trailing about'],
  ['Can you tell me about AI?', 'ready', 'complete question'],
  ['LLM और Deep learning में क्या difference होता है?', 'ready', 'complete Hinglish question'],
  ['अरे मुझे जानना था कि वो', 'wait', 'trailing pronoun'],
  ['चलो जाने दो', 'ready', 'clear cancellation'],
  ['वो', 'wait', 'bare pronoun'],
  ['क्या आप', 'wait', 'incomplete question start'],
  ['क्या आप AI के बारे में जानते हो?', 'ready', 'complete Hindi question'],
  ['machine learning बोलते हैं', 'wait', 'fragment statement'],
  ['Fan off कर सकते हो क्या?', 'ready', 'clear command question'],
  ['Appointment मेरे लिए book कर सकते हो क्या?', 'ready', 'clear request'],
  ['अरे यार क्या', 'wait', 'incomplete phrase'],
  ['मुझे बिना बताए बाहर trip पर जाता है।', 'ready', 'complete statement'],
  ['I want to book flight ticket also', 'ready', 'clear intent'],
  ['Can you order food for that day?', 'ready', 'complete question'],
  ['चलो अरे', 'wait', 'discourse fragment']
];

async function runCase(llm, [text, expected, note], index) {
  const startedAt = Date.now();
  const result = await llm.decide({
    text,
    ruleResult: {
      type: 'semantic_wait',
      reason: expected === 'ready' ? 'max_pending_time' : 'incomplete_trailing_phrase',
      chunks: 1,
      text
    }
  });
  const latencyMs = Date.now() - startedAt;
  return {
    index: index + 1,
    text,
    note,
    expected,
    actual: result.decision,
    pass: result.status === 'ready' && result.decision === expected,
    status: result.status,
    reason: result.reason,
    confidence: result.confidence,
    latencyMs,
    modelLatencyMs: result.latencyMs
  };
}

async function worker(llm, queue, results) {
  while (queue.length) {
    const item = queue.shift();
    try {
      results[item.index] = await runCase(llm, item.case, item.index);
      console.log(formatResult(results[item.index]));
    } catch (error) {
      results[item.index] = {
        index: item.index + 1,
        text: item.case[0],
        expected: item.case[1],
        actual: '-',
        pass: false,
        status: 'error',
        reason: error.message,
        latencyMs: 0
      };
      console.log(formatResult(results[item.index]));
    }
  }
}

function formatResult(result) {
  return [
    `${String(result.index).padStart(2, '0')}.`,
    result.pass ? 'PASS' : 'FAIL',
    `expected=${result.expected}`,
    `actual=${result.actual}`,
    `status=${result.status}`,
    `latency=${result.latencyMs}ms`,
    `text=${JSON.stringify(result.text)}`,
    `reason=${JSON.stringify(result.reason)}`
  ].join(' ');
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

(async () => {
  const llm = new SemanticVadLlm({
    enabled: true,
    provider: 'custom',
    endpoint,
    timeoutMs
  });
  console.log(JSON.stringify({ endpoint, timeoutMs, concurrency, cases: cases.length }, null, 2));

  const queue = cases.map((testCase, index) => ({ case: testCase, index }));
  const results = [];
  await Promise.all(Array.from({ length: concurrency }, () => worker(llm, queue, results)));

  const completed = results.filter(Boolean);
  const latencies = completed.map((result) => result.latencyMs).filter(Number.isFinite);
  const passed = completed.filter((result) => result.pass).length;
  console.log('\nSummary');
  console.log(JSON.stringify({
    passed,
    failed: completed.length - passed,
    total: completed.length,
    avgLatencyMs: Math.round(latencies.reduce((sum, value) => sum + value, 0) / Math.max(1, latencies.length)),
    p50LatencyMs: percentile(latencies, 50),
    p90LatencyMs: percentile(latencies, 90),
    maxLatencyMs: Math.max(...latencies)
  }, null, 2));
})();
