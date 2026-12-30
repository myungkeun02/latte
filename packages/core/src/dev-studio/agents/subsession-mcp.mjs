#!/usr/bin/env node
/**
 * The `ax` MCP server every live coding agent (Claude, Codex, agy) gets: `propose_subsession` and `consult_agent`.
 *
 * Started by the CLI itself (stdio MCP, newline-delimited JSON-RPC). It holds no state and decides nothing: each call
 * goes over a Unix socket to the AX dev runner that started the agent (`AX_SUB_SOCKET`), identified by that session's
 * token (`AX_SUB_TOKEN`), and the runner answers once the owner decided. Plain JS with no imports beyond node, so it
 * starts fast with the runner's own `node`.
 */
import net from 'node:net';
import readline from 'node:readline';

const TOOL = {
  name: 'propose_subsession',
  description: [
    'Ask the owner to start a separate sub-session (a new conversation, possibly with another AI) for a piece of work',
    'that should run on its own: a parallel task, a separate branch, a long investigation. The owner sees a card and',
    'decides; nothing starts unless they approve, and they may change the title or the AI. Returns the new session id,',
    'or that it was declined. When the sub-session finishes a turn, a short report arrives in this conversation.',
    'Do small or tightly coupled work yourself instead. Write the brief for someone who has not seen this conversation.',
    'The owner reads Korean: write the title in Korean. The brief goes to another agent: write it in English.',
    'The call waits for the owner, which can take minutes. If you stop waiting or your turn ends first, the card stays',
    'open: the owner\'s answer then arrives in this conversation as a new message. Do not propose the same work again.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Short name for the sub-session, in Korean (the owner reads it; under 60 characters).' },
      brief: { type: 'string', description: 'In English: what the sub-session should do and what done looks like, self-contained.' },
      ai: { type: 'string', description: 'Which AI should do it: "claude", "codex" or "agy" (default: the same as this session).' },
      worktree: { type: 'boolean', description: 'Work in its own git worktree and branch (default true).' },
      feature: { type: 'string', description: 'Optional short kebab-case feature slug (e.g. "auto-archive"). Reuses an existing non-archived child for the same feature instead of creating a duplicate.' },
      role: { type: 'string', enum: ['implement', 'review', 'formalize', 'perf'], description: 'Use implement (default), review, formalize (read-only spec), or perf (benchmark and optimize with cross-vendor review). Review tasks reuse at most one open reviewer per feature.' },
      branch: { type: 'string', description: 'Optional target git branch name (used for same-repo + same-branch matching when feature is omitted).' },
    },
    required: ['title', 'brief'],
    additionalProperties: false,
  },
};

const CONSULT = {
  name: 'consult_agent',
  description: [
    'Ask another AI (Claude, Codex or Antigravity) a question and get its answer back in this turn: a second opinion on',
    'a design, a bug you are stuck on, a review of an approach. It works read-only in the same folder (it can read',
    'files and run read-only checks, never edit), and it has not seen this conversation: put the context it needs in',
    'the question (what you are doing, the files, what you tried). Asking the same AI again continues its conversation.',
    'It takes from seconds to a few minutes. At most 6 questions per turn; ask only when another view is worth it.',
    'Write the question in English. Its answer is advice: you decide, and you tell the owner what you took from it.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      ai: { type: 'string', description: 'Who to ask: "claude", "codex" or "agy" (or a model id such as "codex:gpt-5.5"). Not yourself.' },
      question: { type: 'string', description: 'In English: the question, with the context it needs (it has not seen this conversation).' },
      files: { type: 'array', items: { type: 'string' }, description: 'Optional: paths in this folder it should read first.' },
    },
    required: ['ai', 'question'],
    additionalProperties: false,
  },
};
const ORCHESTRATE_PLAN = {
  name: 'orchestrate_plan',
  description: [
    'Split a multi-part goal into a Task DAG of worker sub-sessions (up to 4 in parallel, each in its own git worktree by default).',
    'Dependent tasks start automatically as their dependencies complete; failures retry up to 3 times before tripping the circuit breaker.',
    'Once all tasks settle, AX wakes this coordinator session with a single aggregated report. End your turn after calling this.',
    'Write titles in Korean and briefs in English (self-contained). Disabled in plan mode or confined bot sessions.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      objective: { type: 'string', description: 'Short overall goal for this orchestration run (Korean).' },
      blindReview: { type: 'boolean', description: 'Hide implementer identity from reviewers (default true).' },
      maxReviewRounds: { type: 'number', description: 'Review limit per feature or PR (1-10, default 2). Raise only after an owner decision.' },
      maxConcurrent: { type: 'number', description: 'Optional max parallel workers (1-6, default 4).' },
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Short task id for dependencies (e.g. "api", "tests").' },
            title: { type: 'string', description: 'Short task name in Korean.' },
            brief: { type: 'string', description: 'Self-contained worker instructions in English.' },
            deps: { type: 'array', items: { type: 'string' }, description: 'Optional list of task ids that must complete before this task starts.' },
            ai: { type: 'string', description: 'Optional AI vendor or full model id (e.g. "claude:opus", "opencode:opencode-go/deepseek-v4.1-flash", "agy:gemini-4-neon-high", "codex").' },
            repo: { type: 'string', description: 'Optional repository path or repo name within the project to open this worker in.' },
            worktree: { type: 'boolean', description: 'Isolated git worktree (defaults to project worktree setting, or true).' },
            feature: { type: 'string', description: 'Optional short kebab-case feature slug (e.g. "auto-archive"). Reuses an existing non-archived child for the same feature instead of spawning a duplicate.' },
            role: { type: 'string', enum: ['implement', 'review', 'formalize', 'perf'], description: 'Use implement (default), review, formalize (read-only spec), or perf (benchmark and optimize with cross-vendor review). Review tasks may use a separate session, with at most one open reviewer per feature.' },
            kind: { type: 'string', enum: ['implement', 'bugfix', 'refactor', 'investigate'], description: 'Optional advisory task kind: implement (default), bugfix (reproduce-before-fix), refactor (pin-behavior), or investigate (read-only; skips empty-patch gate).' },
            branch: { type: 'string', description: 'Optional target git branch name (used for same-repo + same-branch matching when feature is omitted).' },
          },
          required: ['title', 'brief'],
          additionalProperties: false,
        },
      },
    },
    required: ['objective', 'tasks'],
    additionalProperties: false,
  },
};

const WORKER_STATUS = {
  name: 'worker_status',
  description: 'List this session\'s child workers and active orchestration DAG runs (status, model, feature, branch, PR URL/state, deps, failures, usage-limit waits).',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

const WORKER_READ = {
  name: 'worker_read',
  description: 'Read recent turns and diff stats of a child worker session owned by this session.',
  inputSchema: {
    type: 'object',
    properties: {
      sessionId: { type: 'string', description: 'Child worker session id.' },
      limit: { type: 'number', description: 'Number of recent turns to return (default 6, max 20).' },
    },
    required: ['sessionId'],
    additionalProperties: false,
  },
};

const WORKER_SEND = {
  name: 'worker_send',
  description: 'Send a follow-up or steering message to a child worker session owned by this session. Set interrupt=true to cancel its busy turn so the message runs next.',
  inputSchema: {
    type: 'object',
    properties: {
      sessionId: { type: 'string', description: 'Child worker session id.' },
      message: { type: 'string', description: 'Instructions for the worker (English).' },
      interrupt: { type: 'boolean', description: 'Interrupt a busy turn so this message runs next (default false).' },
    },
    required: ['sessionId', 'message'],
    additionalProperties: false,
  },
};

const REPORT_STATUS = {
  name: 'report_status',
  description: 'Report live progress on the current task to the owner and coordinator without ending your turn (also available as `ax agent report`).',
  inputSchema: {
    type: 'object',
    properties: {
      message: { type: 'string', description: 'Short status update in Korean (under 180 chars).' },
      phase: { type: 'string', description: 'Optional current phase label (e.g. 조사, 구현, 테스트).' },
      progress: { type: 'number', description: 'Optional completion percentage 0-100.' },
    },
    required: ['message'],
    additionalProperties: false,
  },
};

const ASK_OWNER = {
  name: 'ask_owner',
  description: [
    'Ask the owner a direction/requirement decision (also available as `ax agent ask`).',
    'Direction/requirement decisions only: never ask for approval or a yes/no go-ahead (할까요?/진행할까요/괜찮을까요?) — decide those yourself.',
    'Give 2-4 Korean options; a free-text answer is always allowed. Non-blocking by default: returns an ask id immediately and the answer arrives later as a new owner message; `wait: true` optionally waits briefly.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'Concise direction/requirement question for the owner in Korean (under 500 chars).' },
      options: { type: 'array', items: { type: 'string' }, description: '2-4 quick-reply choices in Korean (optional; free text is always available).' },
      allowText: { type: 'boolean', description: 'Free-text answer (always available; default true).' },
      urgent: { type: 'boolean', description: 'Mark as urgent attention (default false).' },
      wait: { type: 'boolean', description: 'Wait briefly for the answer in this call for compatibility (default false).' },
    },
    required: ['question'],
    additionalProperties: false,
  },
};

const BROWSER_SHOW = {
  name: 'browser_show',
  description: [
    'Open a web page in the owner\'s AX app browser screen (browser-live) when a human must look or interact',
    '(login, 2FA, captcha, final payment button) or when you want to show a web result.',
    'Returns immediately without waiting. When the owner presses Done in the app, a message arrives in this session.',
    'Never ask the owner to approve browsing; use `aside` CLI directly for autonomous browsing and call `browser_show` only when human eyes or input are needed.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'The http(s) URL to open in the owner\'s browser screen.' },
      reason: {
        type: 'string',
        enum: ['login', 'captcha', 'payment', 'check', 'other'],
        description: 'Why the owner needs to see or interact with this page.',
      },
      note: { type: 'string', description: 'Optional short Korean note for context (under 200 chars).' },
    },
    required: ['url', 'reason'],
    additionalProperties: false,
  },
};

const CLEANUP_CHILDREN = {
  name: 'cleanup_children',
  description: [
    'Archive finished child sub-sessions of this coordinator session (reversible: they stay in the archived list and are never deleted).',
    'Uses the same rules as the periodic auto-archive sweep: merged/closed clean PRs, completed children without a PR, or children idle >=24h with no open PR.',
    'Keeps running/queued children, open owner cards, open PRs or PRs with rework, project main sessions and coordinators with live children.',
    'Returns a Korean list of what was archived and what was kept with reasons. Use dryRun=true to preview without changing anything.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      dryRun: { type: 'boolean', description: 'Preview only: list what would be archived / kept without writing (default false).' },
      olderThanMinutes: { type: 'number', description: 'Optional extra filter: only consider children whose last activity is at least this many minutes old.' },
    },
    additionalProperties: false,
  },
};

const WAIT_FOR_CI = {
  name: 'wait_for_ci',
  description: [
    'Register a GitHub PR to watch for CI completion and return immediately.',
    'Call this before ending your turn whenever you are waiting for PR CI checks to finish.',
    'When all checks complete (success or failure), or the PR is merged/closed, AX automatically wakes this session with the result so you can merge or fix failures.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      pr: {
        anyOf: [{ type: 'number' }, { type: 'string' }],
        description: 'PR number (e.g. 352) or full GitHub PR URL (e.g. https://github.com/owner/repo/pull/352).',
      },
      repo: {
        type: 'string',
        description: 'Optional GitHub repo slug "owner/name" (inferred from PR URL or current git remote when omitted).',
      },
      note: {
        type: 'string',
        description: 'Optional short note reminding yourself what to do when CI finishes (e.g. "통과하면 병합 후 배포").',
      },
    },
    required: ['pr'],
    additionalProperties: false,
  },
};

const SIM_STATUS = {
  name: 'sim_status',
  description: 'List available and booted macOS iOS Simulator devices (UDID, name, runtime, state).',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

const SIM_BOOT = {
  name: 'sim_boot',
  description: 'Boot a target iOS Simulator by UDID (or the best available iPhone simulator when udid is omitted) so xcodebuild tests and visual UI verification can run.',
  inputSchema: {
    type: 'object',
    properties: {
      udid: { type: 'string', description: 'Optional simulator UUID (omit to boot the best available iPhone simulator).' },
      openApp: { type: 'boolean', description: 'Also open the macOS Simulator GUI app (default false).' },
    },
    additionalProperties: false,
  },
};

const SIM_SCREENSHOT = {
  name: 'sim_screenshot',
  description: 'Capture a live PNG screenshot of the booted (or specified) iOS Simulator and save it to a file path so you can inspect the UI visually.',
  inputSchema: {
    type: 'object',
    properties: {
      udid: { type: 'string', description: 'Optional simulator UUID (defaults to "booted").' },
      path: { type: 'string', description: 'Optional output PNG file path inside the workspace (defaults to a managed AX screenshot path).' },
    },
    additionalProperties: false,
  },
};

const SIM_OPEN_URL = {
  name: 'sim_open_url',
  description: 'Open an http(s) URL or custom app deep link inside the booted (or specified) iOS Simulator.',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Validated http://, https://, or custom app URL scheme to open.' },
      udid: { type: 'string', description: 'Optional simulator UUID (defaults to "booted").' },
    },
    required: ['url'],
    additionalProperties: false,
  },
};

const SIM_LAUNCH = {
  name: 'sim_launch',
  description: 'Launch an installed iOS app by its reverse-DNS bundle identifier inside the booted (or specified) iOS Simulator.',
  inputSchema: {
    type: 'object',
    properties: {
      bundleId: { type: 'string', description: 'Reverse-DNS iOS app bundle identifier (e.g. "com.example.myapp").' },
      udid: { type: 'string', description: 'Optional simulator UUID (defaults to "booted").' },
    },
    required: ['bundleId'],
    additionalProperties: false,
  },
};

const BROWSER_QA = {
  name: 'browser_qa',
  description: [
    'Verify a web page (http:// or https://) autonomously using `aside` CLI (when installed) or headless Chromium.',
    'Checks DOM rendering (and optional CSS selector), captures a PNG screenshot to disk so you can inspect it visually, and returns the page title, DOM length, and screenshot path.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'The http:// or https:// URL to render and verify.' },
      screenshotPath: { type: 'string', description: 'Optional output PNG path inside the workspace (defaults to a managed AX screenshot path).' },
      waitMs: { type: 'number', description: 'Optional render settle wait in ms (0-15000, default 1500).' },
      checkSelector: { type: 'string', description: 'Optional CSS selector (e.g. "#app", ".dashboard", "h1") to verify in the rendered DOM.' },
      engine: { type: 'string', enum: ['auto', 'aside', 'chromium'], description: 'Optional QA engine override (default "auto").' },
    },
    required: ['url'],
    additionalProperties: false,
  },
};

const GENERATE_IMAGE = {
  name: 'generate_image',
  description: [
    'Generate or edit high-quality images, app icons, logos, banners, or UI illustrations using Nano Banana 3 (Gemini image generation).',
    'Automatically saves the generated image to disk and returns the saved file path and Markdown image tag (`![...](path)`) so Latte renders it inline.',
    'Whenever the user requests an image, logo, icon, mascot, or illustration, call this tool directly instead of returning plain text or crude SVG placeholders.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: 'Detailed visual prompt describing the image or logo to generate or edit.',
      },
      aspectRatio: {
        type: 'string',
        enum: ['1:1', '16:9', '9:16', '4:3', '3:4'],
        description: 'Optional aspect ratio (default "1:1" for logos/icons, "16:9" for banners/hero images).',
      },
      outputPath: {
        type: 'string',
        description: 'Optional output PNG file path inside the workspace (omit to save under Latte managed generated images directory).',
      },
      referenceImagePaths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional list of up to 4 existing local image paths inside the workspace to edit or use as style references.',
      },
      model: {
        type: 'string',
        description: 'Optional image model override (defaults to Nano Banana 3: "gemini-nano-banana-3").',
      },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
};

const TOOLS = [
  TOOL, CONSULT, ORCHESTRATE_PLAN, WORKER_STATUS, WORKER_READ, WORKER_SEND,
  REPORT_STATUS, ASK_OWNER, BROWSER_SHOW, CLEANUP_CHILDREN, WAIT_FOR_CI,
  SIM_STATUS, SIM_BOOT, SIM_SCREENSHOT, SIM_OPEN_URL, SIM_LAUNCH, BROWSER_QA, GENERATE_IMAGE,
];

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const SOCKET_TIMEOUT_MS = 15 * 60_000 + 10_000;

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

/** Calls still waiting for the runner, by JSON-RPC id: a cancel closes the socket, which takes the card back. */
const inflight = new Map();

/** One call to the runner: a JSON line out, a JSON line back. */
function askRunner(id, tool, args) {
  return new Promise((resolve) => {
    const path = process.env.AX_SUB_SOCKET ?? '';
    const token = process.env.AX_SUB_TOKEN ?? '';
    if (!path || !token) { resolve({ error: 'AX is not connected to this agent.' }); return; }
    let buf = '';
    let done = false;
    const end = (r) => { if (!done) { done = true; inflight.delete(id); resolve(r); sock.destroy(); } };
    const sock = net.createConnection(path, () => sock.write(`${JSON.stringify({ token, tool, args })}\n`));
    sock.setTimeout(SOCKET_TIMEOUT_MS, () => end({ error: 'AX request timed out.' }));
    inflight.set(id, () => end({ cancelled: true }));
    sock.setEncoding('utf8');
    sock.on('data', (c) => {
      buf += c;
      if (buf.length > MAX_RESPONSE_BYTES) {
        end({ error: 'AX response exceeded maximum size.' });
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try { end(JSON.parse(buf.slice(0, nl))); } catch { end({ error: 'Bad answer from AX.' }); }
    });
    sock.on('error', () => end({ error: 'AX is not reachable right now.' }));
    sock.on('close', () => end({ error: 'AX closed the request.' }));
  });
}

async function handle(m) {
  const { id, method, params } = m;
  if (id === undefined || id === null) {
    // notifications need no answer; a cancelled call gets none either (MCP), but its card must close
    if (method === 'notifications/cancelled') inflight.get(params?.requestId)?.();
    return;
  }
  if (method === 'initialize') {
    reply(id, { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'ax', version: '1.0.0' } });
  } else if (method === 'ping') {
    reply(id, {});
  } else if (method === 'tools/list') {
    reply(id, { tools: TOOLS });
  } else if (method === 'tools/call') {
    if (!TOOLS.some((t) => t.name === params?.name)) { fail(id, -32602, `Unknown tool: ${params?.name}`); return; }
    const r = await askRunner(id, params.name, params.arguments ?? {});
    if (r.cancelled) return;
    const content = [{ type: 'text', text: r.text ?? r.error ?? '' }];
    if (Array.isArray(r.images)) {
      for (const img of r.images) {
        if (img && typeof img.data === 'string' && typeof img.mimeType === 'string' && img.data) {
          content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
        }
      }
    }
    reply(id, { content, ...(r.error ? { isError: true } : {}) });
  } else {
    fail(id, -32601, `Method not found: ${method}`);
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m && typeof m === 'object' && !Array.isArray(m)) void handle(m);
}).on('close', () => process.exit(0));
