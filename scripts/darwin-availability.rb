
# SPDX-License-Identifier: Apache-2.0
# Single-use Darwin availability probe. Never open the requested files.
require 'fiddle'
lib = Fiddle::Handle::DEFAULT
int = Fiddle::TYPE_INT
ptr = Fiddle::TYPE_VOIDP
size = Fiddle::TYPE_SIZE_T
policy = Fiddle::Function.new(lib['setiopolicy_np'], [int, int, int], int)
# VFS_MATERIALIZE_DATALESS_FILES, PROCESS, OFF, matching the JXA helper.
exit 1 unless policy.call(3, 0, 1).zero?
probe = Fiddle::Function.new(lib['getattrlist'], [ptr, ptr, ptr, size, size], int)
require 'json'
raw = STDIN.binmode.read(131073)
exit 1 unless raw && raw.bytesize <= 131072
request = JSON.parse(raw)
files = request.fetch('files')
attrs = request.fetch('fileAttributes').unpack1('m0')
exit 1 unless request['preflight'] == true && files.length.between?(1, 64)
exit 1 unless attrs == [5, 0, 0x8a0c0006, 0, 0, 0x200, 0x200].pack("v2V5")
rows = files.map do |row|
  path = row.fetch('path')
  exit 1 unless path.start_with?('/') && !path.include?("\0")
  data = "\0".b * 8192
  result = probe.call(path, attrs, data, data.bytesize, 32)
  length = data.unpack1('V')
  bytes = if result.zero? && length.between?(24, data.bytesize)
            [data.byteslice(0, length)].pack('m0')
          end
  {file: {result: result, bytes: bytes}}
end
STDOUT.write(JSON.generate({schemaVersion: 'einzbern.darwin-source-identity.v1', preflight: true,
                            ioPolicyResult: 0, files: rows}))
