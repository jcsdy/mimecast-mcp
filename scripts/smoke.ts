/**
 * Self-check: starts a mock Mimecast API and the built server over HTTP, then exercises auth,
 * customer separation and the tools. Exits non-zero on any failure.
 *
 *   npm run build && npm run smoke
 */
import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { fail, HOME, OWN_KEY, PARTNER, startMock, stats } from "./mock-mimecast.js";

const MOCK_PORT = 4550;
const MCP_PORT = 4551;
const TOKEN = "test-bearer-token-0123456789";
const URL_BASE = `http://127.0.0.1:${MCP_PORT}`;
const WRITE_TOOLS = [
  "mimecast_add_group_members",
  "mimecast_create_managed_url",
  "mimecast_create_remediation_incident",
  "mimecast_delete_managed_url",
  "mimecast_permit_or_block_sender",
  "mimecast_reject_held_messages",
  "mimecast_release_held_message",
  "mimecast_remove_group_members"
];
const READ_COUNT = 44;

const dir = mkdtempSync(join(tmpdir(), "mimecast-smoke-"));
const file = (name: string, content: unknown) => {
  const path = join(dir, name);
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
};
const FABRIKAM = { name: "Fabrikam", accountCode: "C1A9", clientId: OWN_KEY.id, clientSecret: OWN_KEY.secret };

const mock = await startMock(MOCK_PORT);

function startServer(extraEnv: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["dist/index.js"], {
    env: {
      PATH: process.env.PATH ?? "",
      TRANSPORT: "http",
      HOST: "127.0.0.1",
      PORT: String(MCP_PORT),
      MIMECAST_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
      MIMECAST_CLIENT_ID: PARTNER.id,
      MIMECAST_CLIENT_SECRET: PARTNER.secret,
      MCP_BEARER_TOKEN: TOKEN,
      CHARACTER_LIMIT: "5000",
      READ_ONLY: "false",
      ...extraEnv
    },
    stdio: ["ignore", "ignore", "pipe"]
  });
  return new Promise((resolve, reject) => {
    let output = "";
    child.stderr!.on("data", (d: Buffer) => {
      output += d.toString();
      if (process.env.DEBUG) process.stderr.write(d);
      if (output.includes("listening")) resolve(child);
    });
    child.on("exit", code => reject(new Error(`server exited ${code}: ${output}`)));
  });
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => {
    child.once("exit", resolve);
    child.kill();
  });
}

let client!: Client;
async function connect() {
  client = new Client({ name: "smoke", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${URL_BASE}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } })
  );
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${URL_BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body)
  });

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const result = await client.callTool({ name, arguments: args });
  return { ...result, text: (result.content as { text: string }[])[0]?.text ?? "" };
};
/** Calls a tool that must succeed and parses its JSON. */
const data = async (name: string, args: Record<string, unknown> = {}) => {
  const result = await call(name, args);
  assert.ok(!result.isError, `${name}: ${result.text}`);
  return JSON.parse(/^<mimecast-data>\n([\s\S]*)\n<\/mimecast-data>/.exec(result.text)![1]);
};
const refused = async (name: string, args: Record<string, unknown>, why: RegExp) => {
  const result = await call(name, args);
  assert.ok(result.isError, `${name} must be refused`);
  assert.match(result.text, why);
};
const last = () => stats.calls.at(-1)!;
const contoso = { customer: "C1A1" };

let server = await startServer();
try {
  // ---- inbound auth ----
  const listBody = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  assert.equal((await post(listBody)).status, 401, "request without bearer must be rejected");
  assert.equal((await post(listBody, { authorization: "Bearer wrong" })).status, 401, "wrong bearer must be rejected");
  const health = (await (await fetch(`${URL_BASE}/health`)).json()) as Record<string, unknown>;
  assert.equal(health.status, "ok");
  assert.equal(health.mimecastConfigured, true);

  // ---- older clients: classic initialize handshake ----
  const init = await post(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "legacy", version: "0" } } },
    { authorization: `Bearer ${TOKEN}` }
  );
  assert.equal(init.status, 200);
  assert.match(await init.text(), /"name":"mimecast-mcp"/);

  // ---- tool list ----
  await connect();
  const { tools } = await client.listTools();
  console.error(`tools: ${tools.length}`);
  assert.equal(tools.length, READ_COUNT + WRITE_TOOLS.length);
  for (const tool of tools) {
    assert.ok(tool.name.startsWith("mimecast_"), `${tool.name} prefix`);
    assert.ok(tool.description && tool.annotations, `${tool.name} needs description + annotations`);
    if (!["mimecast_check_connection", "mimecast_list_customers"].includes(tool.name)) {
      assert.ok(tool.inputSchema.required?.includes("customer"), `${tool.name} must require a customer`);
    }
  }
  assert.deepEqual(tools.filter(t => !t.annotations?.readOnlyHint).map(t => t.name).sort(), WRITE_TOOLS);

  // ---- customers, over two pages ----
  const listed = await data("mimecast_list_customers");
  assert.deepEqual(listed.customers.map((c: { accountCode: string }) => c.accountCode), [HOME, "C1A1", "C1A2", "C1A3", "C1A9"]);
  assert.deepEqual((await data("mimecast_check_connection", contoso)).customer, { name: "Contoso Ltd", accountCode: "C1A1", access: "confirmed" });
  assert.equal(stats.tokens, 1, "the token must be reused");

  // ---- every request goes to the customer that was named ----
  const search = await call("mimecast_search_messages", { customer: "contoso ltd", from: "a@example.com", start: "2026-01-02" });
  assert.match(search.text, /"customer":\{"name":"Contoso Ltd","accountCode":"C1A1"\}/);
  assert.equal(last().account, "C1A1");
  assert.deepEqual(last().body, {
    meta: { pagination: { pageSize: 50 } },
    data: [{ advancedTrackAndTraceOptions: { from: "a@example.com" }, start: "2026-01-02T00:00:00+0000" }]
  });
  await data("mimecast_get_held_summary", { customer: "northwind" });
  assert.equal(last().account, "C1A3");
  await data("mimecast_get_held_summary", { customer: "Our own Mimecast account" });
  assert.equal(last().account, HOME);
  await refused("mimecast_get_held_summary", { customer: "Contoso" }, /matches 2 customers/);
  await refused("mimecast_get_held_summary", { customer: "Nobody" }, /No customer matches/);
  await refused("mimecast_get_held_summary", {}, /customer/);

  // ---- email text can't close the data block; empty fields and email bodies dropped ----
  assert.equal(search.text.match(/<\/mimecast-data>/g)?.length, 1);
  assert.ok(!search.text.includes('"info"'));
  const info = await call("mimecast_get_message_info", { ...contoso, id: "m-1" });
  assert.ok(info.text.includes('"subject":"Hi"') && !info.text.includes("private words"));

  // ---- secrets stay hidden ----
  const account = (await data("mimecast_get_account", contoso)).account;
  assert.equal(account.passphrase, "[hidden]");
  assert.equal(account.supportCode, "[hidden]");
  assert.equal(account.userCount, 40);

  // ---- paging ----
  assert.equal((await data("mimecast_search_messages", { ...contoso, to: "b@contoso.com", page_token: "abc", page_size: 5 })).nextPageToken, "next-1");
  assert.deepEqual(last().body.meta, { pagination: { pageSize: 5, pageToken: "abc" } });
  const cut = await data("mimecast_list_held_messages", contoso);
  assert.match(cut._truncated, /of 60 items/);
  assert.equal(cut.data.returned, cut.data.messages.length);
  assert.equal(cut.data.nextPageToken, undefined, "the next page would skip what was cut");
  assert.equal(last().body.data[0].admin, true);

  // ---- held mail: a server error falls back to the other list, unless a filter would be lost ----
  fail.findHeld = true;
  const held = await data("mimecast_list_held_messages", { ...contoso, search_field: "from", search: "a@example.com", start: "2026-01-02" });
  assert.match(held.note, /other held mail list/);
  assert.deepEqual(held.messages, [
    { id: "h-1", fromEnv: { emailAddress: "a@example.com" }, to: [{ emailAddress: "b@contoso.com" }], heldReason: "Spam", attachments: false }
  ]);
  assert.equal(last().account, "C1A1");
  assert.deepEqual(last().body.data, [{ admin: true, searchBy: { fieldName: "sender", value: "a@example.com" }, start: "2026-01-02T00:00:00+0000" }]);
  await refused("mimecast_list_held_messages", { ...contoso, route: "inbound" }, /internal_server_error_1.*without held_group/);
  await refused("mimecast_list_held_messages", { ...contoso, page_token: "next-2" }, /HTTP 500/);
  assert.equal(last().path, "/api/gateway/find-held-messages");
  fail.findHeld = false;
  await data("mimecast_list_held_messages", { ...contoso, page_token: held.nextPageToken });
  assert.deepEqual([last().path, last().body.meta.pagination.pageToken], ["/api/gateway/get-hold-message-list", "o2"]);
  assert.match(last().body.data[0].start, /T00:00:00\+0000$/);
  await refused("mimecast_list_held_messages", { ...contoso, route: "inbound", page_token: held.nextPageToken }, /arguments the same/);

  // ---- newer paging ----
  const siem = { ...contoso, type: "process" };
  assert.equal((await data("mimecast_list_siem_events", siem)).nextPageToken, "more");
  assert.equal((await data("mimecast_list_siem_events", { ...siem, page_token: "more" })).nextPageToken, undefined);
  await data("mimecast_list_threat_events", { ...contoso, types: ["malware", "phishing"], start: "2026-01-02" });
  assert.deepEqual(last().query, { timestampRangeStartsAt: "2026-01-02T00:00:00.000Z", analysis: "malware,phishing", limit: "1000", pageSize: "50" });
  const domains = await data("mimecast_list_domains", { ...contoso, type: "pending" });
  assert.deepEqual([domains.domains[0].dnsVerificationValue, domains.nextPageToken], ["verify-me", "d2"]);
  assert.equal((await data("mimecast_list_policies", { ...contoso, type: "blocked_senders" })).returned, 1);

  // ---- bad input never reaches the API ----
  let before = stats.calls.length;
  await refused("mimecast_search_messages", contoso, /at least one/);
  await refused("mimecast_search_messages", { ...contoso, message_id: "x", from: "y" }, /on its own/);
  await refused("mimecast_list_group_members", { ...contoso, group_id: "../x" }, /ID/);
  const raw = (path: string, extra = {}) => ({ ...contoso, path, ...extra });
  await refused("mimecast_raw_request", raw("partner/v1/customers"), /isn't about one customer/);
  await refused("mimecast_raw_request", raw("api/gateway/hold-release", { data: { id: "h-1" } }), /Only endpoints that read/);
  await refused("mimecast_raw_request", raw("api/archive/get-message-part"), /content of emails/);
  await refused("mimecast_raw_request", raw("api/archive/search"), /content of emails/);
  await refused("mimecast_raw_request", raw("api/account/get-dashboard-notifications", { data: { accountCode: "C1A2" } }), /account code/);
  await refused("mimecast_raw_request", raw("api/../partner"), /path/);
  assert.equal(stats.calls.length, before);
  await data("mimecast_raw_request", raw("/api/user/get-aliases", { data: { emailAddress: "a@contoso.com" } }));
  assert.equal(last().account, "C1A1");
  await refused("mimecast_list_group_members", { ...contoso, group_id: "redirect" }, /failed/);
  await refused("mimecast_list_group_members", { ...contoso, group_id: "missing" }, /404/);

  // ---- changes: preview first, exact customer only ----
  const release = { ...contoso, id: "h-1", summary: "Invoice from a@example.com" };
  before = stats.calls.length;
  const preview = await data("mimecast_release_held_message", release);
  assert.equal(preview.done, false);
  assert.equal(preview.customer.name, "Contoso Ltd");
  assert.equal(stats.calls.length, before, "a preview must not act");
  await refused("mimecast_release_held_message", { ...release, customer: "North", confirm: true }, /exactly "North"/);
  assert.equal(stats.calls.length, before);
  assert.equal((await data("mimecast_release_held_message", { ...release, confirm: true })).done, true);
  assert.deepEqual([last().path, last().account, last().body], ["/api/gateway/hold-release", "C1A1", { data: [{ id: "h-1" }] }]);
  await refused("mimecast_release_held_message", { ...release, id: "stuck", confirm: true }, /didn't confirm/);
  await data("mimecast_add_group_members", { ...contoso, group_id: "g-1", group_name: "VIPs", emails: ["a@contoso.com"], confirm: true });
  assert.deepEqual(last().body, { groupMembers: [{ emailAddress: "a@contoso.com" }] });
  const incident = { ...contoso, search_by: "message_ids", message_ids: ["abc@example.com"], reason: "Phishing" };
  await refused("mimecast_create_remediation_incident", { ...incident, url: "https://example.com", confirm: true }, /none of the other two/);
  await data("mimecast_create_remediation_incident", { ...incident, confirm: true });
  assert.deepEqual(last().body.data, [{ searchBy: "message_ids", messageIds: ["<abc@example.com>"], reason: "Phishing" }]);

  // ---- failures inside a 200 answer are errors ----
  fail.legacyFail = true;
  await refused("mimecast_release_held_message", { ...release, confirm: true }, /err_not_found: No such message/);
  fail.legacyFail = false;

  // ---- a failed change is never repeated ----
  Object.assign(fail, { status: 503, headers: { "x-ratelimit-reset": "1000" } });
  before = stats.calls.length;
  await refused("mimecast_release_held_message", { ...release, confirm: true }, /Try again in 1 s/);
  assert.equal(stats.calls.length, before + 1);

  // ---- rate limits: a short wait is retried once, a long one reported ----
  Object.assign(fail, { status: 429, times: 1 });
  await data("mimecast_get_held_summary", contoso);
  Object.assign(fail, { times: Infinity, headers: { "x-ratelimit-reset": "29500" } });
  assert.deepEqual((await call("mimecast_get_held_summary", contoso)).structuredContent, { error_type: "rate_limited", retry_after_seconds: 30 });
  Object.assign(fail, { status: 500, headers: {}, body: `{"message":"bad ${PARTNER.secret}"}` });
  await refused("mimecast_get_held_summary", contoso, /bad \[hidden\]/);
  fail.status = 0;

  // ---- a revoked token is replaced once ----
  fail.revokeTokens = true;
  await data("mimecast_get_held_summary", contoso);
  assert.equal(stats.tokens, 2);
  await client.close();
  await stop(server);

  // ---- if Mimecast answers for another account, nothing is read ----
  for (const flag of ["whoamiIgnoresHeader", "dataIgnoresHeader"] as const) {
    fail[flag] = true;
    before = stats.calls.length;
    server = await startServer();
    await connect();
    await refused("mimecast_get_held_summary", contoso, /^Error: Stopped/);
    await refused("mimecast_release_held_message", { ...release, confirm: true }, /^Error: Stopped/);
    assert.ok(!stats.calls.slice(before).some(c => c.path.startsWith("/api/gateway/")), "nothing may be read or changed");
    await data("mimecast_get_held_summary", { customer: HOME });
    fail[flag] = false;
    await client.close();
    await stop(server);
  }

  // ---- no permission for the second check: the first one stands ----
  fail.getAccountForbidden = true;
  server = await startServer();
  await connect();
  await data("mimecast_get_held_summary", contoso);
  fail.getAccountForbidden = false;
  await client.close();
  await stop(server);

  // ---- customers with their own key: with and without a partner credential ----
  const customersFile = file("customers.json", [FABRIKAM]);
  server = await startServer({ MIMECAST_CUSTOMERS_FILE: customersFile });
  await connect();
  const both = (await data("mimecast_list_customers")).customers as { accountCode: string; access: string }[];
  assert.deepEqual(both.filter(c => c.accountCode === "C1A9").map(c => c.access), ["own-key"]);
  assert.ok(!(await call("mimecast_list_customers")).text.includes(OWN_KEY.id));
  await client.close();
  await stop(server);
  server = await startServer({ MIMECAST_CUSTOMERS_FILE: customersFile, MIMECAST_CLIENT_ID: "", MIMECAST_CLIENT_SECRET: "" });
  await connect();
  assert.equal((await data("mimecast_list_customers")).total, 1);
  await data("mimecast_get_held_summary", { customer: "Fabrikam" });
  assert.equal(last().account, "C1A9");
  await client.close();
  await stop(server);

  // ---- a key filed under the wrong customer is noticed ----
  server = await startServer({
    MIMECAST_CUSTOMERS_FILE: file("swapped.json", [{ ...FABRIKAM, name: "Northwind", accountCode: "C1A3" }]),
    MIMECAST_CLIENT_ID: "",
    MIMECAST_CLIENT_SECRET: ""
  });
  await connect();
  await refused("mimecast_get_held_summary", { customer: "Northwind" }, /Stopped/);
  await client.close();
  await stop(server);

  // ---- a wrong secret is reported without repeating it ----
  server = await startServer({ MIMECAST_CLIENT_SECRET: "wrong-secret" });
  await connect();
  const denied = await call("mimecast_check_connection");
  assert.ok(denied.isError && /401/.test(denied.text) && !denied.text.includes("wrong-secret"), denied.text);
  await client.close();
  await stop(server);

  // ---- read-only is the default and hides write tools ----
  server = await startServer({ READ_ONLY: "" });
  await connect();
  const ro = await client.listTools();
  assert.equal(ro.tools.length, READ_COUNT);
  assert.ok(ro.tools.every(t => t.annotations?.readOnlyHint), "READ_ONLY must hide write tools");
  await client.callTool({ name: "mimecast_release_held_message", arguments: { ...release, confirm: true } }).then(
    r => assert.equal(r.isError, true),
    () => undefined
  );
  assert.notEqual(last().path, "/api/gateway/hold-release", "write tools must be refused in read-only mode");
  await client.close();
  await stop(server);

  // ---- refuses to start without auth, or with settings that would leak the secret ----
  await assert.rejects(startServer({ MCP_BEARER_TOKEN: "" }), /Refusing to start/);
  await assert.rejects(startServer({ MIMECAST_BASE_URL: "https://mimecast.example.com" }), /only for a mock/);
  await assert.rejects(startServer({ MIMECAST_BASE_URL: "", MIMECAST_REGION: "mars" }), /must be one of/);
  await assert.rejects(startServer({ MIMECAST_CUSTOMERS_FILE: file("broken.json", `[{"clientSecret":"${OWN_KEY.secret}"`) }), (error: Error) => {
    assert.match(error.message, /not valid JSON/);
    assert.ok(!error.message.includes(OWN_KEY.secret));
    return true;
  });
  await assert.rejects(startServer({ MIMECAST_CUSTOMERS_FILE: file("partial.json", [{ name: "X" }]) }), /entry 1 has no/);

  console.error("Smoke test passed");
} finally {
  await stop(server);
  mock.close();
  rmSync(dir, { recursive: true, force: true });
}
