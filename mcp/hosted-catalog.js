'use strict';

// Standalone, offline reference for schema inspectors. Do not import the
// relay, use its credentials, or open any connection to the hosted service.
const { ProtocolError, ProtocolErrorCode, Server } = require('@modelcontextprotocol/server');
const { serveStdio, StdioServerTransport } = require('@modelcontextprotocol/server/stdio');
const { version } = require('./package.json');

const protocol = '2026-07-28';
const notice = 'Hosted reference only. This catalog cannot execute tools or accept credentials.';
// Keep the reviewed wire contract intact. Only the offline descriptions differ.
const guidance = require('./hosted-guidance.json');
const pause = 'Paid execution is paused. Do not fund, sign or retry payments.';
const tools = require('./hosted-catalog.json').map((tool) => {
    if (!Object.hasOwn(guidance, tool.name) || !guidance[tool.name].trim()) {
        throw new Error('Missing hosted catalog guidance for ' + tool.name);
    }
    const warning = tool.description.startsWith(pause) ? pause + ' ' : '';
    // These two hosted POSTs have effects that the offline adapter cannot perform.
    const boundary = tool.name === 'agoragentic_register' || tool.name === 'agoragentic_x402_test'
        ? 'Only the hosted endpoint performs this POST. The offline adapter refuses calls and accepts no credentials.'
        : notice;
    return { ...tool, description: warning + guidance[tool.name] + ' ' + boundary };
});

function catalogServer() {
    const server = new Server(
        { name: 'agoragentic-hosted-catalog', version },
        {
            capabilities: { tools: {} },
            instructions: notice
                + ' Public discovery needs no key. Use secure bearer authentication only on protected hosted requests.'
                + ' Compare marketplace listings, browse x402 services or inspect local third-party metadata.'
                + ' For receipts, distinguish edge lookup, Interchange integrity and Base USDC settlement.'
                + ' Paid execution is paused. Account administration and listing management are outside this catalog.',
        },
    );

    function respond(result) {
        return async (request, context) => {
            if (server.getNegotiatedProtocolVersion() === protocol) {
                const meta = context?.mcpReq?.envelope ?? request.params?._meta;
                const caps = meta?.['io.modelcontextprotocol/clientCapabilities'];
                if (meta?.['io.modelcontextprotocol/protocolVersion'] !== protocol
                    || !caps || typeof caps !== 'object' || Array.isArray(caps)) {
                    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Missing or invalid stateless request metadata');
                }
            }
            return result;
        };
    }

    server.setRequestHandler('tools/list', respond({ tools }));
    server.setRequestHandler('tools/call', respond({
        isError: true,
        content: [{ type: 'text', text: notice }],
    }));
    return server;
}

if (require.main === module) {
    if (process.argv.length !== 2) {
        console.error('The hosted catalog accepts no arguments.');
        process.exit(2);
    }
    serveStdio(catalogServer, {
        legacy: 'serve',
        maxSubscriptions: 0,
        transport: new StdioServerTransport(undefined, undefined, { maxBufferSize: 4 * 1024 * 1024 }),
        onerror: () => console.error('Unable to process catalog request.'),
    });
}
