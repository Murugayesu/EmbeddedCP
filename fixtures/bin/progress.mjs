// Redraws a progress meter with bare carriage returns, then a real newline.
for (let i = 0; i <= 3; i++) process.stdout.write(`progress ${i}%\r`);
process.stdout.write('done\n');
