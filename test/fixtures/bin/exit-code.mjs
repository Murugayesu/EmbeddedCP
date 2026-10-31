// Writes to both streams and exits with the requested code.
const code = Number(process.argv[2] ?? 0);
process.stdout.write('out\n');
process.stderr.write('err\n');
process.exit(code);
