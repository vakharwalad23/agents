import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DynamicWorkerExecutor } from "@cloudflare/codemode";
import { codeMcpServer } from "@cloudflare/codemode/mcp";
import { createMockServer, TASKS } from "./mock";

type BenchEnv = Env & { ANTHROPIC_API_KEY?: string };
type Mode = "tools" | "codemode" | "codemode-typed" | "codemode-typed-par";
type Effort = "low" | "medium" | "high" | "xhigh" | "max";

const MODES: Mode[] = [
  "tools",
  "codemode",
  "codemode-typed",
  "codemode-typed-par"
];
const PARALLEL_HINT =
  "\n\nCalls that do not depend on each other can run concurrently: start them together and await them with Promise.all instead of awaiting each one in a loop.";
const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];
const MAX_TURNS = 25;
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);
const SYSTEM =
  "You are a support-operations assistant. Use the available tools to complete the task. When done, reply briefly and end with the requested 'Answer:' line.";

// codemode-typed differs from codemode only in declared output schemas, which reach the types via the #2708 fix
async function connect(
  mode: Mode,
  env: BenchEnv,
  latencyMs = 0,
  maxResponseChars?: number
) {
  const outputSchemas = mode.startsWith("codemode-typed");
  const mock = createMockServer({ outputSchemas, latencyMs });
  const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
  // The parallel variant reuses the rendered default description, so the hint is the only difference
  const description =
    mode === "codemode-typed-par"
      ? (await defaultDescription(executor)) + PARALLEL_HINT
      : undefined;
  const server =
    mode === "tools"
      ? mock.server
      : await codeMcpServer({
          server: mock.server,
          executor,
          description,
          maxResponseChars
        });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "bench", version: "1.0.0" });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  return { client, mock, tools };
}

async function defaultDescription(executor: DynamicWorkerExecutor) {
  const wrapped = await codeMcpServer({
    server: createMockServer({ outputSchemas: true }).server,
    executor
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await wrapped.connect(serverSide);
  const client = new Client({ name: "bench", version: "1.0.0" });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  return tools[0].description ?? "";
}

function toClaudeTools(
  tools: Awaited<ReturnType<typeof connect>>["tools"]
): Anthropic.Beta.BetaTool[] {
  return tools.map((t) => {
    const { $schema: _, ...schema } = t.inputSchema as Record<string, unknown>;
    return {
      name: t.name,
      description: t.description ?? "",
      input_schema: schema as Anthropic.Beta.BetaTool.InputSchema
    };
  });
}

type CallResult = Awaited<ReturnType<Client["callTool"]>>;
const textOf = (r: CallResult) =>
  (Array.isArray(r.content) ? r.content : [])
    .map((c) => (c.type === "text" ? c.text : JSON.stringify(c)))
    .join("\n");

async function run(env: BenchEnv, url: URL) {
  const task = TASKS.find((t) => t.id === url.searchParams.get("task"));
  const mode = url.searchParams.get("mode") as Mode;
  if (!task || !MODES.includes(mode)) throw new Error("bad task or mode");
  if (!env.ANTHROPIC_API_KEY)
    throw new Error("ANTHROPIC_API_KEY missing (.dev.vars)");
  const model = url.searchParams.get("model") ?? "claude-opus-5-5";
  const effortParam = url.searchParams.get("effort") ?? "medium";
  if (!EFFORTS.includes(effortParam as Effort)) throw new Error("bad effort");
  const effort = effortParam as Effort;
  // cache: "1" shares tools + system across conversations, "conv" caches within one, "0" is off
  const cache = url.searchParams.get("cache") ?? "1";
  if (!["0", "conv", "1"].includes(cache)) throw new Error("bad cache");
  const shared = cache === "1";
  const auto = cache !== "0";

  const anthropic = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const latencyMs = Number(url.searchParams.get("latency") ?? 0);
  const maxChars = Number(url.searchParams.get("maxchars") ?? 0) || undefined;
  const { client, mock, tools } = await connect(mode, env, latencyMs, maxChars);
  const claudeTools = toClaudeTools(tools);
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    // Without a per-run id, repeated runs read each other's cached tool results
    {
      role: "user",
      content: `<request_id>${crypto.randomUUID()}</request_id>\n${task.prompt}`
    }
  ];

  const u = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  let roundTrips = 0;
  let modelToolCalls = 0;
  let toolErrors = 0;
  let fellBack = false;
  let stop: string | null = null;
  let finalText = "";
  const started = Date.now();

  while (roundTrips < MAX_TURNS) {
    const res = await anthropic.beta.messages.create({
      model,
      max_tokens: 16000,
      // Tools + system are the only prefix real conversations share
      system: [
        {
          type: "text",
          text: SYSTEM,
          ...(shared && { cache_control: { type: "ephemeral" as const } })
        }
      ],
      tools: claudeTools,
      messages,
      output_config: { effort },
      ...(auto && { cache_control: { type: "ephemeral" as const } }),
      // Server-side fallback is unavailable on Haiku 5.5
      ...(FALLBACK_MODELS.has(model) && {
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default" as const
      })
    });
    roundTrips++;
    u.input += res.usage.input_tokens;
    u.cacheWrite += res.usage.cache_creation_input_tokens ?? 0;
    u.cacheRead += res.usage.cache_read_input_tokens ?? 0;
    u.output += res.usage.output_tokens;
    fellBack ||= (res.usage.iterations ?? []).some(
      (i) => i.type === "fallback_message"
    );
    stop = res.stop_reason;
    messages.push({ role: "assistant", content: res.content });

    if (res.stop_reason === "pause_turn") continue;
    if (res.stop_reason !== "tool_use") {
      finalText = res.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      break;
    }

    const calls = res.content.filter(
      (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use"
    );
    modelToolCalls += calls.length;
    const results = await Promise.all(
      calls.map(async (c): Promise<Anthropic.Beta.BetaToolResultBlockParam> => {
        const r = await client.callTool({
          name: c.name,
          arguments: c.input as Record<string, unknown>
        });
        if (r.isError) toolErrors++;
        return {
          type: "tool_result",
          tool_use_id: c.id,
          content: textOf(r),
          is_error: r.isError === true
        };
      })
    );
    messages.push({ role: "user", content: results });
  }

  const answer = [...finalText.matchAll(/Answer:\s*(.+)/g)].at(-1)?.[1]?.trim();
  return {
    task: task.id,
    mode,
    model,
    effort,
    cache,
    latencyMs,
    maxChars: maxChars ?? 24000,
    correct: task.check(answer, mock.data, mock.state),
    answer,
    expected: task.expected(mock.data),
    stop,
    fellBack,
    roundTrips,
    modelToolCalls,
    upstreamCalls: mock.state.calls.length,
    toolErrors,
    ...u,
    toolDefChars: JSON.stringify(claudeTools).length,
    ms: Date.now() - started,
    transcript: messages
  };
}

// Plumbing check that makes no model calls
async function selftest(env: BenchEnv) {
  const out: Record<string, unknown> = {};
  for (const mode of MODES) {
    const { tools } = await connect(mode, env);
    const again = await connect(mode, env);
    const defs = JSON.stringify(toClaudeTools(tools));
    out[mode] = {
      tools: tools.map((t) => t.name),
      toolDefChars: defs.length,
      byteStable: defs === JSON.stringify(toClaudeTools(again.tools))
    };
  }
  const { client, mock, tools } = await connect("codemode-typed", env);
  out.typedDescription = tools[0]?.description;
  const r = await client.callTool({
    name: "code",
    arguments: {
      code: `async () => {
        const { customers } = await codemode.list_customers({ region: "EU" });
        let sum = 0;
        for (const c of customers) for (const o of (await codemode.list_orders({ customer_id: c.id, status: "shipped" })).orders) sum += o.total;
        return Math.round(sum * 100) / 100;
      }`
    }
  });
  out.sandbox = {
    result: textOf(r),
    isError: r.isError ?? false,
    upstreamCalls: mock.state.calls.length
  };
  out.expected = Object.fromEntries(
    TASKS.map((t) => [t.id, t.expected(mock.data)])
  );
  return out;
}

export default {
  async fetch(request: Request, env: BenchEnv): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/selftest")
        return Response.json(await selftest(env));
      if (url.pathname === "/run") return Response.json(await run(env, url));
    } catch (e) {
      return Response.json(
        { error: e instanceof Error ? e.message : String(e) },
        { status: 500 }
      );
    }
    return new Response("Use /selftest or /run?task=&mode=", { status: 404 });
  }
};
