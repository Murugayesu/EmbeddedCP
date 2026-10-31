/**
 * The fixed script `mpy_info` executes on the board.
 *
 * A constant, so no tool input ever reaches it. It must run on every port and
 * firmware age, and `os.uname`, `gc.mem_free` and `os.statvfs` are each missing
 * from some builds, so every read is guarded on its own: a board without one
 * answers everything else. Output is `@mpy:key=value` lines because boot.py may
 * print too, and a line without the marker can then be ignored.
 *
 * It lives in a function and deletes itself so that `resume`, which keeps the
 * board's RAM, leaves no new globals behind.
 *
 * [R] Written from the MicroPython `sys`, `os` and `gc` documentation. It compiles
 * under CPython and has never run on real MicroPython.
 */
export const MPY_INFO_SCRIPT = `def _mpy_info():
 import sys, os, gc
 def out(key, value):
  print('@mpy:' + key + '=' + str(value))
 def read(key, fn):
  try:
   out(key, fn())
  except Exception:
   pass
 impl = sys.implementation
 read('name', lambda: impl.name)
 read('version', lambda: '.'.join(str(x) for x in impl.version[:3]))
 read('machine', lambda: impl._machine)
 read('platform', lambda: sys.platform)
 read('sysname', lambda: os.uname().sysname)
 read('release', lambda: os.uname().release)
 read('uname_machine', lambda: os.uname().machine)
 gc.collect()
 read('mem_free', lambda: gc.mem_free())
 read('mem_alloc', lambda: gc.mem_alloc())
 read('fs_total', lambda: os.statvfs('/')[1] * os.statvfs('/')[2])
 read('fs_free', lambda: os.statvfs('/')[1] * os.statvfs('/')[3])
_mpy_info()
del _mpy_info
`;
