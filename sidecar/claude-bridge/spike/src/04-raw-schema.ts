// Q4: register host tools given as raw JSON Schema ({name, description, input_schema})
// without hand-converting to Zod.
//
//   npx tsx src/04-raw-schema.ts              # offline probes (A) + live model call (B)
//   npx tsx src/04-raw-schema.ts --offline    # A only, no model usage
//
// A (offline, no model): list tools over an in-memory MCP client from
//   (1) createSdkMcpServer + tool() fed a raw JSON Schema (negative control),
//   (2) the bridge's low-level-Server-based server (raw schema passed through).
// B (live): the model must call create_ticket with arguments that only the
//   schema can tell it (enum values "sev1".."sev4", required nested object with
//   its own enum, typed array of objects). Arguments are validated with Ajv.
import { createRequire } from "node:module";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { args, bridgeEnv, log, neutralCwd, writeSample } from "./common.js";
import { ReentrantBridge, textResult, type HostTool, type ToolCallRecord } from "./bridge.js";

const require = createRequire(import.meta.url);
const Ajv = require("ajv").default ?? require("ajv");

const a = args();
const model = a.get("model") ?? "haiku";
const offline = a.get("offline") === "true";

export const CREATE_TICKET: HostTool = {
  name: "create_ticket",
  description: "File a ticket in the security tracker.",
  input_schema: {
    type: "object",
    properties: {
      title: { type: "string", minLength: 3, description: "Short summary" },
      severity: {
        type: "string",
        enum: ["sev1", "sev2", "sev3", "sev4"],
        description: "sev1 = critical, sev2 = high, sev3 = medium, sev4 = low",
      },
      reporter: {
        type: "object",
        description: "Who reported it",
        properties: {
          name: { type: "string" },
          team: { type: "string", enum: ["team-red", "team-blue", "team-purple"] },
        },
        required: ["name", "team"],
        additionalProperties: false,
      },
      tags: { type: "array", items: { type: "string" }, minItems: 1 },
      affected: {
        type: "array",
        items: {
          type: "object",
          properties: { host: { type: "string" }, port: { type: "integer", minimum: 1, maximum: 65535 } },
          required: ["host", "port"],
          additionalProperties: false,
        },
      },
    },
    required: ["title", "severity", "reporter", "tags"],
    additionalProperties: false,
  },
};

async function listViaClient(instance: any): Promise<any> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await instance.connect(serverT);
  const client = new Client({ name: "probe", version: "0" });
  await client.connect(clientT);
  const res = await client.listTools();
  await client.close();
  return res;
}

// ---------------------------------------------------------------- A: offline
const warnings: string[] = [];
process.on("warning", (w) => warnings.push(`${(w as any).code ?? w.name}: ${w.message}`));

const probes: Record<string, unknown> = {};
try {
  const zodPath = createSdkMcpServer({
    name: "zodpath",
    tools: [tool(CREATE_TICKET.name, CREATE_TICKET.description, CREATE_TICKET.input_schema as any, async () => textResult("x"))],
  });
  const listed = await listViaClient(zodPath.instance);
  probes.createSdkMcpServer_with_raw_json_schema = { tools: listed.tools };
} catch (e) {
  probes.createSdkMcpServer_with_raw_json_schema = { threw: String((e as Error).message).slice(0, 500) };
}
await new Promise((r) => setTimeout(r, 50)); // let process warnings flush
probes.processWarnings = [...warnings];

const rawBridge = new ReentrantBridge({ tools: [CREATE_TICKET], systemPrompt: "", model, env: {}, cwd: "." });
const rawListed = await listViaClient(rawBridge.buildServer().instance);
probes.lowLevelServer = { tools: rawListed.tools };
const sent = (rawListed.tools as any[])[0]?.inputSchema;
const identical = JSON.stringify(sent) === JSON.stringify(CREATE_TICKET.input_schema);
log("A. createSdkMcpServer+tool() with raw JSON Schema ->", JSON.stringify(probes.createSdkMcpServer_with_raw_json_schema).slice(0, 600));
log("A. process warnings:", warnings);
log("A. low-level Server path: inputSchema served byte-identical to host schema:", identical);

let pass = identical;
const out: Record<string, unknown> = { probes, lowLevelSchemaIdentical: identical };

// ---------------------------------------------------------------- B: live
if (!offline) {
  const { env } = bridgeEnv(a);
  const bridge = new ReentrantBridge({
    model,
    env,
    cwd: neutralCwd(),
    maxTurns: 3,
    verbose: true,
    systemPrompt: "You are a test agent inside an automated harness. Use the provided tools. Keep replies terse.",
    tools: [CREATE_TICKET],
  });
  bridge.start(
    "File a ticket: the login page on app.example.test port 8443 leaks stack traces. It is a medium-severity issue. " +
      "Dana from the purple team reported it. Tag it web and info-leak.",
  );
  try {
    const rec = await bridge.next<ToolCallRecord>("parked", () => true, 3 * 60_000);
    const ajv = new Ajv({ allErrors: true, strict: false });
    const validate = ajv.compile(CREATE_TICKET.input_schema);
    const ok = validate(rec.args);
    const argsObj = rec.args as any;
    const semantic = argsObj?.severity === "sev3" && argsObj?.reporter?.team === "team-purple" && argsObj?.affected?.[0]?.port === 8443;
    // NB: the handler is invoked before the message's message_stop, so the
    // assembled message may not exist yet here; the block is logged after the turn.
    log("B. args the handler received:", rec.args);
    log("B. Ajv validation against the raw schema:", ok ? "VALID" : ajv.errorsText(validate.errors));
    log("B. schema-only values used (sev3, team-purple, port 8443 as integer):", semantic);
    bridge.resolveTool(rec.toolUseId!, textResult("ticket SEC-1042 created"));
    const r: any = await bridge.next("result", () => true, 3 * 60_000);
    const init: any = bridge.rawMessages.find((m: any) => m.type === "system" && m.subtype === "init");
    out.live = {
      args: rec.args,
      ajvValid: ok,
      ajvErrors: validate.errors ?? null,
      schemaOnlyValuesUsed: semantic,
      toolUseBlock: bridge.assembled.flatMap((m) => m.content).find((b: any) => b.type === "tool_use"),
      initTools: init?.tools,
      initMcpServers: init?.mcp_servers,
      finalText: r.result,
    };
    log("B. tool_use block (model-visible name + input):", (out.live as any).toolUseBlock);
    log("B. init.tools:", init?.tools, "init.mcp_servers:", init?.mcp_servers);
    pass &&= !!ok && semantic;
  } catch (e) {
    out.liveError = String((e as Error).message);
    pass = false;
  } finally {
    bridge.close();
  }
}

out.pass = pass;
const p = writeSample(offline ? "04-raw-schema-offline" : "04-raw-schema", out);
log(pass ? "PASS" : "FAIL", { wrote: p });
process.exit(pass ? 0 : 1);
