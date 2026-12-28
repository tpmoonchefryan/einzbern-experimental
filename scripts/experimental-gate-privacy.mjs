// SPDX-License-Identifier: Apache-2.0
import { scanPrivacyEntries } from '../.baselines/einzbern/scripts/lib/privacy.mjs'
import { names, owner, sha } from './signing/statement.mjs'

// The pinned stable scanner treats Experimental's own public repository
// metadata and synthetic addresses as private. Bind each reviewed occurrence
// to SHA-256(relative path + NUL + exact line), once. A move, edit or second
// occurrence is inspected normally. Never exempt a whole file or hostname.
const publicMetadata = [
  'fdf18b24dfca9b80d21c75bdd9905cf2dabf540367371dd23dcbe481cd71fbe5', // official-signing.yml
  'a7bffc7cf2ad4414cf2e4f044671eec1ff2af0588935aea9c8198ed900ced0cd',
  '2425c25fc6e221be642d1ff22d427bbd673731b410398ba3c8048ef3ee55e578', // NOTICE
  'a3030db2b52a241fff04060f1f92be885e097b6e78dfb899402a5528a7dfa0cc', // README
  '70a7f673f1a2b49d334977da0b34e68307e7abba21181f07bd0c565280b7504b',
  'a76353900a0e1fec254422c9d5224e6e3836f97bfe32dec55fa2a6199a8c9b7d',
  'd3c85b68d4f955b3ee594cc10bb902c209ff6e05c82d0a431e3fbc1f9d03f9a9',
  'c67e47f911748adbb4d5aa31eb8a892815f92fb72a05a71ca37c122338690100',
  'c5a02fab46af12232923ab9ab0eb6323694eefdda2513c39b10c01a18443dc2f', // distribution README
  'aa58a6ef5618c678a54d6bdf555c262917c8a19e16c480cf2be886729c41156d',
  '5f02da0dcd44fe334cf9d9e68feb8c7a75945968a89a08b68727b5c35c348828',
  'c16770a177242265b8d1f004ceb03979b61c77cb3f0eeaf747bb63307ffdda9c',
  'a99abd31d8af756256d0bf6cb75b7780102228fe1244c7185de690b764cbeda9',
  '44857e839e1b9ab3b550adde1ea9ca088c3d3c139437e2f68209ca1a6d8710e7', // distribution CI
  '869ed40b027e759d3de9c506f1d1ef261a33324bd01d0211e1aa218472110352',
  '203b2a1690384094dac55e9ee062fe11dd9b750eeace9607bcb86261638a4f98', // model attribution
  'c3654a07aa74f304227da014463ae8fb2c7aa6266617df3f0514791214162f6e', // release URL
  '025dbece3bb28201f5d5754b7efd3a5b38a96ff316f228bb4f2092a64287de81', // package
  'bed0e711a0537bd629b60965512ba2177e20a06bf3b96d3638d19532fb2be012', // model URL
  '97105c997e0428be04a7b7b8f9c4f00ab9a9e26bfd0a6b29146cc95e9c12f75b', // helper source
  'e670407051587e54dbf1ec09117b18117455d1c0422bdba7b32fd890a0b6c3c9',
  'c9228bc6ec796a17eb8edaf3e052c35c424c75e34141c765c125ba3576b5197e', // signing statement
  '39a873296f60b02346363a4c7ac5f6975298c1dee0cb4c865309c9613c5bd5cb', // Skill references
  '888c961fca27dbd6a173418c345655c696234fa9716c715a595d1af60f51877c',
  '8c50d0aacf2ad8f5e0f4f76760077ebea86ca971fa94a24f9c18ff2033852249', // installer
  'e2196b90acf18a074d7a8387f9832427da3f399815de9f915a3d9b2f343e75bb', // provenance
  'e958195411840740d59d75036733706a95ec1de1d0115ec19d56218f0a0a5522', // upstream lock
  'ef5a57279db6f1a6893e61cd60aecbec35dbc75e3812123785b731bda001013a',
]
const fixtures = [
  '66d40a57c4866aa3dc3794bbeb034b8bc00f0de282ce8a1a2f29488269e47c2a', // gate-scope-fixtures
  '3c00840ed3eb545b0e03116afc4f906ab7a7d58048ae426c39a9854631f164dd', // gate-pipeline
  '2cadb24f73488f7ad23d2d961d9e63996805a39ed7108a03dd734c5268600915', // gate-scope
  'f8bc4f06ca387116b1f3d220f3293ea4b11cf0e251775939f6cf6bc5bf519117', // gate-scope-worktrees
  'f28fa127e4ceaeb4d94343af32661cd4851084c42a6c82fe4c2a0733d82a3e31', // round2 redaction
]

export function inspectPrivacy(sources) {
  const reviewed = new Set([...publicMetadata, ...fixtures])
  const entries = []
  for (const [label, text] of sources) {
    entries.push({ label, kind: 'filename', content: label })
    const content = text.split('\n').map(line => reviewed.delete(sha(label + '\0' + line)) ? '' : line).join('\n')
    entries.push({ label, kind: 'source', content })
  }
  return { entries: entries.length, classified: publicMetadata.length + fixtures.length - reviewed.size,
    findings: scanPrivacyEntries(entries, { owner, repositories: names }) }
}
