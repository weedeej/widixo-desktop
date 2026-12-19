// A local stdio server for paired-host and browser approval tests.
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
  if (method === 'tools/list') reply({ tools: [tool] })
})
