// ---------- 1. LIBRARIES ----------
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");   // the MCP server class
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js"); // lets MCP talk over HTTP
const { z } = require("zod");                       // checks inputs against rules
const { google } = require("googleapis");           // Google's official library, used to talk to Google Calendar
const express = require("express");                 // used to read the JSON body of the request

// Builds a Google Calendar client using the credentials stored in environment variables
const getCalendar = () => {
    
    const auth = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,               // from Google Cloud Console
        process.env.GOOGLE_CLIENT_SECRET            // from Google Cloud Console
    );
    auth.setCredentials({ refresh_token: process.env.GOOGLE_REFRESH_TOKEN });  // lets us act as the calendar owner
    return google.calendar({ version: "v3", auth });
};

// ---------- 2. SMALL HELPERS (used by all tools) ----------
const ok = (data) => ({                             // builds a SUCCESS answer
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }]
});

const fail = (code, message) => ({                  // builds an ERROR answer in the team format { code, message }
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ code, message }) }]
});

const dateRule = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");  // a date must look like 2026-12-04

const isWeekend = (d) => {                          // true if the date is a Saturday or Sunday
    const day = new Date(d + "T00:00:00Z").getUTCDay();   // 0 = Sunday, 6 = Saturday
    return day === 0 || day === 6;
};

const daysBetween = (a, b) =>                       // number of days from date a to date b
    (new Date(b + "T00:00:00Z") - new Date(a + "T00:00:00Z")) / 86400000;

// ---------- 3. MOCK MEMORY (fake data lives here until the real Google code) ----------
const blocks = new Map();                           // remembers out-of-office blocks, so repeated calls create only one
let counter = 0;                                    // gives each fake item a number
const nextId = (prefix) => `${prefix}-${++counter}`;// makes ids like "task-1", "event-2"

// ---------- 4. THE SERVER WITH YOUR 5 TOOLS ----------
function createServer() {
    //const db = await cds.connect.to("db");
    const server = new McpServer({ name: "comms-mcp", version: "1.0.0" });   // the server's name and version

    // ===== TOOL 1: block_out_of_office =====
    server.tool(
        "block_out_of_office",                                                // tool name (must match the contract)
        "Blocks an employee's dates as busy (Out of office). Same employee and dates twice = one block.", // description the AI reads
        {                                                                     // inputs
            employeeId: z.string(),                                           // required
            from: dateRule,                                                   // required, YYYY-MM-DD
            to: dateRule,                                                     // required, YYYY-MM-DD
            reason: z.string().max(250).optional()                            // optional, up to 250 characters
        },
        async ({ employeeId, from, to }) => {                                 // what the tool does when called
            if (from > to) return fail("INVALID_RANGE", "from must be on or before to");  // wrong dates
            const key = `${employeeId}|${from}|${to}`;                        // a unique key for this employee + dates
            const existed = blocks.has(key);                                  // was it blocked before?
            if (!existed) blocks.set(key, nextId("block"));                   // if new, store it (this makes it idempotent)
            return ok({ blockId: blocks.get(key), employeeId, from, to, created: !existed }); // created=false on the 2nd call
        }
    );

    // ===== TOOL 2: create_task =====
    server.tool(
        "create_task",
        "Creates a task for an owner. Title 5-300 characters. Due date must be a working day.",
        {
            ownerId: z.string(),                                              // who the task is for
            title: z.string().min(5).max(300),                                // 5 to 300 characters
            dueDate: dateRule.optional(),                                     // optional deadline
            sourceApp: z.string()                                             // which app asked, e.g. "meeting-to-action"
        },
        async ({ ownerId, title, dueDate, sourceApp }) => {
            if (dueDate && isWeekend(dueDate)) return fail("INVALID_INPUT", "dueDate must be a working day"); // weekend not allowed
            return ok({ taskId: nextId("task"), ownerId, title, dueDate: dueDate || null, sourceApp, status: "Open" });
        }
    );

    // ===== TOOL 3: create_event =====
    server.tool(
        "create_event",
        "Books a calendar event and invites the attendees.",
        {
            title: z.string().min(1),                                         // event name
            attendees: z.array(z.string()).min(1),                            // list of email addresses, at least one
            start: z.string(),                                                // start date and time, ISO format
            end: z.string()                                                   // end date and time, ISO format
        },
        async ({ title, attendees, start, end }) => {
            if (new Date(end) <= new Date(start)) return fail("INVALID_INPUT", "end must be after start"); // end after start
            try {
                const calendar = getCalendar();                               // logged-in Google Calendar client
                const timeZone = process.env.GOOGLE_TIMEZONE || "Asia/Kolkata"; // used when start/end have no +05:30 style offset
                const result = await calendar.events.insert({
                    calendarId: "primary",                                    // the calendar of the account that gave the refresh token
                    sendUpdates: "all",                                       // email an invite to every attendee
                    requestBody: {
                        summary: title,                                       // event name
                        start: { dateTime: start, timeZone },
                        end: { dateTime: end, timeZone },
                        attendees: attendees.map((email) => ({ email }))      // [{ email: "a@x.com" }, ...]
                    }
                });
                return ok({
                    eventId: result.data.id,                                  // real Google event id
                    title,
                    attendees,
                    start,
                    end,
                    link: result.data.htmlLink                                // real link to the event in Google Calendar
                });
            } catch (error) {
                console.error("Google Calendar error:", error);               // print the problem in the terminal
                return fail("GOOGLE_ERROR", error.message || "Could not create the calendar event");
            }
        }
    );

    // ===== TOOL 4: find_free_slots =====
    server.tool(
        "find_free_slots",
        "Finds free time slots for 1 to 5 people within a date range of up to 14 days.",
        {
            attendees: z.array(z.string()).min(1).max(5),                     // 1 to 5 people
            from: dateRule,
            to: dateRule,
            durationMin: z.number().int().positive()                          // meeting length in minutes
        },
        async ({ attendees, from, to, durationMin }) => {
            if (from > to || daysBetween(from, to) > 14) return fail("INVALID_RANGE", "range must be 14 days or less, and from <= to");
            const slots = [];                                                 // the fake free slots
            for (let i = 0; i <= daysBetween(from, to) && slots.length < 3; i++) {   // walk through each day, stop at 3 slots
                const d = new Date(new Date(from + "T00:00:00Z").getTime() + i * 86400000).toISOString().slice(0, 10);
                if (isWeekend(d)) continue;                                   // skip weekends
                const endHour = 10 + Math.ceil(durationMin / 60);             // rough end time
                slots.push({ start: `${d}T10:00:00+05:30`, end: `${d}T${String(endHour).padStart(2, "0")}:00:00+05:30` });
            }
            if (slots.length === 0) return fail("NO_SLOTS", "no free slots in this range");
            return ok({ attendees, slots });
        }
    );

    // ===== TOOL 5: schedule_reminder =====
    server.tool(
        "schedule_reminder",
        "Schedules a reminder for an employee. The time must be in the future.",
        {
            employeeId: z.string(),
            type: z.string(),                                                 // e.g. "task_due"
            at: z.string()                                                    // when to remind, ISO date and time
        },
        async ({ employeeId, type, at }) => {
            if (new Date(at) <= new Date()) return fail("INVALID_INPUT", "at must be in the future");
            return ok({ reminderId: nextId("reminder"), employeeId, type, at });
        }
    );

    return server;                                                            // give back the finished server
}

// ---------- 5. WEB ADDRESSES (same structure as the reference code) ----------
cds.on("bootstrap", (app) => {                                                // runs once CAP's web server is ready
    app.get("/health", (req, res) => {                                            // GET /health = "are you alive?"
        res.json({
            status: "healthy",
            service: "comms-mcp",
            timestamp: new Date().toISOString()
        });
    });

    app.get("/", (req, res) => {                                                  // GET / = quick info page
        res.json({
            service: "comms-mcp",
            status: "running",
            endpoints: {
                health: "/health (GET)",
                mcp: "/mcp (POST)"
            },
            message: "POST MCP JSON-RPC requests to /mcp endpoint"
        });
    });

    app.post("/mcp", express.json(), async (req, res) => {                                        // POST /mcp = where tools are called
        const server = createServer();                                            // a fresh server for each request
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined                                         // no session needed
        });

        try {
            await server.connect(transport);                                      // join the server and the HTTP channel
            await transport.handleRequest(req, res, req.body);                    // read the request and send the answer

            res.on("close", () => {                                               // when the answer is sent, clean up
                transport.close().catch((closeError) => {
                    console.error("Error closing transport:", closeError);
                });
                server.close().catch((closeError) => {
                    console.error("Error closing server:", closeError);
                });
            });
        } catch (error) {
            console.error("Error handling MCP request:", error);                  // print the problem in the terminal

            if (!res.headersSent) {
                res.status(500).json({
                    jsonrpc: "2.0",
                    error: {
                        code: -32603,
                        message: error.message || "Internal error"
                    },
                    id: null
                });
            }
        }
    });

    app.get("/mcp", (req, res) => {                                               // GET on /mcp is not allowed
        res.status(405).json({
            jsonrpc: "2.0",
            error: {
                code: -32000,
                message: "Method not allowed."
            },
            id: null
        });
    });

    app.delete("/mcp", (req, res) => {                                            // DELETE on /mcp is not allowed
        res.status(405).json({
            jsonrpc: "2.0",
            error: {
                code: -32000,
                message: "Method not allowed."
            },
            id: null
        });
    });
});

module.exports = cds.server;                                                  // hands control to CAP so it starts the server