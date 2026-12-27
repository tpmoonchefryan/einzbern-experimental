# SPDX-License-Identifier: Apache-2.0
# Optional restart-cache reader. The no-materialization policy belongs to this
# child only; a missing runtime, metadata or policy always leaves a cache miss.
require 'fiddle'
lib = Fiddle::Handle::DEFAULT
int = Fiddle::TYPE_INT
ptr = Fiddle::TYPE_VOIDP
size = Fiddle::TYPE_SIZE_T
policy = Fiddle::Function.new(lib['setiopolicy_np'], [int, int, int], int)
exit 1 unless policy.call(3, 0, 1).zero?
probe = Fiddle::Function.new(lib['getattrlist'], [ptr, ptr, ptr, size, size], int)
require 'json'
require 'digest'

def stamp(entry)
  [entry.dev, entry.ino, entry.nlink,
   entry.ctime.to_i * 1_000_000_000 + entry.ctime.nsec,
   entry.mtime.to_i * 1_000_000_000 + entry.mtime.nsec,
   entry.birthtime.to_i * 1_000_000_000 + entry.birthtime.nsec,
   entry.size, entry.mode, entry.blocks].map(&:to_s)
end

def available(probe, path)
  attrs = [5, 0, 0x8a0c0006, 0, 0, 0x200, 0x200].pack('v2V5')
  data = "\0".b * 8192
  return false unless probe.call(path, attrs, data, data.bytesize, 32).zero?
  length = data.unpack1('V')
  return false unless length.between?(40, data.bytesize)
  return false unless data.byteslice(4, 20).unpack('V5') == [0x8a0c0006, 0, 0, 0x200, 0x200]
  (data.byteslice(36, 4).unpack1('V') & 0x40000000).zero?
end

raw = STDIN.binmode.read(2_097_153)
exit 1 unless raw && raw.bytesize <= 2_097_152
request = JSON.parse(raw)
key = request.fetch('key')
files = request.fetch('files')
exit 1 unless key.match?(/\A[a-f0-9]{64}\z/) && files.length <= 50_000
digest = Digest::SHA256.new.update(key)
files.each do |row|
  path = row.fetch('path')
  expected = row.fetch('stamp')
  exit 1 unless path.start_with?('/') && !path.include?("\0") && expected.length == 9
  before = File.lstat(path)
  exit 1 unless before.file? && before.nlink == 1 && stamp(before) == expected
  # Check flags before opening. The process policy remains off during every
  # open and read, including a replacement between this probe and File.open.
  exit 1 unless available(probe, path)
  File.open(path, File::RDONLY | File::NOFOLLOW | File::NONBLOCK) do |file|
    exit 1 unless stamp(file.stat) == expected
    left = before.size
    while left.positive?
      bytes = file.read([left, 262_144].min)
      exit 1 unless bytes && !bytes.empty?
      digest.update(bytes)
      left -= bytes.bytesize
    end
    exit 1 unless stamp(file.stat) == expected && stamp(File.lstat(path)) == expected
  end
end
STDOUT.write(JSON.generate({ schemaVersion: 'emx.source-digest.v1', ioPolicyResult: 0,
                            sha256: digest.hexdigest }))
