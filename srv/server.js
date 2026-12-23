require("dotenv").config();
const cds = require('@sap/cds');
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { z } = require("zod");
const { google } = require("googleapis");
const EMPLOYEES = require("./employees"); //hardcoded employee data for testing
const registerEmailTools = require("./email-tools");


// Builds a Google Calendar client using the credentials stored in environment variables
const getCalendar = () => {
    const auth = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET
    );
    auth.setCredentials({ refresh_token: process.env.GOOGLE_REFRESH_TOKEN });
    return google.calendar({ version: "v3", auth });
};

// ---------- 2. SMALL HELPERS (used by all tools) ----------
const ok = (data) => ({
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }]
});

const fail = (code, message) => ({
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ code, message }) }]
});

const dateRule = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

const isWeekend = (d) => {
    const day = new Date(d + "T00:00:00Z").getUTCDay();
    return day === 0 || day === 6;
};

const daysBetween = (a, b) =>
    (new Date(b + "T00:00:00Z") - new Date(a + "T00:00:00Z")) / 86400000;

// ---------- 3. MOCK MEMORY (fake data lives here until the real Google code) ----------
const blocks = new Map();
let counter = 0;
const nextId = (prefix) => `${prefix}-${++counter}`;

// ---------- 4. THE SERVER WITH YOUR 5 TOOLS ----------
function createServer() {
    const server = new McpServer({ name: "comms-mcp", version: "1.0.0" });


    server.tool(
        "block_out_of_office",
        "Blocks an employee's dates as busy (Out of office). Same employee and dates twice = one block.",
        {
            employeeId: z.string(),
            from: dateRule,
            to: dateRule,
            reason: z.string().max(250).optional()
        },
        async ({ employeeId, from, to, reason }) => {
            if (from > to) return fail("INVALID_RANGE", "from must be on or before to");
            try {
                const calendar = getCalendar();
                const person = EMPLOYEES[employeeId];
                if (!person) return fail("NOT_FOUND", "Employee not found");
                const calendarId = person.email;
                const key = `${employeeId}_${from}_${to}`;

                // 1. Already blocked? Then do nothing (idempotent)
                const existing = await calendar.events.list({
                    calendarId,
                    privateExtendedProperty: `oooKey=${key}`,
                    maxResults: 1
                });
                if (existing.data.items && existing.data.items.length > 0) {
                    return ok({ blockId: existing.data.items[0].id, employeeId, from, to, created: false });
                }

                // 2. For all-day events Google treats the end date as exclusive, so add 1 day
                const endDate = new Date(to + "T00:00:00Z");
                endDate.setUTCDate(endDate.getUTCDate() + 1);
                const endStr = endDate.toISOString().slice(0, 10);

                // 3. Create the all-day "Out of office" event
                const result = await calendar.events.insert({
                    calendarId,
                    requestBody: {
                        summary: "Out of office",
                        description: reason || undefined,
                        transparency: "opaque",
                        start: { date: from },
                        end: { date: endStr },
                        extendedProperties: { private: { oooKey: key } }
                    }
                });
                return ok({ blockId: result.data.id, employeeId, from, to, created: true });
            } catch (error) {
                console.error("Google Calendar error:", error);
                return fail("GOOGLE_ERROR", error.message || "Could not block the dates");
            }
        }
    );
    //create task tool
    server.tool(
        "create_task",
        "Creates a task for an owner. Title 5-300 characters. Due date must be a working day.",
        {
            ownerId: z.string(),
            title: z.string().min(5).max(300),
            dueDate: dateRule.optional(),
            sourceApp: z.string()
        },
        async ({ ownerId, title, dueDate, sourceApp }) => {
            // if (!EMPLOYEES[ownerId]) return fail("NOT_FOUND", "Owner not found");
            if (!ownerId || !ownerId.trim()) return fail("INVALID_INPUT", "ownerId is required");

            if (dueDate && isWeekend(dueDate)) return fail("INVALID_INPUT", "dueDate must be a working day");
            // CHANGE: meeting-to-action saves the task in its own Tasks table.
            // Posting back to it while its Confirm request is still running locks the database (timeout).
            if (sourceApp === "meeting-to-action") {
                const taskId = require("crypto").randomUUID();
                return ok({ taskId, ownerId, title, dueDate: dueDate || null, sourceApp, status: "Open" });
            }
            try {
                const base = process.env.MEETING_APP_URL || "http://localhost:4005/odata/v4/meeting";
                // CHANGE: log in to the meeting app (it has auth on), otherwise it returns 401
                const user = process.env.MEETING_APP_USER || "sarani";
                const pass = process.env.MEETING_APP_PASSWORD || "";
                const res = await fetch(`${base}/Tasks`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: "Basic " + Buffer.from(`${user}:${pass}`).toString("base64")
                    },
                    body: JSON.stringify({ title, ownerId, dueDate: dueDate || null, sourceApp })
                });
                if (!res.ok) {
                    console.error("Tasks service error:", res.status, await res.text());
                    // CHANGE: say what the status means, so the warning in the app is clear
                    const hint = res.status === 401 ? " (login failed: check MEETING_APP_USER / MEETING_APP_PASSWORD)"
                        : res.status === 403 ? ` (user ${user} is not allowed to create Tasks)` : "";
                    return fail("TASK_SAVE_FAILED", `Tasks service returned ${res.status}${hint}`);
                }
                const task = await res.json();
                return ok({ taskId: task.ID, ownerId, title, dueDate: dueDate || null, sourceApp, status: "Open" });
            } catch (error) {
                console.error("Tasks service unreachable:", error);
                return fail("TASK_SERVICE_UNAVAILABLE", "Could not reach the Tasks service");
            }
        }
    );

    // ===== TOOL 3: create_event =====
    server.tool(
        "create_event",
        "Books a calendar event and invites the attendees.",
        {
            title: z.string().min(1),
            attendees: z.array(z.string()).min(1),
            start: z.string(),
            end: z.string()
        },
        async ({ title, attendees, start, end }) => {
            if (new Date(end) <= new Date(start)) return fail("INVALID_INPUT", "end must be after start");
            try {
                const calendar = getCalendar();
                const timeZone = process.env.GOOGLE_TIMEZONE || "Asia/Kolkata";
                const result = await calendar.events.insert({
                    calendarId: "primary",
                    sendUpdates: "all",
                    requestBody: {
                        summary: title,
                        start: { dateTime: start, timeZone },
                        end: { dateTime: end, timeZone },
                        attendees: attendees.map((email) => ({ email }))
                    }
                });
                return ok({
                    eventId: result.data.id,
                    title,
                    attendees,
                    start,
                    end,
                    link: result.data.htmlLink
                });
            } catch (error) {
                console.error("Google Calendar error:", error);
                return fail("GOOGLE_ERROR", error.message || "Could not create the calendar event");
            }
        }
    );


    server.tool(
        "find_free_slots",
        "Finds free time slots for 1 to 5 people within a date range of up to 14 days.",
        {
            attendees: z.array(z.string()).min(1).max(5),
            from: dateRule,
            to: dateRule,
            durationMin: z.number().int().positive()
        },
        async ({ attendees, from, to, durationMin }) => {
            if (from > to || daysBetween(from, to) > 14) return fail("INVALID_RANGE", "range must be 14 days or less, and from <= to");
            try {
                const calendar = getCalendar();
                const MIN = 60000, DAY = 86400000, BUFFER = 15 * MIN;
                const timeMin = new Date(`${from}T00:00:00+05:30`);
                const timeMax = new Date(new Date(`${to}T00:00:00+05:30`).getTime() + DAY);

                const res = await calendar.freebusy.query({              // asks Google when each person is busy
                    requestBody: {
                        timeMin: timeMin.toISOString(),
                        timeMax: timeMax.toISOString(),
                        timeZone: "Asia/Kolkata",
                        items: [...new Set([...attendees, "primary"])].map((id) => ({ id }))
                    }
                });
                const cals = res.data.calendars || {};
                console.log("[FREEBUSY]", JSON.stringify(Object.fromEntries(Object.entries(cals).map(([k, v]) => [k, v.busy]))));
                const unreadable = attendees.filter((a) => !cals[a] || (cals[a].errors && cals[a].errors.length));
                if (unreadable.length) return fail("CALENDAR_NOT_READABLE", `Cannot read free/busy for: ${unreadable.join(", ")}`);

                    const busy = Object.values(cals).flatMap((c) =>           // everyone's busy times (owners + primary calendar), widened by the 15 min buffer
                        (c.busy || []).map((b) => [new Date(b.start).getTime() - BUFFER, new Date(b.end).getTime() + BUFFER]));

                const toIST = (ms) => new Date(ms + 330 * MIN).toISOString().slice(0, 19) + "+05:30";
                const durMs = durationMin * MIN, now = Date.now();
                const slots = [];

                // for (let i = 0; i <= daysBetween(from, to) && slots.length < 3; i++) {
                for (let i = 0; i <= daysBetween(from, to) && slots.length < 20; i++) {
                    const d = new Date(new Date(from + "T00:00:00Z").getTime() + i * DAY).toISOString().slice(0, 10);
                    if (isWeekend(d)) continue;                           // skip weekends
                    const dayEnd = new Date(`${d}T18:00:00+05:30`).getTime();
                    let s = new Date(`${d}T10:00:00+05:30`).getTime();    // working day starts at 10:00 IST
                    while (s + durMs <= dayEnd && slots.length < 20) {
                        const e = s + durMs;
                        const clash = busy.some(([bs, be]) => s < be && e > bs);
                        if (s >= now && !clash) {
                            slots.push({ start: toIST(s), end: toIST(e) });
                            s = e;                                        // next slot starts after this one
                        } else {
                            s += 15 * MIN;                                // try 15 minutes later
                        }
                    }
                }
                // if (slots.length === 0) return fail("NO_SLOTS", "no free slots in this range");
                    if (slots.length === 0) {
                    // Say who is out of office, so the caller can tell leave from a full calendar
                    const ooo = [];
                    for (const a of attendees) {
                        try {
                            const ev = await calendar.events.list({
                                calendarId: a,
                                timeMin: timeMin.toISOString(),
                                timeMax: timeMax.toISOString(),
                                singleEvents: true,
                                maxResults: 50
                            });
                            const isOoo = (ev.data.items || []).some((e) =>
                                e.summary === "Out of office" || e.eventType === "outOfOffice" || e.extendedProperties?.private?.oooKey);
                            if (isOoo) ooo.push(a);
                        } catch (err) { /* events not readable: skip */ }
                    }
                    return fail("NO_SLOTS", `no free slots in this range${ooo.length ? ` (out of office: ${ooo.join(", ")})` : ""}`);
                }
                return ok({ attendees, slots });
            } catch (error) {
                console.error("Google freebusy error:", error);
                return fail("GOOGLE_ERROR", error.message || "Could not read the calendar");
            }
        }
    );

    // ===== TOOL 5: schedule_reminder =====
    server.tool(
        "schedule_reminder",
        "Schedules a reminder for an employee as a timed calendar event with a popup. The time must be in the future.",
        // {
        //     employeeId: z.string(),
        //     type: z.string().min(1),
        //     at: z.string()
        // },
        // async ({ employeeId, type, at }) => {
        {
            employeeId: z.string(),
            type: z.string().min(1),
            at: z.string(),
            email: z.string().optional()
        },
        async ({ employeeId, type, at, email }) => {
            const when = new Date(at);
            if (isNaN(when)) return fail("INVALID_INPUT", "at must be a valid date-time");
            if (when <= new Date()) return fail("INVALID_INPUT", "at must be in the future");
            // const person = EMPLOYEES[employeeId];
            // if (!person) return fail("NOT_FOUND", "Employee not found");
            // const calendarId = person.email;
            // try {
            //     const calendar = getCalendar();
            //     const key = `${employeeId}_${type}_${when.toISOString()}`;
            const calendarId = email || EMPLOYEES?.[employeeId]?.email;
            if (!calendarId) return fail("NOT_FOUND", "Employee email not provided");
            try {
                const calendar = getCalendar();
                const key = `${employeeId}_${type}_${when.toISOString()}`;

                // Same employee, type and time twice = one reminder
                const existing = await calendar.events.list({
                    calendarId,
                    privateExtendedProperty: `reminderKey=${key}`,
                    maxResults: 1
                });
                if (existing.data.items && existing.data.items.length > 0) {
                    return ok({ reminderId: existing.data.items[0].id, employeeId, type, at });
                }

                const timeZone = process.env.GOOGLE_TIMEZONE || "Asia/Kolkata";
                const end = new Date(when.getTime() + 15 * 60000);
                // Refuse if the employee is out of office on that day
                const day = new Date(when.getTime() + 330 * 60000).toISOString().slice(0, 10);   // the date in IST
                const dayStart = new Date(`${day}T00:00:00+05:30`);
                const dayEnd = new Date(dayStart.getTime() + 86400000);
                const ooo = await calendar.events.list({
                    calendarId,
                    timeMin: dayStart.toISOString(),
                    timeMax: dayEnd.toISOString(),
                    singleEvents: true,
                    maxResults: 50
                });
                const isOut = (ooo.data.items || []).some((e) =>
                    e.summary === "Out of office" ||
                    (e.extendedProperties && e.extendedProperties.private && e.extendedProperties.private.oooKey));
                if (isOut) return fail("INVALID_INPUT", "Employee is out of office on that date");
                const result = await calendar.events.insert({
                    calendarId,
                    requestBody: {
                        summary: `Reminder: ${type}`,
                        start: { dateTime: when.toISOString(), timeZone },
                        end: { dateTime: end.toISOString(), timeZone },
                        reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 0 }] },
                        extendedProperties: { private: { reminderKey: key } }
                    }
                });
                return ok({ reminderId: result.data.id, employeeId, type, at });
            } catch (error) {
                console.error("Google Calendar error:", error);
                return fail("GOOGLE_ERROR", error.message || "Could not schedule the reminder");
            }
        }
    );
    registerEmailTools(server);
    return server;
}


// ---------- 5. WEB ADDRESSES ----------
cds.on("bootstrap", (app) => {
    app.get("/health", (req, res) => {
        res.json({
            status: "healthy",
            service: "comms-mcp",
            timestamp: new Date().toISOString()
        });
    });

    app.get("/", (req, res) => {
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

    app.post("/mcp", async (req, res) => {
        const server = createServer();
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined
        });

        try {
            await server.connect(transport);
            await transport.handleRequest(req, res, req.body);

            res.on("close", () => {
                transport.close().catch((closeError) => {
                    console.error("Error closing transport:", closeError);
                });
                server.close().catch((closeError) => {
                    console.error("Error closing server:", closeError);
                });
            });
        } catch (error) {
            console.error("Error handling MCP request:", error);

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

    app.get("/mcp", (req, res) => {
        res.status(405).json({
            jsonrpc: "2.0",
            error: {
                code: -32000,
                message: "Method not allowed."
            },
            id: null
        });
    });

    app.delete("/mcp", (req, res) => {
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

module.exports = cds.server;