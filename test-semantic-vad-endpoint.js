require('dotenv').config();

const endpoint = process.env.SEMANTIC_VAD_ENDPOINT || 'https://unbraided-facing-amendable.ngrok-free.dev/semantic-vad';
const timeoutMs = Number(process.env.SEMANTIC_VAD_TEST_TIMEOUT_MS || 10000);
const concurrency = Number(process.env.SEMANTIC_TEST_CONCURRENCY || 2);
const requestCount = Number(process.argv[2] || process.env.SEMANTIC_VAD_TEST_REQUESTS || process.env.SEMANTIC_TEST_REQUESTS || 40);

const cases = [
  ['Hello', 'ready'],
  ['ठीक है', 'ready'],
  ['LLM और', 'wait'],
  ['मुझे पूछना था कि', 'wait'],
  ['Can you tell me about', 'wait'],
  ['Can you tell me about AI?', 'ready'],
  ['LLM और Deep learning में क्या difference होता है?', 'ready'],
  ['अरे मुझे जानना था कि वो', 'wait'],
  ['चलो जाने दो', 'ready'],
  ['वो', 'wait'],
  ['क्या आप', 'wait'],
  ['क्या आप AI के बारे में जानते हो?', 'ready'],
  ['machine learning बोलते हैं', 'wait'],
  ['Fan off कर सकते हो क्या?', 'ready'],
  ['Appointment मेरे लिए book कर सकते हो क्या?', 'ready'],
  ['अरे यार क्या', 'wait'],
  ['मुझे बिना बताए बाहर trip पर जाता है।', 'ready'],
  ['I want to book flight ticket also', 'ready'],
  ['Can you order food for that day?', 'ready'],
  ['चलो अरे', 'wait']
];

async function postJson(url, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify(body)
    });
    const text = await response.text();
    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch (_) {
      // Keep raw text.
    }
    return { response, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}

function pickDecision(body) {
  const value = typeof body === 'string' ? body : body?.decision || body?.response || body?.label || '';
  const match = String(value).toLowerCase().match(/\b(ready|wait|ignore)\b/);
  return match ? match[1] : '-';
}

async function runCase(testCase, index) {
  const [text, expected] = testCase;
  const startedAt = performance.now();
  const sentAt = new Date();
  console.log(formatSend({ index: index + 1, text, sentAt }));
  try {
    const { response, body } = await postJson(endpoint, { text });
    const completedAt = new Date();
    const latencyMs = Math.round(performance.now() - startedAt);
    const actual = pickDecision(body);
    return {
      index: index + 1,
      text,
      expected,
      actual,
      pass: response.ok && actual === expected,
      status: response.status,
      latencyMs,
      sentAt: sentAt.toISOString(),
      completedAt: completedAt.toISOString(),
      body
    };
  } catch (error) {
    const completedAt = new Date();
    return {
      index: index + 1,
      text,
      expected,
      actual: '-',
      pass: false,
      status: 'error',
      latencyMs: Math.round(performance.now() - startedAt),
      sentAt: sentAt.toISOString(),
      completedAt: completedAt.toISOString(),
      body: error.message
    };
  }
}

async function worker(queue, results) {
  while (queue.length) {
    const item = queue.shift();
    try {
      results[item.index] = await runCase(item.case, item.index);
    } catch (error) {
      results[item.index] = {
        index: item.index + 1,
        text: item.case[0],
        expected: item.case[1],
        actual: '-',
        pass: false,
        status: 'error',
        latencyMs: 0,
        sentAt: null,
        completedAt: new Date().toISOString(),
        body: error.message
      };
    }
    console.log(formatResult(results[item.index]));
  }
}

function formatSend(result) {
  return [
    `${String(result.index).padStart(2, '0')}.`,
    'SEND',
    `sentAt=${result.sentAt.toISOString()}`,
    `text=${JSON.stringify(result.text)}`
  ].join(' ');
}

function formatResult(result) {
  return [
    `${String(result.index).padStart(2, '0')}.`,
    result.pass ? 'DONE PASS' : 'DONE FAIL',
    `expected=${result.expected}`,
    `actual=${result.actual}`,
    `status=${result.status}`,
    `sentAt=${result.sentAt || '-'}`,
    `completedAt=${result.completedAt || '-'}`,
    `latency=${result.latencyMs}ms`,
    `text=${JSON.stringify(result.text)}`,
    `body=${JSON.stringify(result.body)}`
  ].join(' ');
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

function buildQueue(count) {
  const total = Math.max(1, Number.isFinite(count) ? Math.floor(count) : cases.length);
  return Array.from({ length: total }, (_, index) => ({
    case: cases[index % cases.length],
    index
  }));
}

(async () => {
  console.log(JSON.stringify({ endpoint, timeoutMs, concurrency, requestCount, uniqueCases: cases.length }, null, 2));
  const queue = buildQueue(requestCount);
  const results = [];
  await Promise.all(Array.from({ length: concurrency }, () => worker(queue, results)));

  const completed = results.filter(Boolean);
  const latencies = completed.map((result) => result.latencyMs).filter((value) => Number.isFinite(value) && value > 0);
  const passed = completed.filter((result) => result.pass).length;
  console.log('\nSummary');
  console.log(JSON.stringify({
    passed,
    failed: completed.length - passed,
    total: completed.length,
    avgLatencyMs: Math.round(latencies.reduce((sum, value) => sum + value, 0) / Math.max(1, latencies.length)),
    p50LatencyMs: percentile(latencies, 50),
    p90LatencyMs: percentile(latencies, 90),
    maxLatencyMs: latencies.length ? Math.max(...latencies) : null
  }, null, 2));
})();
