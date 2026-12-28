// SPDX-License-Identifier: Apache-2.0
// The caller supplies a single authority-checked snapshot and a model result
// for that snapshot. Never splice text or bypass the normal delivery budget.
export function compareRecall(index, request, model) {
  const search = extra => index.search({ ...request, profile: true, ...extra })
  const native = search({ semantic: [], semanticOnly: false })
  if (!model || model.head !== request.head || model.error || native.withheld || native.ambiguity) {
    return { native, fallback: native.withheld || native.ambiguity || model?.error || 'model_unavailable_or_stale' }
  }
  const semantic = model.abstain ? [] : model.ranked
  const fusion = search({ semantic, semanticOnly: true })
  const supplement = fusion.refs.length ? fusion : native
  const rerank = search({ semantic, semanticOnly: false })
  return { native, fusion, supplement, rerank, supplemented: !fusion.refs.length }
}
