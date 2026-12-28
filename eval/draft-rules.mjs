// SPDX-License-Identifier: Apache-2.0
import { recallPool } from '../engine/recall.mjs'
import { draftSuggestions } from '../policies/advice.mjs'

// Isolated FTS5 comparator only. A model outage must not be scored as
// successful advice or silently switch a production draft to this route.
export function draftMatches(pool, query) {
  const { rules } = recallPool(pool, query)
  return draftSuggestions(pool, query, rules.slice(0, 3).map(hit => hit.ref))
}
