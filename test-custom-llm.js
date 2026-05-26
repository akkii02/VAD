const BASE_URL = process.env.CUSTOM_LLM_BASE_URL || 'https://unbraided-facing-amendable.ngrok-free.dev';

async function generate(prompt) {
  const res = await fetch(`${BASE_URL}/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt })
  });
  return readResponse(res);
}

async function chat(messages) {
  const res = await fetch(`${BASE_URL}/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages })
  });
  return readResponse(res);
}

async function readResponse(res) {
  const text = await res.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch (_) {
    // Keep raw text for HTML/proxy errors.
  }

  if (!res.ok) {
    const error = new Error(`${res.status} ${res.statusText}`);
    error.body = body;
    throw error;
  }

  return typeof body === 'object' && body !== null && 'response' in body ? body.response : body;
}

(async () => {
  const ans1 = await generate('Explain black holes in 2 sentences.');
  console.log('generate ->', ans1);

  const ans2 = await chat([
    { role: 'system', content: 'You are a helpful assistant.' },
    { role: 'user', content: 'What is Node.js?' }
  ]);
  console.log('chat ->', ans2);

  const ans3 = await chat([
    { role: 'user', content: 'My name is Raj.' },
    { role: 'assistant', content: 'Hello Raj! How can I help?' },
    { role: 'user', content: 'What is my name?' }
  ]);
  console.log('multi-turn ->', ans3);
})().catch((error) => {
  console.error(error.message);
  if (error.body) console.error(JSON.stringify(error.body, null, 2));
  process.exitCode = 1;
});
