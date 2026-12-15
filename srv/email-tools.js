 // srv/email-tools.js
// Email & Templates tools for comms-mcp (CommonJS).

require('dotenv').config(); // load values from the .env file
const { z } = require('zod'); // zod is used to describe tool inputs

const CAP = process.env.CAP_URL || 'http://localhost:4004/odata/v4/mail'; // CAP base URL; .env value wins over default

// Prints the real reason behind a failed call
function logError(where, url, e) { // where = which function, url = what we called, e = the error
  console.error(`[${where}] URL used:`, url); // shows the exact URL, e.g. http://localhost:4004/odata/v4/mail/create_draft
  console.error(`[${where}] message:`, e.message); // usually just "fetch failed"
  console.error(`[${where}] cause:`, e.cause); // the REAL reason, e.g. ECONNREFUSED
} // end of logError

// Calls the CAP service
async function callCap(action, body = {}) { // action = CAP action name, body = data to send
  const url = `${CAP}/${action}`; // full URL, e.g. .../mail/create_draft
  const res = await fetch(url, { // send the request
    method: 'POST', // CAP actions are called with POST
    headers: { 'Content-Type': 'application/json' }, // we send JSON
    body: JSON.stringify(body) // convert the object to JSON text
  }); // end of fetch

  const data = await res.json().catch(() => ({})); // read JSON; use {} if the body is empty

  if (!res.ok) { // status is 400, 404, 500, etc.
    throw new Error(data?.error?.message || `HTTP ${res.status}`); // show CAP's message or the status code
  } // end of status check

  return data; // give the data back
} // end of callCap

// Returns a standard validation error
const fail = (code, message) => ({ // code = short error code, message = explanation
  isError: true, // tells the MCP client this is an error
  content: [ // MCP content list
    {
      type: 'text', // plain text content
      text: JSON.stringify({ code, message }) // error as JSON text
    }
  ]
}); // end of fail

// Calls CAP and handles errors
const wrap = (action) => async (args) => { // returns a handler for one CAP action
  try { // start of protected block
    const data = await callCap(action, args); // call CAP at CAP/<action>

    return { // success result for MCP
      content: [
        { type: 'text', text: JSON.stringify(data) } // send CAP's answer back as text
      ]
    }; // end of success result
  } catch (e) { // "fetch failed" lands here
    logError(action, `${CAP}/${action}`, e); // print URL, message and cause in the terminal

    return { // error result for MCP
      isError: true, // tells Postman it failed
      content: [
        { type: 'text', text: `${e.message} ${e.cause?.code || ''}`.trim() } // e.g. "fetch failed ECONNREFUSED"
      ]
    }; // end of error result
  } // end of catch
}; // end of wrap

// Register all five MCP tools
const { randomUUID } = require('crypto'); // makes unique draft ids

const AUTO_APPROVE = process.env.AUTO_APPROVE === 'true'; // testing switch: approve drafts as soon as they are submitted

const drafts = new Map(); // drafts live in memory (erased when comms-mcp restarts)

// Returns a success result
const ok = (data) => ({ // data = any object to send back
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] // pretty JSON text
}); // end of ok

// Returns an error result for an exception
const errorResult = (e) => ({ // e = the caught error
  isError: true, // mark as error
  content: [{ type: 'text', text: `${e.message} ${e.cause?.code || ''}`.trim() }] // message plus code
}); // end of errorResult

// Reads all templates from CAP
async function getTemplates() { // used by render_template
  const res = await fetch(`${CAP}/Templates`); // plain URL, no $filter
  const data = await res.json(); // read the JSON answer
  if (!res.ok) { // status is not 2xx
    throw new Error(data?.error?.message || `HTTP ${res.status}`); // show CAP's message or the status
  } // end of status check
  return data.value || []; // OData puts rows in "value"
} // end of getTemplates
const { google } = require('googleapis'); // Google's official library for the Gmail API

// Creates a Gmail client that logs in with your saved refresh token
function gmailClient() { // used only when an email is sent
  const auth = new google.auth.OAuth2( // OAuth login object
    process.env.GOOGLE_CLIENT_ID , // client id from .env
    process.env.GOOGLE_CLIENT_SECRET, // client secret from .env
    'https://developers.google.com/oauthplayground' // the redirect address used when the token was created
  ); // end of OAuth object
  auth.setCredentials({ refresh_token: process.env.GOOGLE_REFRESH_TOKEN }); // Google makes fresh access tokens from this
  return google.gmail({ version: 'v1', auth }); // Gmail client ready to use
} // end of gmailClient

// Sends one draft as a real email and returns the Gmail message id
async function sendGmail(draft) { // draft = the object stored in the drafts Map
  const lines = [ // the email, written line by line
    `To: ${draft.to}`, // recipient
    draft.cc ? `Cc: ${draft.cc}` : null, // cc only when it exists
    `Subject: =?UTF-8?B?${Buffer.from(draft.subject, 'utf-8').toString('base64')}?=`, // subject, safe for any characters
    'MIME-Version: 1.0', // standard email header
    'Content-Type: text/plain; charset="UTF-8"', // plain text, UTF-8
    '', // empty line separates headers from body
    draft.body // the email text
  ].filter(line => line !== null); // remove the cc line when there is no cc
  const raw = Buffer.from(lines.join('\r\n'), 'utf-8').toString('base64url'); // Gmail wants the whole email as base64url
  const res = await gmailClient().users.messages.send({ userId: 'me', requestBody: { raw } }); // send it from the logged-in account
  return res.data.id; // Gmail's id for the sent message
} // end of sendGmail
// Turns a draft object into the raw email text that Gmail expects
function buildRaw(draft) { // draft = the object stored in the drafts Map
  const lines = [ // the email, written line by line
    `To: ${draft.to}`, // recipient
    draft.cc ? `Cc: ${draft.cc}` : null, // cc only when it exists
    `Subject: =?UTF-8?B?${Buffer.from(draft.subject, 'utf-8').toString('base64')}?=`, // subject, safe for any characters
    'MIME-Version: 1.0', // standard email header
    'Content-Type: text/plain; charset="UTF-8"', // plain text, UTF-8
    '', // empty line separates headers from body
    draft.body // the email text
  ].filter(line => line !== null); // remove the cc line when there is no cc
  return Buffer.from(lines.join('\r\n'), 'utf-8').toString('base64url'); // Gmail wants the whole email as base64url
} // end of buildRaw

// Saves the draft in your Gmail Drafts folder and returns Gmail's draft id
async function createGmailDraft(draft) { // called by create_draft
  const res = await gmailClient().users.drafts.create({ // ask Gmail to create a draft
    userId: 'me', // the logged-in account
    requestBody: { message: { raw: buildRaw(draft) } } // the email content
  }); // end of create call
  return res.data.id; // Gmail's draft id
} // end of createGmailDraft

module.exports = function registerEmailTools(server) { // server = the McpServer from server.js

  // Tool 1: list_templates
  server.registerTool( // register the tool
    'list_templates', // tool name shown in Postman
    {
      description: 'List active HR email templates', // what the tool does
      inputSchema: { // inputs the tool accepts
        type: z.string().optional(), // optional template type
        clientId: z.string().optional() // optional client id
      } // end of inputSchema
    },
    async ({ type, clientId }) => { // tool handler
  let url = ''; // declared here so the catch block can print it
  try { // start of protected block
    const filter = type // check if a type was given
      ? `active eq true and type eq '${type.replace(/'/g, "''")}'` // one combined filter (quotes escaped)
      : 'active eq true'; // only active templates
    url = `${CAP}/Templates?$filter=${encodeURIComponent(filter)}`; // encodeURIComponent writes spaces as %20, not +

    const res = await fetch(url); // call CAP
    const data = await res.json(); // read the JSON answer

    if (!res.ok) { // status is not 2xx
      throw new Error(data?.error?.message || `HTTP ${res.status}`); // show CAP's message or the status
    } // end of status check

    let templates = data.value || []; // OData puts rows in "value"

    if (clientId) { // only filter when clientId is given
      templates = templates.filter(t => t.clientId === clientId); // keep this client's templates
    } // end of clientId filter

    return { // success result
      content: [
        { type: 'text', text: JSON.stringify(templates, null, 2) } // pretty JSON text
      ]
    }; // end of success result
  } catch (e) { // any failure lands here
    logError('list_templates', url, e); // print URL, message and cause

    return { // error result
      isError: true, // mark as error
      content: [
        { type: 'text', text: `${e.message} ${e.cause?.code || ''}`.trim() } // message plus code
      ]
    }; // end of error result
  } // end of catch
}// end of handler
  );
// Tool 2: render_template
  server.registerTool( // register the tool
    'render_template', // tool name
    {
      description: 'Fill a template with values. Returns the final subject and body.', // what it does
      inputSchema: { // inputs
        templateId: z.string().describe('Template ID, e.g. LEAVE_APPROVED'), // which template to use
        vars: z.string().describe('JSON text of template values') // values as JSON text
      } // end of inputSchema
    },
    async ({ templateId, vars }) => { // tool handler
      if (!templateId || typeof templateId !== 'string') { // templateId missing or wrong type
        return fail('INVALID_INPUT', 'templateId must be a non-empty string'); // stop with an error
      } // end of check

      if (typeof vars !== 'string') { // vars must be text
        return fail('INVALID_INPUT', 'vars must be a JSON string'); // stop with an error
      } // end of check

      let values; // will hold the parsed values
      try { // check that vars is valid JSON
        values = JSON.parse(vars); // turn the text into an object
      } catch (e) { // JSON.parse failed
        return fail('INVALID_INPUT', 'vars must contain valid JSON'); // stop with an error
      } // end of try/catch

      if (values === null || typeof values !== 'object' || Array.isArray(values)) { // vars must be a plain object
        return fail('INVALID_INPUT', 'vars must contain a JSON object'); // stop with an error
      } // end of object check

      try { // start of protected block
        const all = await getTemplates(); // read templates from CAP
        const tpl = all.find(t => t.templateId === templateId && t.active === true); // find the active template
        if (!tpl) { // no match
          return fail('TEMPLATE_NOT_FOUND', `No active template with id ${templateId}`); // stop with an error
        } // end of check

        const fill = (text) => text.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key) => // replace each {{name}} blank
          (key in values ? String(values[key]) : m)); // use the value, or keep the blank if missing

        const subject = fill(tpl.subject || ''); // filled subject
        const body = fill(tpl.body || ''); // filled body

        const missing = [...new Set((subject + ' ' + body).match(/\{\{\s*\w+\s*\}\}/g) || [])] // blanks still left
          .map(m => m.replace(/[{}\s]/g, '')); // keep only the names
        if (missing.length > 0) { // some values were not sent
          return fail('MISSING_VARS', `Missing values for: ${missing.join(', ')}`); // stop with an error
        } // end of missing check

        return ok({ templateId, subject, body }); // send the final text back
      } catch (e) { // any failure lands here
        logError('render_template', `${CAP}/Templates`, e); // print URL, message and cause
        return errorResult(e); // send the error back
      } // end of catch
    } // end of handler
  ); // end of tool 2
// Tool 3: create_draft
  server.registerTool( // register the tool
    'create_draft', // tool name
    {
      description: 'Create an email draft in Gmail without sending it.', // what it does
      inputSchema: { // inputs
        to: z.string().describe('Recipient email address'), // required recipient
        cc: z.string().optional().describe('CC address'), // optional CC
        subject: z.string().describe('Email subject'), // required subject
        body: z.string().describe('Email body'), // required body
        sourceApp: z.string().optional().describe('Calling application') // optional app name, e.g. "postman"
      } // end of inputSchema
    },
    async ({ to, cc, subject, body, sourceApp }) => { // tool handler
      if (!to || typeof to !== 'string') { // to missing or wrong type
        return fail('INVALID_INPUT', 'to must be a non-empty string'); // stop with an error
      } // end of check

      if (cc !== undefined && typeof cc !== 'string') { // cc given but not text
        return fail('INVALID_INPUT', 'cc must be a string'); // stop with an error
      } // end of check

      if (!subject || typeof subject !== 'string') { // subject missing or wrong type
        return fail('INVALID_INPUT', 'subject must be a non-empty string'); // stop with an error
      } // end of check

      if (!body || typeof body !== 'string') { // body missing or wrong type
        return fail('INVALID_INPUT', 'body must be a non-empty string'); // stop with an error
      } // end of check

      if (sourceApp !== undefined && typeof sourceApp !== 'string') { // sourceApp given but not text
        return fail('INVALID_INPUT', 'sourceApp must be a string'); // stop with an error
      } // end of check

      if (/\{\{.*?\}\}/s.test(subject) || /\{\{.*?\}\}/s.test(body)) { // leftover {{placeholder}} found
        return fail('INVALID_INPUT', 'Unfilled placeholder found in subject or body'); // stop with an error
      } // end of check

      if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET || !process.env.GOOGLE_REFRESH_TOKEN) { // a Google value is missing in .env
        return fail('GMAIL_NOT_CONFIGURED', 'Add GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REFRESH_TOKEN to .env and restart'); // stop with a clear error
      } // end of check

      const draft = { // the new draft
        draftId: `DRAFT-${randomUUID().slice(0, 8)}`, // short unique id, e.g. DRAFT-3f9a1c2b
        to: to.trim(), // recipient without extra spaces
        cc: cc ? cc.trim() : null, // cc or null
        subject: subject.trim(), // subject without extra spaces
        body: body.trim(), // body without extra spaces
        sourceApp: sourceApp ? sourceApp.trim() : null, // app name or null
        status: 'DRAFT', // first status
        createdAt: new Date().toISOString() // time of creation
      }; // end of draft

      try { // start of protected block
        draft.gmailDraftId = await createGmailDraft(draft); // save it in the Gmail Drafts folder
        drafts.set(draft.draftId, draft); // keep it in memory too, only after Gmail accepted it
        return ok(draft); // send the draft back, it includes draftId and gmailDraftId
      } catch (e) { // Gmail refused or login failed
        logError('create_draft', 'Gmail API', e); // print the reason in the terminal
        console.error('[create_draft] Gmail details:', e.response?.data); // extra detail from Google, if any
        return errorResult(e); // nothing was saved
      } // end of catch
    } // end of handler
  ); // end of tool 3
  // Tool 4: submit_for_approval
  server.registerTool( // register the tool
    'submit_for_approval', // tool name
    {
      description: 'Submit a draft for human HR approval.', // what it does
      inputSchema: { // inputs
        draftId: z.string().describe('Draft ID returned by create_draft'), // which draft to submit
        approverId: z.string().optional().describe('Who should approve the draft') // optional approver
      } // end of inputSchema
    },
    async ({ draftId, approverId }) => { // tool handler
      if (!draftId || typeof draftId !== 'string') { // draftId missing or wrong type
        return fail('INVALID_INPUT', 'draftId must be a non-empty string'); // stop with an error
      } // end of check

      if (approverId !== undefined && typeof approverId !== 'string') { // approverId given but not text
        return fail('INVALID_INPUT', 'approverId must be a string'); // stop with an error
      } // end of check

      const draft = drafts.get(draftId.trim()); // look the draft up
      if (!draft) { // no such draft
        return fail('DRAFT_NOT_FOUND', `No draft with id ${draftId}`); // stop with an error
      } // end of check

      if (draft.status !== 'DRAFT') { // already submitted or sent
        return fail('INVALID_STATUS', `Draft is already ${draft.status}`); // stop with an error
      } // end of check

      draft.status = AUTO_APPROVE ? 'APPROVED' : 'PENDING_APPROVAL'; // AUTO_APPROVE=true simulates the HR approval
      draft.approverId = approverId ? approverId.trim() : null; // remember who should approve
      draft.submittedAt = new Date().toISOString(); // time of submission
      return ok(draft); // send the updated draft back
    } // end of handler
  ); // end of tool 4
// Tool 5: send_email
  server.registerTool( // register the tool
    'send_email', // tool name
    {
      description: 'Process an approved draft. Reject drafts that are not approved or have already been processed.', // what it does
      inputSchema: { // inputs
        draftId: z.string().describe('Draft ID to process') // which draft to send
      } // end of inputSchema
    },
    async ({ draftId }) => { // tool handler
      if (!draftId || typeof draftId !== 'string') { // draftId missing or wrong type
        return fail('INVALID_INPUT', 'draftId must be a non-empty string'); // stop with an error
      } // end of check

      const draft = drafts.get(draftId.trim()); // look the draft up
      if (!draft) { // no such draft
        return fail('DRAFT_NOT_FOUND', `No draft with id ${draftId}`); // stop with an error
      } // end of check

      if (draft.status === 'SENT') { // already processed
        return fail('ALREADY_PROCESSED', 'This draft has already been sent'); // stop with an error
      } // end of check

      if (draft.status !== 'APPROVED') { // not approved yet
        return fail('NOT_APPROVED', `Draft is ${draft.status}, only APPROVED drafts can be sent`); // stop with an error
      } // end of check

      if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET || !process.env.GOOGLE_REFRESH_TOKEN) { // a Google value is missing in .env
        return fail('GMAIL_NOT_CONFIGURED', 'Add GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REFRESH_TOKEN to .env and restart'); // stop with a clear error
      } // end of check

      try { // start of protected block
        console.log(`send_email: sending ${draft.draftId} to ${draft.to} through Gmail`); // proves the new code is running
        const messageId = await sendGmail(draft); // send the real email through Gmail
        draft.status = 'SENT'; // mark as sent only after Gmail accepted it
        draft.gmailMessageId = messageId; // keep Gmail's message id
        draft.sentAt = new Date().toISOString(); // time of sending
        return ok(draft); // send the final draft back
      } catch (e) { // Gmail refused or login failed
        logError('send_email', 'Gmail API', e); // print the reason in the terminal
        console.error('[send_email] Gmail details:', e.response?.data); // extra detail from Google, if any
        return errorResult(e); // draft stays APPROVED, so you can try again
      } // end of catch
    } // end of handler
  ); // end of tool 5
  
  // Tool 6: decide_draft
  server.registerTool( // register the tool
    'decide_draft', // tool name shown in Postman
    {
      description: 'Approve or reject a draft that is waiting for approval.', // what it does
      inputSchema: { // inputs
        draftId: z.string().describe('Draft ID to decide on'), // which draft
        decision: z.enum(['approve', 'reject']).describe('approve or reject'), // the decision
        reason: z.string().optional().describe('Reason, required when rejecting') // why it was rejected
      } // end of inputSchema
    },
    async ({ draftId, decision, reason }) => { // tool handler
      if (!draftId || typeof draftId !== 'string') { // draftId missing or wrong type
        return fail('INVALID_INPUT', 'draftId must be a non-empty string'); // stop with an error
      } // end of check

      if (decision !== 'approve' && decision !== 'reject') { // only two values are allowed
        return fail('INVALID_INPUT', 'decision must be approve or reject'); // stop with an error
      } // end of check

      if (reason !== undefined && typeof reason !== 'string') { // reason given but not text
        return fail('INVALID_INPUT', 'reason must be a string'); // stop with an error
      } // end of check

      if (decision === 'reject' && (!reason || !reason.trim())) { // a rejection needs a reason
        return fail('INVALID_INPUT', 'reason is required when rejecting'); // stop with an error
      } // end of check

      const draft = drafts.get(draftId.trim()); // look the draft up
      if (!draft) { // no such draft
        return fail('DRAFT_NOT_FOUND', `No draft with id ${draftId}`); // stop with an error
      } // end of check

      if (draft.status !== 'PENDING_APPROVAL') { // only waiting drafts can be decided
        return fail('INVALID_STATUS', `Draft is ${draft.status}, only PENDING_APPROVAL drafts can be decided`); // stop with an error
      } // end of check

      draft.status = decision === 'approve' ? 'APPROVED' : 'REJECTED'; // set the new status
      draft.decidedAt = new Date().toISOString(); // time of the decision
      draft.rejectionReason = decision === 'reject' ? reason.trim() : null; // keep the reason only for rejections
      return ok(draft); // send the updated draft back
    } // end of handler
  ); // end of tool 6

}; // end of registerEmailTools

