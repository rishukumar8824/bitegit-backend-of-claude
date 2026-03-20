const fs = require('fs');
const path = require('path');

const targets = [
  path.join(__dirname, '..', 'node_modules', '.prisma', 'client', 'index.d.ts'),
  path.join(__dirname, '..', 'node_modules', '@prisma', 'client', 'index.d.ts'),
];

for (const target of targets) {
  if (!fs.existsSync(target)) {
    continue;
  }

  const original = fs.readFileSync(target, 'utf8');
  const patched = original.replace(/^(\s*)\*\*\/$/gm, '$1*/');

  if (patched !== original) {
    fs.writeFileSync(target, patched, 'utf8');
    console.log(`Patched Prisma DTS comment terminators in ${path.relative(process.cwd(), target)}`);
  }
}
