import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { runId, verifyFiles } from '../runtime/antigravity.mjs'
import { parseLines, requireValue, ReplayError } from '../runtime/contract.mjs'

const arms = ['A', 'B', 'C', 'D']
const pairs = [['B','A'], ['C','A'], ['D','B'], ['D','C'], ['D','A']]

function paired(data, key) {
  const scored = data.filter(row => arms.every(arm => Number.isFinite(row.arms[arm]?.eval?.[key])))
  const changes = {}
  for (const [left, right] of pairs) {
    const diff = scored.map(row => row.arms[left].eval[key] - row.arms[right].eval[key])
    changes[left + '-' + right] = {
      delta: diff.length ? diff.reduce((sum, value) => sum + value, 0) / diff.length : null,
      gains: diff.filter(value => value > 0).length, losses: diff.filter(value => value < 0).length,
    }
  }
  return { metric: key, n: scored.length, excluded: data.length - scored.length, changes }
}

function checkMain(configs, rows, slot) {
  const group = Object.fromEntries(arms.map(arm => [arm, configs.find(c => c.slot === slot && c.teacher_arm === arm)]))
  const conditions = arms.map(arm => {
    const cfg = group[arm]
    requireValue(cfg && cfg.run_id === runId, 'missing_arm')
    const { training } = cfg
    requireValue((training.lambda_qwen4 > 0) === ['C','D'].includes(arm) &&
      (training.lambda_reranker > 0) === ['B','D'].includes(arm), 'teacher_mismatch')
    return [cfg.base_model_id, cfg.base_model_revision, cfg.lora_r, cfg.lora_alpha, cfg.target_modules, cfg.input_template,
      training.seed, training.total_steps, training.batch_size, training.lr, training.train_sha256,
      training.dev_sha256, training.test_sha256]
  })
  const cacheMatch = (left, right, key) => Boolean(group[left].training[key]) &&
    group[left].training[key] === group[right].training[key]
  const data = rows.filter(row => row.data_source === 'real' && row.slot === slot)
  requireValue(data.length && new Set(data.map(row => row.trace_id)).size === data.length &&
    data.every(row => arms.every(arm => row.arms[arm]?.eval?.trace_id === row.trace_id)), 'incomplete_pairs')
  return {
    conditions_match: conditions.every(condition => JSON.stringify(condition) === JSON.stringify(conditions[0])),
    semantic_cache_match: cacheMatch('C','D','qwen4_cache_sha256'),
    ranking_cache_match: cacheMatch('B','D','reranker_cache_sha256'),
    best_steps: arms.map(arm => group[arm].training.best_step),
    paired: paired(data, slot === 'R' ? 'mrr' : 'top3_cov'),
  }
}

async function main() {
  const { values } = parseArgs({ options: { run: { type: 'string' } } })
  const root = values.run ?? process.env.EMX_RUN
  requireValue(root, 'missing_run')
  const read = file => readFileSync(join(root, file), 'utf8')
  const paths = ['manifest.json', 'metrics/teacher-ablation.json', 'metrics/teacher-pairs.jsonl',
    'metrics/teacher-disagreements.jsonl']
  for (const slot of ['R','W']) {
    for (const arm of arms) {
      for (const file of ['bundle_config.json', 'adapter_model.safetensors', 'task_heads.pt']) {
        paths.push('bundles/' + slot + '/' + arm + '/' + file)
      }
    }
  }
  await verifyFiles(root, paths)
  const manifest = JSON.parse(read('manifest.json'))
  requireValue(manifest.run_id === runId, 'wrong_parent')
  const configs = paths.filter(path => path.endsWith('/bundle_config.json')).map(path => JSON.parse(read(path)))
  const rows = parseLines(read('metrics/teacher-pairs.jsonl'))
  const inventory = manifest.bundles.map(item => {
    requireValue(item.run_id === runId && item.rel_path && item.slot, 'incomplete_bundle')
    return { run_id: item.run_id, bundle_id: item.bundle_id, slot: item.slot,
      teacher_arm: arms.includes(item.teacher_arm) ? item.teacher_arm : 'unknown',
      source: item.rel_path, revision: item.base_model_revision, doc_encoder: item.compatible_doc_encoder_id,
      status: item.bundle_id ? 'listed_only' : 'missing_bundle_id' }
  })
  console.log(JSON.stringify({ inventory, pair_rows: rows.length, R: checkMain(configs, rows, 'R'),
    W: checkMain(configs, rows, 'W'), relation_metrics: 'pending_retest' }, null, 2))
}

main().catch(error => {
  console.error(error instanceof ReplayError ? error.message : error.code ?? 'catalog_failed')
  process.exitCode = 1
})
