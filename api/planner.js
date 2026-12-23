import Anthropic from '@anthropic-ai/sdk';
import { neon } from '@neondatabase/serverless';
import { createPlanner } from './_lib/planner.js';

export const maxDuration = 120;

let sql;
function query(text, params = []) {
  sql ||= neon(process.env.DATABASE_URL);
  return sql.query(text, params);
}

// Drafts go through the Vercel AI Gateway, signed in as this deployment, so there is no key to store.
async function generate(prompt, request) {
  const client = new Anthropic({
    apiKey: null,
    authToken: request.headers.get('x-vercel-oidc-token') || process.env.VERCEL_OIDC_TOKEN,
    baseURL: 'https://ai-gateway.vercel.sh',
  });
  const message = await client.messages.stream({
    model: 'anthropic/claude-opus-5.6',
    max_tokens: 16000,
    output_config: { effort: 'medium' },
    messages: [{ role: 'user', content: prompt }],
  }).finalMessage();
  const text = message.stop_reason === 'refusal' ? '' :
    message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
  return { text, truncated: message.stop_reason === 'max_tokens' };
}

// The gateway needs a payment card on the Vercel account. Set PLANNER_AI=on once that is in place;
// until then the page leaves out its two AI buttons.
const handle = createPlanner({
  query,
  env: process.env,
  generate: process.env.PLANNER_AI === 'on' ? generate : undefined,
});
export const GET = handle;
export const POST = handle;
