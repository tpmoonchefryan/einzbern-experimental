// SPDX-License-Identifier: Apache-2.0
// Reuse the verified CLI's reference syntax and output boundary without
// evaluating its write commands in a short-lived read-only process.
import { createHash } from 'node:crypto'
import { entityReferences } from './reference-reader.mjs'

const cli = '1b1724672d9f82c73fd3aff0dbac5e4278b800310f6d81b38c10e17119608fab'

export function referenceGuards(source) {
  if (createHash('sha256').update(source).digest('hex') !== cli)
    throw Error('unverified reference CLI')
  const section = (start, end) => {
    const from = source.indexOf(start)
    const to = source.indexOf(end, from)
    if (from < 0 || to < from || source.lastIndexOf(start) !== from)
      throw Error('reference CLI shape changed')
    return source.slice(from, to)
  }
  const refs = section('function listValue(value) {', 'async function readRecallReferences(')
  const entry = section('    {\n        name: "recall-read",', '    {\n        name: "recover",')
  const guard = section('export const AUTHORITY_OUTPUT_FIELDS =', 'function doctorNextStep(')
  return [
    '// SPDX-License-Identifier: Apache-2.0',
    'import { fail } from "../emx/.baselines/einzbern/dist/build/packages/cli/src/cli-args.js";',
    'import { assertProtocolId } from "../emx/.baselines/einzbern/dist/build/packages/protocol/src/index.js";',
    entityReferences(refs),
    'export { listValue, recallReadReference };',
    'const COMMAND_CATALOG = [',
    entry,
    '];',
    guard,
  ].join('\n')
}
