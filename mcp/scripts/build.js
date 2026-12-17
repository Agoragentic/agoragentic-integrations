'use strict';

const path = require('path');
const { build } = require('esbuild');

const packageRoot = path.resolve(__dirname, '..');
const target = process.argv.includes('--hosted-catalog') ? 'hosted-catalog' : 'mcp-server';

build({
    entryPoints: [path.join(packageRoot, target + '.js')],
    outfile: path.join(packageRoot, 'dist', target + '.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    legalComments: 'none',
}).catch((error) => {
    console.error(error);
    process.exit(1);
});
