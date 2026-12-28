// SPDX-License-Identifier: Apache-2.0
// Build-time overlay on the pinned, unbundled resident reader. A batch can
// share the root-bound view already used to resolve work and minutes. The
// caller must recheck its source proof before and after the batch.
import { createHash } from 'node:crypto'

const knowledgeCore = 'a502eca84acdb36836f0d54ba12feb0287a118dc6b14cb10674a3973f42eb8f3'

export function readerAuthority(source) {
  if (createHash('sha256').update(source).digest('hex') !== knowledgeCore)
    throw Error('unverified knowledge body reader')

  // Keep the user store separate. Resolve the library through the same
  // authority check as listKnowledgeMetadata, then run the original scan,
  // per-card freshness, duplicate, link and body validations.
  const batch = 'export async function readKnowledgeBodies(workspaceRoot, ids, options) {'
  const reader = '        return results;\n    });\n}\n' +
    'async function withKnowledgeBodyReader(workspaceRoot, options, operation) {'
  const scan = '    const scan = await scanKnowledgeStore(workspaceRoot, options, false, "metadata-only");\n' +
    '    const backend = storeBackendFor(scan.storeRoot, options);\n' +
    '    const disclosure = trailingDisclosure(scan);\n' +
    '    return operation((id)=>crestBodyAnswer(scan, id, options, backend, scan.workspace, disclosure));'
  for (const anchor of [batch, reader, scan]) {
    if (source.split(anchor).length !== 2) throw Error('knowledge body reader shape changed')
  }
  return source
    .replace(batch, batch.replace('options)', 'options, authority)'))
    .replace(reader, reader.replace('});', '}, authority);').replace('operation)', 'operation, authority)'))
    .replace(scan, scan.replace('await scanKnowledgeStore(workspaceRoot, options, false, "metadata-only")',
      'await scanKnowledgeStoreAt(await knowledgeStorePlace(workspaceRoot, authority), options, false, "metadata-only", false, false)'))
}
