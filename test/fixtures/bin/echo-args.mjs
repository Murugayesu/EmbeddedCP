// Echoes argv as JSON so tests can assert exact argument round-tripping.
process.stdout.write(JSON.stringify(process.argv.slice(2)));
