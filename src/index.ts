// Library entry: embed the RegistryHound MCP server in your own process.
export { loadSettings, VERSION, type Settings } from './config.js';
export { RegistryHoundMcp, PROTOCOL_VERSIONS, type RpcMessage } from './server.js';
export { buildTools, loadSpec, marketsFrom, operations, paidResult, type Tool, type ToolResult } from './tools.js';
export { call, decodeB64Json, type CallResult } from './http.js';
export { runStdio, startHttp, type HttpOptions } from './transports.js';
