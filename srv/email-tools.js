// srv/email-tools.js
// Email & Templates tools for comms-mcp (CommonJS). Every tool calls the CAP service, which is the only path to Gmail.

require('dotenv').config();
const { z } = require('zod');

const CAP = process.env.CAP_URL || 'http://localhost:4005/odata/v4/mail';
const DEFAULT_APPROVER = process.env.DEFAULT_APPROVER || 'HRAdmin';

function logError(where, url, e) {
  console.error(`[${where}] URL used:`, url);
  console.error(`[${where}] message:`, e.message);
  console.error(`[${where}] cause:`, e.cause);
}

async function callCap(action, body = {}) {
  const res = await fetch(`${CAP}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(data?.error?.message || `HTTP ${res.status}`);
    e.code = data?.error?.message || 'CAP_ERROR';
    throw e;
  }
  delete data['@odata.context'];
  return data;
}

const fail = (code, message) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message }) }] });
const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const filled = (a) => Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined && v !== ''));

const forward = (action, prepare = filled, shape = (d) => d) => async (args) => {
  try {
    return ok(shape(await callCap(action, prepare(args))));
  } catch (e) {
    logError(action, `${CAP}/${action}`, e);
    if (e.code) return fail(e.code, e.message);
    return fail('CAP_UNREACHABLE', `${e.message} ${e.cause?.code || ''}`.trim());
  }
};

module.exports = function registerEmailTools(server) {

  // Tool 1: list_templates. Step 1 of the flow: pick the mail type for an incoming mail.
  server.registerTool(
    'list_templates',
    {
      description: 'Step 1. List the mail types the AI can write. Give emailId (a saved mail) or request, and the AI marks the best match with recommended:true and lists it first.',
      inputSchema: {
        type: z.string().optional().describe('Only show this type, e.g. leave'),
        emailId: z.string().optional().describe('ID of a saved mail. The best mail type for it is recommended'),
        request: z.string().optional().describe('Plain words, e.g. tell the employee we received the payslip request')
      }
    },
    forward('list_templates', filled, (d) => d.value || d)
  );

  // Tool 2: render_template. Step 2: preview the mail with details filled in. Nothing is saved.
  server.registerTool(
    'render_template',
    {
      description: 'Step 2. Preview the mail for a templateId. The AI fills in the details from the mail (emailId) and from vars (JSON facts). Nothing is saved.',
      inputSchema: {
        templateId: z.string().describe('Mail type id from list_templates, e.g. PAYSLIP_REQUEST'),
        emailId: z.string().optional().describe('ID of a saved mail to read the details from'),
        vars: z.string().optional().describe('JSON text of facts the AI may use, e.g. {"employeeName":"Ravi","fromDate":"10 Dec 2026"}')
      }
    },
    async (args) => {
      if (args.vars) {                                                               // only check JSON when facts were typed
        let values;
        try { values = JSON.parse(args.vars); } catch { return fail('INVALID_INPUT', 'vars must contain valid JSON'); }
        if (values === null || typeof values !== 'object' || Array.isArray(values)) return fail('INVALID_INPUT', 'vars must contain a JSON object');
      }
      return forward('render_template')(args);
    }
  );

  // Tool 3: create_draft. Step 3: the AI writes the draft and can send it to HR.
  server.registerTool(
    'create_draft',
    {
      description: 'Step 3. The AI writes a draft reply to a saved mail (emailId), or from request + to. Set autoSubmit:true to send it to HR for approval at once. Nothing is sent until HR approves.',
      inputSchema: {
        emailId: z.string().optional().describe('ID of a saved mail. The reply goes to its sender, in the same conversation'),
        templateId: z.string().optional().describe('Mail type. The AI chooses one if empty'),
        request: z.string().optional().describe('Plain words, e.g. tell Ravi his casual leave is approved'),
        facts: z.string().optional().describe('JSON text of the only details the AI may use, e.g. {"fromDate":"10 Dec 2026"}'),
        tone: z.enum(['professional', 'formal', 'friendly', 'concise']).optional().describe('Writing tone'),
        autoSubmit: z.boolean().optional().describe('true = submit to HR for approval right away'),
        approverId: z.string().optional().describe('Who should approve, used with autoSubmit'),
        to: z.string().optional().describe('Recipient (not needed with emailId)'),
        cc: z.string().optional().describe('CC address'),
        subject: z.string().optional().describe('Only when you write the mail yourself'),
        body: z.string().optional().describe('Only when you write the mail yourself'),
        sourceApp: z.string().optional().describe('Calling application, e.g. postman')
      }
    },
    forward('create_draft')
  );

  // Tool 4: submit_for_approval. Needed only for drafts made without autoSubmit.
  server.registerTool(
    'submit_for_approval',
    {
      description: 'Step 4. Send a draft to HR for approval. Only drafts with status Draft can be submitted. Not needed when create_draft used autoSubmit.',
      inputSchema: {
        draftId: z.string().describe('Draft ID returned by create_draft'),
        approverId: z.string().optional().describe('Who should approve the draft')
      }
    },
    forward('submit_for_approval', (a) => ({ draftId: a.draftId, approverId: a.approverId || DEFAULT_APPROVER }))
  );

  // Tool 5: send_email. Step 5: after HR approval, sends the reply in the original conversation.
  server.registerTool(
    'send_email',
    {
      description: 'Step 5. Send an approved draft as a reply in the employee\'s original conversation. Drafts that are not approved, or were already sent, are refused.',
      inputSchema: { draftId: z.string().describe('Draft ID to send') }
    },
    forward('send_email')
  );

};