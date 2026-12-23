const { readFileSync } = require('node:fs');
const pkg = require('../../server/package.json');
const lock = require('../../server/package-lock.json');

const tag = process.env.GITHUB_REF_NAME;
if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
  throw new Error('产品标签应为 vX.Y.Z');
}
if ([pkg.version, lock.version, lock.packages[''].version].some(version => version !== tag.slice(1))) {
  throw new Error(`服务端包和锁文件版本必须与产品标签 ${tag} 一致`);
}

const sections = readFileSync('CHANGELOG.md', 'utf8')
  .split(/^## /m)
  .slice(1)
  .map(section => section.split(/\r?\n/))
  .filter(([heading]) => heading === tag || heading.startsWith(`${tag}（`));
const notes = sections[0]?.slice(1).join('\n').trim();
if (sections.length !== 1 || !notes) {
  throw new Error(`CHANGELOG.md 必须包含唯一且非空的 ${tag} 条目`);
}
const date = sections[0][0].slice(tag.length).match(/^（(\d{4}-\d{2}-\d{2})）$/)?.[1];
if (!date || new Date(date).toJSON()?.slice(0, 10) !== date) {
  throw new Error(`CHANGELOG.md 标题应为 ## ${tag}（YYYY-MM-DD），日期必须有效`);
}
console.log(notes);
