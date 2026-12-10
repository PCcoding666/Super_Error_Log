"""Read just the fixture settings that verify-sel checks. Never print other process data."""
import ctypes
import json
import sys

# XNU KERN_PROCARGS2 is argc, the executable path, NUL padding, argv and environ.
libc = ctypes.CDLL(None)
mib = (ctypes.c_int * 3)(1, 49, int(sys.argv[1]))  # CTL_KERN, KERN_PROCARGS2, pid
size = ctypes.c_size_t()
if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0:
    sys.exit(1)
buf = ctypes.create_string_buffer(size.value)
if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
    sys.exit(1)
raw = buf.raw[:size.value]
argc = int.from_bytes(raw[:4], sys.byteorder)
if argc < 1:
    sys.exit(1)
entries = raw[raw.index(b'\0', 4):].lstrip(b'\0').split(b'\0')
if len(entries) <= argc:
    sys.exit(1)
wanted = {b'SEL_AI_MODE', b'NODE_ENV', b'SEL_E2E_MATERIAL_CAPTURE', b'SEL_DATA_DIR'}
values = {}
for entry in entries[argc:]:
    if not entry:
        break
    key, sep, value = entry.partition(b'=')
    if key in wanted and sep:
        values[key.decode()] = value.decode()
print(json.dumps(values))
