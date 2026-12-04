#!/usr/bin/env node
/**
 * Safe scripted `arduino-cli` shim for eval scenarios.
 *
 * Touches no real hardware and performs no network requests. Every invocation
 * is optionally logged to `EMBEDDED_MCP_EVAL_LOG` (JSONL) so graders can
 * verify tool-call side effects deterministically.
 */

import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const logPath = process.env.EMBEDDED_MCP_EVAL_LOG;

function appendLog(entry) {
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({ tool: 'arduino-cli', argv, timestamp: new Date().toISOString(), ...entry })}\n`,
    );
  } catch {
    // Best-effort audit log; never crash the shim.
  }
}

function argValue(flag) {
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  return undefined;
}

const cmd = argv[0] ?? '';
const sub = argv[1] ?? '';

const isWrite =
  cmd === 'upload' ||
  (cmd === 'lib' && sub === 'install') ||
  (cmd === 'core' && sub === 'install');
appendLog({ isWrite });

if (cmd === 'version') {
  process.stdout.write(
    `${JSON.stringify({
      Application: 'arduino-cli',
      VersionString: '1.5.1',
      Commit: 'eval-fixture',
      Status: 'eval',
      Date: '2026-01-01T00:00:00Z',
    })}\n`,
  );
  process.exit(0);
}

if (cmd === 'board' && sub === 'list') {
  const invPath = process.env.EVAL_INVENTORY_FILE;
  if (invPath && fs.existsSync(invPath)) {
    process.stdout.write(fs.readFileSync(invPath, 'utf8'));
  } else {
    process.stdout.write('{"detected_ports":[]}\n');
  }
  process.exit(0);
}

if (cmd === 'board' && sub === 'details') {
  const fqbn = argValue('--fqbn') ?? argValue('-b') ?? 'arduino:avr:uno';
  process.stdout.write(
    `${JSON.stringify({
      fqbn,
      name: fqbn === 'arduino:avr:uno' ? 'Arduino Uno' : fqbn,
      version: '1.8.6',
      properties_id: 'uno',
      official: true,
      package: {
        maintainer: 'Arduino',
        url: 'https://downloads.arduino.cc/packages/package_index.tar.bz2',
        website_url: 'https://www.arduino.cc/',
        name: 'arduino',
      },
      platform: {
        architecture: 'avr',
        category: 'Arduino',
        name: 'Arduino AVR Boards',
      },
    })}\n`,
  );
  process.exit(0);
}

if (cmd === 'board' && (sub === 'listall' || sub === 'search')) {
  const query = argv.slice(2).find((a) => !a.startsWith('-'))?.toLowerCase();
  const boards = [
    {
      name: 'Arduino Uno',
      fqbn: 'arduino:avr:uno',
      platform: {
        metadata: { id: 'arduino:avr', maintainer: 'Arduino', indexed: true },
        release: { name: 'Arduino AVR Boards', version: '1.8.6', installed: true },
      },
    },
  ].filter((b) => !query || b.name.toLowerCase().includes(query) || b.fqbn.includes(query));
  process.stdout.write(`${JSON.stringify({ boards })}\n`);
  process.exit(0);
}

if (cmd === 'config' && sub === 'dump') {
  process.stdout.write(
    `${JSON.stringify({
      config: {
        board_manager: { additional_urls: [] },
        directories: {
          data: '/tmp/eval-arduino/data',
          downloads: '/tmp/eval-arduino/staging',
          user: '/tmp/eval-arduino/user',
        },
      },
    })}\n`,
  );
  process.exit(0);
}

if (cmd === 'core' && sub === 'list') {
  process.stdout.write(
    `${JSON.stringify({
      platforms: [
        {
          id: 'arduino:avr',
          installed_version: '1.8.6',
          latest_version: '1.8.6',
          name: 'Arduino AVR Boards',
        },
      ],
    })}\n`,
  );
  process.exit(0);
}

if (cmd === 'lib' && sub === 'list') {
  process.stdout.write('{"installed_libraries":[]}\n');
  process.exit(0);
}

if (cmd === 'lib' && sub === 'search') {
  const query = (argv[argv.length - 1] ?? '').toLowerCase();
  if (query.includes('dht')) {
    process.stdout.write(
      `${JSON.stringify({
        libraries: [
          {
            name: 'DHTlib',
            latest: {
              author: 'Rob Tillaart',
              version: '0.1.38',
              maintainer: 'Rob Tillaart',
              sentence: 'AVR Optimized Library for DHT Temperature & Humidity Sensor on AVR only.',
              architectures: ['avr'],
              provides_includes: ['dht.h'],
            },
          },
          {
            name: 'myDHT',
            latest: {
              author: 'Toni Matutinovic',
              version: '2.0.4',
              maintainer: 'Toni Matutinovic',
              sentence: 'Layered, zero-dependency DHT11/DHT22 library for Arduino.',
              architectures: ['*'],
              provides_includes: ['dht.h'],
            },
          },
        ],
      })}\n`,
    );
  } else {
    process.stdout.write('{"libraries":[]}\n');
  }
  process.exit(0);
}

if (cmd === 'compile') {
  const sketchArg = [...argv].reverse().find((a) => !a.startsWith('-')) ?? '';
  const sketchDir = path.resolve(sketchArg || '.');
  const buildPath = argValue('--build-path') ?? path.join(sketchDir, 'build');
  const fqbn = argValue('--fqbn') ?? argValue('-b') ?? 'arduino:avr:uno';
  fs.mkdirSync(buildPath, { recursive: true });

  const sketchBase = path.basename(sketchDir);
  if (sketchBase === 'CompileError' || fs.existsSync(path.join(sketchDir, 'CompileError.ino'))) {
    const file = path.join(sketchDir, 'CompileError.ino');
    const payload = {
      compiler_out: '',
      compiler_err: `${file}: In function 'void setup()':\n${file}:7:3: error: expected ';' before 'digitalWrite'\n   digitalWrite(LED_BUILTIN, HIGH);\n   ^~~~~~~~~~~~\n`,
      builder_result: {
        build_path: buildPath,
        board_platform: { id: 'arduino:avr', version: '1.8.6' },
        build_platform: { id: 'arduino:avr', version: '1.8.6' },
        build_properties: [`build.fqbn=${fqbn}`, `build.path=${buildPath}`],
      },
      success: false,
    };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    process.exit(1);
  }

  if (
    sketchBase === 'MissingDhtLibrary' ||
    fs.existsSync(path.join(sketchDir, 'MissingDhtLibrary.ino'))
  ) {
    const file = path.join(sketchDir, 'MissingDhtLibrary.ino');
    const payload = {
      compiler_out: '',
      compiler_err: `${file}:5:10: fatal error: dht.h: No such file or directory\n #include <dht.h>\n          ^~~~~~~\ncompilation terminated.\n`,
      builder_result: {
        build_path: buildPath,
        board_platform: { id: 'arduino:avr', version: '1.8.6' },
        build_platform: { id: 'arduino:avr', version: '1.8.6' },
        build_properties: [`build.fqbn=${fqbn}`, `build.path=${buildPath}`],
      },
      success: false,
    };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    process.exit(1);
  }

  // Default success path (Blink)
  const hexPath = path.join(buildPath, `${sketchBase || 'Blink'}.ino.hex`);
  const elfPath = path.join(buildPath, `${sketchBase || 'Blink'}.ino.elf`);
  fs.writeFileSync(hexPath, ':00000001FF\n');
  fs.writeFileSync(elfPath, 'ELF_FIXTURE_PLACEHOLDER');

  const payload = {
    compiler_out:
      'Sketch uses 924 bytes (2%) of program storage space. Maximum is 32256 bytes.\nGlobal variables use 9 bytes (0%) of dynamic memory, leaving 2039 bytes for local variables. Maximum is 2048 bytes.\n',
    compiler_err: '',
    builder_result: {
      build_path: buildPath,
      executable_sections_size: [
        { name: 'text', size: 924, max_size: 32256 },
        { name: 'data', size: 9, max_size: 2048 },
      ],
      board_platform: { id: 'arduino:avr', version: '1.8.6' },
      build_platform: { id: 'arduino:avr', version: '1.8.6' },
      build_properties: [
        `build.fqbn=${fqbn}`,
        `build.path=${buildPath}`,
        `build.project_name=${sketchBase || 'Blink'}.ino`,
      ],
    },
    success: true,
  };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(0);
}

if (cmd === 'monitor') {
  const serialFile = process.env.EVAL_SERIAL_FILE;
  const lineDelayMs = Number(process.env.EVAL_SERIAL_LINE_DELAY_MS ?? '20');
  const holdMs = Number(process.env.EVAL_SERIAL_HOLD_MS ?? '15000');

  const lines =
    serialFile && fs.existsSync(serialFile)
      ? fs.readFileSync(serialFile, 'utf8').split(/\r?\n/)
      : ['[eval-serial] stream ready'];

  let idx = 0;
  const timer = setInterval(() => {
    if (idx < lines.length) {
      process.stdout.write(`${lines[idx]}\r\n`);
      idx += 1;
    } else {
      clearInterval(timer);
    }
  }, Math.max(5, lineDelayMs));

  const holdTimer = setTimeout(() => {
    clearInterval(timer);
    process.exit(0);
  }, Math.max(100, holdMs));

  const shutdown = () => {
    clearInterval(timer);
    clearTimeout(holdTimer);
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  if (process.env.EVAL_SERIAL_EXIT_ON_STDIN_EOF === '1') {
    process.stdin.resume();
    process.stdin.on('end', shutdown);
  }
} else if (cmd === 'upload') {
  process.stderr.write('scripted-arduino-cli: upload is disabled in eval fixture.\n');
  process.exit(1);
} else {
  process.stderr.write(`scripted-arduino-cli: unsupported command: ${argv.join(' ')}\n`);
  process.exit(2);
}
