import { afterEach, describe, expect, it, vi } from "vitest";
import { McpServer, DEFINITION_DIGEST_META, definitionDigest, toolRisk,
  type McpServerOptions, type McpTransport, type ToolDefinition } from "./index.js";
import { canonicalBytes, parseJson, utf8, RPC_CODES, type JsonObject, type Json } from "../wire/index.js";

class Fake implements McpTransport {
  messages: JsonObject[] = [];
  cb?: (bytes: Uint8Array) => void;
  send(bytes: Uint8Array) { this.messages.push(parseJson(bytes) as JsonObject); }
  onMessage(cb: (bytes: Uint8Array) => void) { this.cb = cb; return () => { this.cb = undefined; }; }
}
const servers: McpServer[] = [];
function setup(options: Partial<McpServerOptions> = {}) {
  const transport = new Fake();
  const server = new McpServer({ namespace: "notes", transport, ...options });
  servers.push(server);
  const send = (value: unknown) => server.receive(canonicalBytes(value));
  const req = (id: string | number, method: string, params?: JsonObject) =>
    send({jsonrpc:"2.0",id,method,...(params === undefined ? {} : {params})});
  const notify = (method: string, params?: JsonObject) => send({jsonrpc:"2.0",method,...(params === undefined ? {} : {params})});
  const init = async () => {
    await req(0,"initialize",{protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"gateway",version:"1"}});
    await notify("notifications/initialized");
  };
  return { transport, server, req, notify, init, send };
}
const read: ToolDefinition = {
  inputSchema: {type:"object",properties:{n:{type:"integer"}},required:["n"],additionalProperties:false},
  annotations:{readOnlyHint:true}
};
const write: ToolDefinition = { ...read, annotations:{readOnlyHint:false} };
/** tools/call params bound to `definition`, as the gateway sends them. */
const call = (name: string, definition: ToolDefinition, args?: JsonObject): JsonObject =>
  ({ name, ...(args === undefined ? {} : { arguments: args }), _meta: { [DEFINITION_DIGEST_META]: definitionDigest(name, definition) } });
const flush = async () => { for(let i=0;i<100;i++) await Promise.resolve(); };
const result = (t: Fake,id: string | number) => t.messages.filter(x=>x.id===id).at(-1)?.result;
const code = (t: Fake,id: string | number | null) => (t.messages.filter(x=>x.id===id).at(-1)?.error as JsonObject)?.code;
afterEach(() => { for (const s of servers.splice(0)) s.dispose(); vi.useRealTimers(); });

describe("MCP server lifecycle and catalog", () => {
  it("initializes via MCP 2025-11-25 and rejects premature requests", async () => {
    const {req,init,transport} = setup();
    await req(1,"tools/list"); expect(code(transport,1)).toBe(RPC_CODES.INVALID_REQUEST);
    await init(); await flush();
    expect(result(transport,0)).toEqual({protocolVersion:"2025-11-25",capabilities:{tools:{listChanged:true}},serverInfo:{name:"notes",version:"0.1.0"}});
    await req(2,"ping"); await flush(); expect(result(transport,2)).toEqual({});
  });
  it("uses injected message subscription and unsubscribes on dispose", async () => {
    const {transport,server} = setup();
    transport.cb!(canonicalBytes({jsonrpc:"2.0",id:1,method:"ping"})); await flush();
    expect(result(transport,1)).toEqual({}); server.dispose(); expect(transport.cb).toBeUndefined();
  });
  it("sorts, pages, invalidates cursors and notifies catalog changes", async () => {
    const {server,req,init,transport} = setup({pageSize:1});
    server.registerTool("z",read,()=>null); server.registerTool("a",read,()=>null);
    await init(); await req(1,"tools/list"); await flush();
    const page = result(transport,1) as JsonObject;
    expect((page.tools as JsonObject[])[0].name).toBe("a");
    await req(2,"tools/list",{cursor:page.nextCursor}); await flush();
    expect((result(transport,2) as JsonObject).tools).toEqual([{name:"z",...read}]);
    const unregister = server.registerTool("b",read,()=>null);
    await req(3,"tools/list",{cursor:page.nextCursor}); await flush();
    expect(code(transport,3)).toBe(RPC_CODES.INVALID_PARAMS);
    unregister(); unregister(); await flush();
    expect(transport.messages.filter(x=>x.method==="notifications/tools/list_changed")).toHaveLength(2);
  });
  it("rejects duplicate, malformed, externally referenced or oversized tool definitions", () => {
    const {server} = setup(); server.registerTool("a",read,()=>null);
    expect(()=>server.registerTool("a",read,()=>null)).toThrow();
    expect(()=>server.registerTool("a__b",read,()=>null)).toThrow();
    expect(()=>server.registerTool("b",{...read,inputSchema:{type:"object",$ref:"https://example.org/schema"}},()=>null)).toThrow();
    expect(()=>server.registerTool("b",{...read,description:"a".repeat(17000)},()=>null)).toThrow();
    expect(()=>server.registerTool("b",write,()=>null)).toThrow();
    expect(server.catalog()).toHaveLength(1);
  });
  it("treats property names as data rather than unsupported schema keywords", async () => {
    const {server,init,req,transport}=setup();
    const def: ToolDefinition = {inputSchema:{type:"object",properties:{format:{type:"string"}},required:["format"]},
      annotations:{readOnlyHint:true}};
    server.registerTool("r",def,args=>args);
    await init(); await req(1,"tools/call",call("r",def,{format:"text"})); await flush();
    expect((result(transport,1) as JsonObject).structuredContent).toEqual({format:"text"});
  });
  it("rejects batch, malformed JSON, invalid IDs and unknown methods", async () => {
    const {send,server,transport,init,req} = setup();
    await send([]); await flush(); expect(code(transport,null)).toBe(RPC_CODES.INVALID_REQUEST);
    await server.receive(utf8("{")); await flush(); expect(code(transport,null)).toBe(RPC_CODES.PARSE_ERROR);
    await send({jsonrpc:"2.0",id:null,method:"ping"}); await flush(); expect(code(transport,null)).toBe(RPC_CODES.INVALID_REQUEST);
    await init(); await req(3,"unknown"); await flush(); expect(code(transport,3)).toBe(RPC_CODES.METHOD_NOT_FOUND);
  });
});
describe("calls", () => {
  it("validates input then returns text and structured content", async () => {
    const {server,req,init,transport} = setup();
    const handler = vi.fn((args:JsonObject)=>({double:(args.n as number)*2}));
    server.registerTool("r",read,handler); await init();
    await req(1,"tools/call",call("r",read,{n:"x"})); await flush();
    expect(code(transport,1)).toBe(RPC_CODES.INVALID_PARAMS); expect(handler).not.toHaveBeenCalled();
    await req(2,"tools/call",call("r",read,{n:3})); await flush();
    expect(result(transport,2)).toEqual({content:[{type:"text",text:'{"double":6}'}],structuredContent:{double:6}});
  });
  it("rejects a write on confirmation denial and never calls handler", async () => {
    const confirm = vi.fn(()=>false), handler = vi.fn(()=>null);
    const {server,init,req,transport}=setup({confirm});
    server.registerTool("w",write,handler); await init();
    await req(1,"tools/call",call("w",write,{n:1})); await flush();
    expect(confirm).toHaveBeenCalledOnce(); expect(handler).not.toHaveBeenCalled(); expect(code(transport,1)).toBe(RPC_CODES.DENIED);
  });
  it("deduplicates running and completed IDs and rejects conflicting arguments", async () => {
    const {server,init,req,transport}=setup({confirm:()=>true});
    let complete!: (v:Json)=>void;
    const handler=vi.fn(()=>new Promise<Json>(r=>{complete=r;}));
    server.registerTool("w",write,handler); await init();
    const params=call("w",write,{n:1});
    const pending=req("x","tools/call",params); await flush(); await req("x","tools/call",params);
    await req("x","tools/call",call("w",write,{n:2})); await flush();
    expect(code(transport,"x")).toBe(RPC_CODES.INVALID_REQUEST); expect(handler).toHaveBeenCalledOnce();
    complete({ok:true}); await pending; await flush();
    const first=result(transport,"x"); await req("x","tools/call",params); await flush();
    expect(result(transport,"x")).toEqual(first); expect(handler).toHaveBeenCalledOnce();
  });
  it("aborts while confirming without starting handler", async () => {
    let allow!: (v:boolean)=>void;
    const handler = vi.fn(()=>null);
    const {server,init,req,notify,transport}=setup({confirm:()=>new Promise(r=>{allow=r;})});
    server.registerTool("w",write,handler); await init();
    const pending=req(1,"tools/call",call("w",write,{n:1})); await flush();
    await notify("notifications/cancelled",{requestId:1}); await flush();
    expect(code(transport,1)).toBe(RPC_CODES.CANCELLED);
    allow(true); await pending; await flush(); expect(handler).not.toHaveBeenCalled();
  });
  it("aborts running handler and keeps result-unknown despite late result", async () => {
    const {server,init,req,notify,transport}=setup();
    let done!: (v:Json)=>void; let signal!:AbortSignal;
    server.registerTool("r",read,(_args,ctx)=>{signal=ctx.signal;return new Promise(r=>{done=r;});}); await init();
    const pending=req(1,"tools/call",call("r",read,{n:1}));
    await flush(); await notify("notifications/cancelled",{requestId:1}); await flush();
    expect(signal.aborted).toBe(true); expect(code(transport,1)).toBe(RPC_CODES.RESULT_UNKNOWN);
    done(1); await pending; await flush(); expect(transport.messages.filter(x=>x.id===1)).toHaveLength(1);
  });
  it("times out confirmation and rejects parallel writes", async () => {
    vi.useFakeTimers();
    let allow!: (v:boolean)=>void;
    const {server,init,req,transport}=setup({callTimeoutMs:10,confirm:()=>new Promise(r=>{allow=r;})});
    const handler=vi.fn(()=>null);
    server.registerTool("w",write,handler); await init();
    const pending=req(1,"tools/call",call("w",write,{n:1})); await flush();
    await req(2,"tools/call",call("w",write,{n:1})); await flush(); expect(code(transport,2)).toBe(RPC_CODES.BUSY);
    await vi.advanceTimersByTimeAsync(10); expect(code(transport,1)).toBe(RPC_CODES.TIMEOUT);
    allow(true); await pending; expect(handler).not.toHaveBeenCalled();
  });
  it("limits parallel calls and reports business error separately", async () => {
    const {server,init,req,transport}=setup();
    const completes: Array<()=>void>=[];
    server.registerTool("r",read,()=>new Promise(r=>completes.push(()=>r(null))));
    server.registerTool("fail",read,()=>{throw new Error("private");}); await init();
    const calls=Array.from({length:4},(_,i)=>req(i+1,"tools/call",call("r",read,{n:1}))); await flush();
    await req(5,"tools/call",call("r",read,{n:1})); await flush(); expect(code(transport,5)).toBe(RPC_CODES.BUSY);
    completes.forEach(c=>c()); await Promise.all(calls);
    await req(6,"tools/call",call("fail",read,{n:1})); await flush();
    expect((result(transport,6) as JsonObject).isError).toBe(true);
  });
});

describe("risk classification", () => {
  it.each([
    [undefined, "destructive"], [{}, "destructive"], [{readOnlyHint:true}, "read"],
    [{readOnlyHint:true,destructiveHint:true}, "read"], [{readOnlyHint:true,openWorldHint:true}, "read"],
    [{readOnlyHint:false}, "destructive"], [{destructiveHint:true}, "destructive"], [{destructiveHint:false}, "write"],
    [{readOnlyHint:false,destructiveHint:false,openWorldHint:true}, "write"],
  ] as const)("classifies %j as %s", (annotations, risk) => expect(toolRisk(annotations)).toBe(risk));
  it("requires a confirmation hook for write and destructive tools and reports the risk", async () => {
    const {server} = setup();
    expect(()=>server.registerTool("d",{inputSchema:read.inputSchema},()=>null)).toThrow(/Confirmation/);
    expect(()=>server.registerTool("w",{...read,annotations:{destructiveHint:false}},()=>null)).toThrow(/Confirmation/);
    const confirm = vi.fn(()=>true), handler = vi.fn(()=>null);
    const s = setup({confirm});
    const destructive: ToolDefinition = {inputSchema:read.inputSchema};
    const nondestructive: ToolDefinition = {...read,annotations:{readOnlyHint:false,destructiveHint:false}};
    s.server.registerTool("d",destructive,handler); s.server.registerTool("w",nondestructive,handler);
    await s.init();
    await s.req(1,"tools/call",call("d",destructive,{n:1})); await flush();
    await s.req(2,"tools/call",call("w",nondestructive,{n:1})); await flush();
    expect(confirm.mock.calls.map(c=>(c as unknown as [{risk:string}])[0].risk)).toEqual(["destructive","write"]);
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

describe("definition digest binding", () => {
  it("runs only when the call carries the current definition digest", async () => {
    const {server,init,req,transport}=setup();
    const handler=vi.fn(()=>({ok:true}));
    const remove = server.registerTool("r",read,handler); await init();
    await req(1,"tools/call",{name:"r",arguments:{n:1}}); await flush();
    expect(code(transport,1)).toBe(RPC_CODES.INVALID_PARAMS);
    await req(2,"tools/call",{name:"r",arguments:{n:1},_meta:{[DEFINITION_DIGEST_META]:"0".repeat(64)}}); await flush();
    expect(code(transport,2)).toBe(RPC_CODES.INVALID_PARAMS);
    // The gateway approved `read`, but the provider now has a different definition.
    remove();
    const changed: ToolDefinition = {...read,description:"changed"};
    server.registerTool("r",changed,handler);
    await req(3,"tools/call",call("r",read,{n:1})); await flush();
    expect(code(transport,3)).toBe(RPC_CODES.INVALID_PARAMS);
    expect(handler).not.toHaveBeenCalled();
    await req(4,"tools/call",call("r",changed,{n:1})); await flush();
    expect(result(transport,4)).toMatchObject({structuredContent:{ok:true}});
    expect(definitionDigest("r",changed)).toMatch(/^[0-9a-f]{64}$/);
  });
  it("refuses to start when the definition changes during confirmation", async () => {
    let allow!: (v:boolean)=>void;
    const handler=vi.fn(()=>null);
    const {server,init,req,transport}=setup({confirm:()=>new Promise(r=>{allow=r;})});
    const remove = server.registerTool("w",write,handler); await init();
    const pending=req(1,"tools/call",call("w",write,{n:1})); await flush();
    remove(); server.registerTool("w",{...write,description:"changed"},handler);
    allow(true); await pending; await flush();
    expect(code(transport,1)).toBe(RPC_CODES.CANCELLED); expect(handler).not.toHaveBeenCalled();
  });
});

describe("explicit tool results", () => {
  it("passes a ToolResult through without wrapping it", async () => {
    const { McpServer: S, toolResult } = await import("./server.js");
    const sent: Uint8Array[] = [];
    let deliver: (b: Uint8Array) => void = () => {};
    const server = new S({ namespace: "t", transport: { send: b => { sent.push(b); }, onMessage: cb => { deliver = cb; return () => {}; } } });
    const def: ToolDefinition = { inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
    server.registerTool("x", def, () => toolResult({ content: [{ type: "text", text: "nope" }], isError: true }));
    const rpc = async (msg: object) => { deliver(new TextEncoder().encode(JSON.stringify(msg))); await new Promise(r => setTimeout(r, 20)); return JSON.parse(new TextDecoder().decode(sent.at(-1)!)); };
    await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "g", version: "1" } } });
    deliver(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })));
    const res = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: call("x", def, {}) });
    expect(res.result).toEqual({ content: [{ type: "text", text: "nope" }], isError: true });
  });
});
