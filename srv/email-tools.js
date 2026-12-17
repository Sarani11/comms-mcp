require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { z } = require('zod');
const { google } = require('googleapis');

// ---------- helpers ----------
const FILE = path.join(__dirname, '..', 'data', 'drafts.json');
const load = () => (fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {});
const save = (d) => { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(d, null, 2)); };
const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = (code, message) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message }) }] });
const safe = (fn) => async (args) => { try { return await fn(args); } catch (e) { return fail('TOOL_FAILED', e.message); } };
const oneLine = z.string().regex(/^[^\r\n]*$/);
const allowed = (email) => (process.env.ALLOWED_EMAIL_DOMAINS || 'gmail.com')
  .split(',').map((s) => s.trim().toLowerCase()).includes(email.split('@')[1].toLowerCase());

async function write({ templateId, request, facts, tone }) {
  const p = await import('./prompts.mjs');
  const input = JSON.stringify({ templateId, guide: p.TYPE_GUIDE?.[templateId], request, facts, tone, signature: p.SIGNATURE });
  const system = `${typeof p.WRITER_PROMPT === 'string' ? p.WRITER_PROMPT : ''}\nRules: ${JSON.stringify(p.RULES)}\nUse only the facts given. Return JSON with "subject" and "body".`;
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    body: JSON.stringify({ model: process.env.GROQ_MODEL, temperature: 0, response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: system }, { role: 'user', content: input }] })
  });
  if (!res.ok) throw new Error(`Groq returned ${res.status}`);
  const d = JSON.parse((await res.json()).choices[0].message.content);
  const invented = (`${d.subject} ${d.body}`.match(/\d+/g) || []).filter((n) => !input.includes(n));
  return { subject: String(d.subject).replace(/[\r\n]+/g, ' '), body: String(d.body),
    warning: invented.length ? `Check these numbers: ${invented.join(', ')}` : undefined };
}

// ---------- tools ----------
//tool 1
module.exports = function registerEmailTools(server) {
  server.registerTool('list_templates', { description: 'List the mail types.', inputSchema: {} },
    safe(async () => ok((await import('./prompts.mjs')).CATALOG)));

//tool 2
  server.registerTool('render_template', {
    description: 'Preview a mail. Nothing is saved.',
    inputSchema: { templateId: z.string(), request: z.string().optional(), facts: z.string().optional(), tone: z.string().optional() }
  }, safe(async (a) => ok(await write(a))));

  //tool 3
  server.registerTool('create_draft', {
    description: 'Write and save a draft in plain words. Nothing is sent.',
    inputSchema: {
      to: oneLine.email().describe('Receiver email, e.g. ravi@gmail.com'),
      cc: oneLine.email().optional().describe('CC email, can be empty'),
      templateId: z.string().optional().describe('Mail type from list_templates, can be empty'),
      request: z.string().optional().describe('Plain words, e.g. Tell Ravi his casual leave is approved'),
      facts: z.string().optional().describe('Plain text details, e.g. Name Ravi, date 20 December'),
            tone: z.enum(['professional', 'formal', 'friendly', 'concise']).optional().describe('Choose a tone'),
      subject: oneLine.optional().describe('Only if you write the mail yourself'),
      body: z.string().optional().describe('Only if you write the mail yourself'),
      threadId: z.string().optional().describe('Leave empty'),
      inReplyTo: oneLine.optional().describe('Leave empty')
    }
  }, safe(async (a) => {
    if (!allowed(a.to) || (a.cc && !allowed(a.cc))) return fail('EMAIL_DOMAIN_BLOCKED', 'Domain not allowed');
    if (!(a.subject && a.body) && !a.request && !a.facts) return fail('INVALID_INPUT', 'Type what the mail should say in request');
    const text = a.subject && a.body ? { subject: a.subject, body: a.body } : await write(a);
    const drafts = load();
    const draftId = crypto.randomUUID();
    drafts[draftId] = { to: a.to, cc: a.cc, threadId: a.threadId, inReplyTo: a.inReplyTo, ...text, status: 'Draft' };
    save(drafts);
    return ok({ draftId, ...drafts[draftId] });
  }));

  //tool 4
  server.registerTool('submit_for_approval', { description: 'Send a draft to HR for approval.', inputSchema: { draftId: z.string() } },
    safe(async ({ draftId }) => {
      const drafts = load();
      if (drafts[draftId]?.status !== 'Draft') return fail('INVALID_STATE', 'Only a Draft can be submitted');
      drafts[draftId].status = 'Submitted';
      save(drafts);
      return ok({ draftId, status: 'Submitted' });
    }));

    //tool 5
     server.registerTool('send_email', {
    description: 'Send a draft that HR approved.',
    inputSchema: { draftId: z.string() }
  }, safe(async ({ draftId }) => {
    const drafts = load();
    const d = drafts[draftId];
    if (d?.status !== 'Approved') return fail('NOT_APPROVED', 'Draft is missing, not approved or already sent');
    const auth = new google.auth.OAuth2(process.env.GMAIL_CLIENT_ID, process.env.GMAIL_CLIENT_SECRET);
    auth.setCredentials({ refresh_token: process.env.GMAIL_REFRESH_TOKEN });
    const raw = Buffer.from([
      `To: ${d.to}`,
      d.cc ? `Cc: ${d.cc}` : null,
      `Subject: =?UTF-8?B?${Buffer.from(d.subject).toString('base64')}?=`,
      d.inReplyTo ? `In-Reply-To: ${d.inReplyTo}` : null,
      d.inReplyTo ? `References: ${d.inReplyTo}` : null,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      d.body
    ].filter((l) => l !== null).join('\r\n')).toString('base64url');
    await google.gmail({ version: 'v1', auth }).users.messages.send({ userId: 'me', requestBody: { raw, threadId: d.threadId } });
    d.status = 'Sent';
    save(drafts);
    return ok({ draftId, status: 'Sent' });
  }));
};
// HR approval, called by CAP after HR clicks Approve in Fiori (not an MCP tool)
require('@sap/cds').on('bootstrap', (app) => {
  app.post('/approve', require('express').json(), (req, res) => {
    const key = process.env.APPROVE_KEY;
    if (!key || req.get('x-approve-key') !== key) return res.status(403).send('Not allowed');

    const { draftId } = req.body || {};
    const drafts = load();
    if (drafts[draftId]?.status !== 'Submitted') return res.status(400).send('No submitted draft with that ID');

    drafts[draftId].status = 'Approved';
    save(drafts);
    res.send('Approved');
  });
});