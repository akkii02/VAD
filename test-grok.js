require('dotenv').config();

async function main() {
  const apiKey = process.env.XAI_API_KEY || process.env.GROK_API_KEY;
  const model = process.env.GROK_TEST_MODEL || process.env.SEMANTIC_LLM_MODEL || 'grok-4.3';

  if (!apiKey) {
    console.error('Missing XAI_API_KEY or GROK_API_KEY in environment/.env');
    process.exitCode = 1;
    return;
  }

  const response = await fetch('https://api.x.ai/v1/responses', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      model,
      input: [
        { role: 'system', content: 'Return only valid JSON.' },
        { role: 'user', content: 'Return {"ok":true,"provider":"grok"} and nothing else.' }
      ],
      temperature: 0,
      max_output_tokens: 80
    })
  });

  const bodyText = await response.text();
  console.log(JSON.stringify({
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    model,
    body: parseBody(bodyText)
  }, null, 2));

  if (!response.ok) process.exitCode = 1;
}

function parseBody(text) {
  if (!text) return '';
  try {
    return JSON.parse(text);
  } catch (_) {
    return text;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
