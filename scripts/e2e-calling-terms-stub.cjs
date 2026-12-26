// Browser tests only (scripts/e2e-server.cjs loads it): the real AI calling terms may not be in this repo yet, so the app reads an invented text
// (ca3-d1, e2e/voice-rules.spec.ts). No file is written, so it can never be committed or go live.
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');

const real = fs.readFileSync;
fs.readFileSync = (file, ...rest) => (/[\\/]content[\\/]legal[\\/]calling-terms\.md$/.test(String(file)) ? '# Invented calling terms\n\nA text for browser tests only.\n' : real(file, ...rest));
syncBuiltinESMExports();
