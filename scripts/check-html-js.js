'use strict';
const fs = require('fs');
const vm = require('vm');
const html = fs.readFileSync('index.html', 'utf8');
const scripts = [...html.matchAll(/<script\\b[^>]*>([\\s\\S]*?)<\\/script>/gi)].map(m => m[1]).filter(s => s.trim());
if (!scripts.length) throw new Error('No inline JavaScript found in index.html');
scripts.forEach((source, i) => new vm.Script(source, { filename: 'index.html:inline-script-' + (i + 1) }));
console.log('HTML inline JavaScript syntax: OK (' + scripts.length + ' script block(s))');
