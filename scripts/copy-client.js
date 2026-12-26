'use strict';
const fs = require('fs');
const path = require('path');
const source = path.join(__dirname, '..', 'index.html');
const targetDir = path.join(__dirname, '..', 'public');
fs.mkdirSync(targetDir, { recursive: true });
fs.copyFileSync(source, path.join(targetDir, 'index.html'));
console.log('Cloudflare static client prepared in public/index.html');
