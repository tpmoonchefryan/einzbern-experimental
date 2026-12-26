import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Inlined into the bundled hook as well. Only explicit, owner-private
// consent is effective. Neither a pre-existing database nor diagnostics opt in.
export function consent(directory) {
  try {
    const fs = process.getBuiltinModule('node:fs')
    const path = process.getBuiltinModule('node:path')
    const root = directory ?? path.join(process.getBuiltinModule('node:os').homedir(), '.local/share/emx')
    const file = path.join(root, 'telemetry.json')
    const dir = fs.lstatSync(root)
    const st = fs.lstatSync(file)
    if (!dir.isDirectory() || !st.isFile() || st.nlink !== 1 || st.size > 512 ||
        dir.uid !== process.getuid() || st.uid !== process.getuid() || ((dir.mode | st.mode) & 0o077) !== 0) return null
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (value.version === 1 && value.enabled === true &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value.generation)) {
      return value.generation
    }
  } catch { /* Missing, inaccessible, malformed and older settings all mean off. */ }
  return null
}

export function setTelemetry(directory, enabled) {
  if (typeof enabled !== 'boolean') throw Error('invalid_telemetry_setting')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const st = lstatSync(directory)
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077)) throw Error('unsafe_settings_directory')
  const path = join(directory, 'telemetry.json')
  const id = randomUUID()
  const file = path + '.' + id
  const value = { version: 1, enabled, ...(enabled ? { generation: id } : {}) }
  writeFileSync(file, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 })
  renameSync(file, path)
  if (consent(directory) !== (enabled ? id : null)) throw Error('telemetry_setting_changed')
  return enabled
}
