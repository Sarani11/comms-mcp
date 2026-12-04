const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { z } = require("zod");
const { google } = require("googleapis");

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

    // ===== TOOL 1: block_out_of_office =====
    server.tool(
        "block_out_of_office",
        "Blocks an employee's dates as busy (Out of office). Same employee and dates twice = one block.",
        {
            employeeId: z.string(),
            from: dateRule,
            to: dateRule,
            reason: z.string().max(250).optional()
        },
        async ({ employeeId, from, to }) => {
            if (from > to) return fail("INVALID_RANGE", "from must be on or before to");
            const key = `${employeeId}|${from}|${to}`;
            const existed = blocks.has(key);
            if (!existed) blocks.set(key, nextId("block"));
            return ok({ blockId: blocks.get(key), employeeId, from, to, created: !existed });
        }
    );

    // ===== TOOL 2: create_task =====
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
            if (dueDate && isWeekend(dueDate)) return fail("INVALID_INPUT", "dueDate must be a working day");
            return ok({ taskId: nextId("task"), ownerId, title, dueDate: dueDate || null, sourceApp, status: "Open" });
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

    // ===== TOOL 4: find_free_slots =====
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
            const slots = [];
            for (let i = 0; i <= daysBetween(from, to) && slots.length < 3; i++) {
                const d = new Date(new Date(from + "T00:00:00Z").getTime() + i * 86400000).toISOString().slice(0, 10);
                if (isWeekend(d)) continue;
                const endHour = 10 + Math.ceil(durationMin / 60);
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
            type: z.string(),
            at: z.string()
        },
        async ({ employeeId, type, at }) => {
            if (new Date(at) <= new Date()) return fail("INVALID_INPUT", "at must be in the future");
            return ok({ reminderId: nextId("reminder"), employeeId, type, at });
        }
    );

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