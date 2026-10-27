// Emits a lot of output, to exercise the head+tail truncation budget.
const lines = Number(process.argv[2] ?? 10000);
for (let i = 0; i < lines; i++) process.stdout.write(`line ${i} ${'x'.repeat(80)}\n`);
