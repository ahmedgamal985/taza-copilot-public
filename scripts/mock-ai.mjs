// A stand-in for the AI providers, used by scripts/test-super-admin.mjs (port 8798). Test keys only.
import { createServer } from 'node:http';
const GOOD = 'sk-ant-test-GOODKEY-1234567890abcd';
const NOCREDIT = 'sk-test-NOCREDIT-00000000000cred';
const seen = [];
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  if (req.url === '/_seen') return json(res, 200, seen);
  const key = req.headers['x-api-key'] || (req.headers.authorization || '').replace(/^Bearer /, '');
  const isAnthropic = Boolean(req.headers['anthropic-version']);
  let parsed = {}; try { parsed = JSON.parse(body || '{}'); } catch {}
  seen.push({ path: req.url, key: key.slice(-4), anthropic: isAnthropic, model: parsed.model || null, max_tokens: parsed.max_tokens || null });
  if (key !== GOOD && key !== NOCREDIT) {
    return isAnthropic ? json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })
      : json(res, 401, { error: { message: 'Incorrect API key provided', type: 'invalid_request_error' } });
  }
  if (req.url.startsWith('/v1/models')) {
    if (isAnthropic) return json(res, 200, { data: [{ id: 'claude-haiku-5-5', type: 'model' }, { id: 'claude-sonnet-5-5', type: 'model' }], has_more: false, first_id: 'claude-haiku-5-5', last_id: 'claude-sonnet-5-5' });
    return json(res, 200, { data: [{ id: 'test/model-a' }, { id: 'test/model-b' }] });
  }
  if (key === NOCREDIT) {
    return isAnthropic ? json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } })
      : json(res, 402, { error: { message: 'Insufficient credits' } });
  }
  if (isAnthropic) {
    if (!['claude-haiku-5-5', 'claude-sonnet-5-5'].includes(parsed.model)) return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: `model: ${parsed.model}` } });
    // The save-time test (tiny max_tokens) succeeds; real answers get "overloaded" so the test can tell them apart
    if ((parsed.max_tokens || 0) <= 16) return json(res, 200, { id: 'msg_test', type: 'message', role: 'assistant', model: parsed.model, content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } });
    return json(res, 529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
  }
  if (req.url.startsWith('/v1/chat/completions')) {
    if (!String(parsed.model || '').startsWith('test/')) return json(res, 404, { error: { message: 'model not found' } });
    return json(res, 200, { id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } });
  }
  json(res, 404, { error: 'unknown path' });
}).listen(8798, '127.0.0.1', () => console.log('mock on 8798'));
