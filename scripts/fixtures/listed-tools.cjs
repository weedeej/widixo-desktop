// A local stdio server for tool discovery, paired-host and browser approval tests.
const { createInterface } = require('node:readline')
const tool = { name: 'list_assets', description: 'List assets', inputSchema: { type: 'object' } }
createInterface({ input: process.stdin }).on('line', (line) => {
  const { method, id, params } = JSON.parse(line)
  if (id === undefined) return
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
  if (method === 'initialize')
    reply({
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'mock', version: '1' },
    })
  if (method === 'tools/list') {
    const tools =
      process.argv[2] === '--tools'
        ? JSON.parse(require('node:fs').readFileSync(process.argv[3], 'utf8'))
        : [tool]
    reply({ tools })
  }
  if (method === 'tools/call') reply({ content: [{ type: 'text', text: params.name }] })
})
