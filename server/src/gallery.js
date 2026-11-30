const { createHash } = require('crypto');
const { ApiError } = require('./errors');
const { isUnixSecond } = require('./files');
const { getManifest, listMachines } = require('./manifest');
const { effectiveValue, galleryTags } = require('./tags');

const sortFields = new Map([
  ['mtime', (item, timestamp) => timestamp],
  ['size', item => Number.isFinite(item.size) && item.size > 0 ? item.size : item.origSize || 0],
  ['name', item => item.origName || item.key || ''],
]);

async function queryItems({
  machine, date, startDate, endDate, startMtime, endMtime,
  cursor, cursorVersion, page, limit = 50, sort, filters = [], categoriesOnly = false,
}) {
  const machines = machine ? [machine] : await listMachines();
  const facets = new Map();
  const rows = [];
  const toDigits = value => value ? String(value).replace(/-/g, '') : null;
  let startDigits = toDigits(startDate);
  let endDigits = toDigits(endDate);
  if (date && !startDigits && !endDigits) startDigits = endDigits = toDigits(date);

  const [field, order] = typeof sort === 'string' && /^(mtime|size|name)_(asc|desc)$/.test(sort)
    ? sort.split('_') : ['mtime', 'desc'];
  const sortValue = sortFields.get(field);
  const compareValue = field === 'name' ? (a, b) => a.localeCompare(b) : (a, b) => a - b;
  const direction = order === 'asc' ? 1 : -1;
  const version2 = cursorVersion === '2';
  const queryId = version2 ? createHash('sha256').update(JSON.stringify([
    machine, startDigits, endDigits, startMtime, endMtime, field, order, filters,
  ])).digest('base64url') : null;
  const anchor = version2 && cursor !== undefined ? decodeCursor(cursor, queryId) : null;

  for (const m of machines) {
    let manifest;
    try {
      manifest = await getManifest(m);
    } catch (err) {
      console.warn(`[Gallery] Cannot read manifest for ${m}:`, err.message);
      continue;
    }
    for (const [key, item] of Object.entries(manifest.items)) {
      if (!item || item.deletedAt) continue;
      const timestamp = item.mtime ?? item.origMtime;
      if (!isUnixSecond(timestamp)
        || (item.origName != null && typeof item.origName !== 'string')
        || (item.origSize !== undefined && (!Number.isSafeInteger(item.origSize) || item.origSize < 0))) {
        console.warn(`[Gallery] Invalid upload metadata for ${m}/${key}`);
        continue;
      }
      if ((startMtime !== undefined && timestamp < startMtime)
        || (endMtime !== undefined && timestamp >= endMtime)) continue;
      if (startDigits || endDigits) {
        const utcDay = new Date(timestamp * 1000).toISOString().slice(0, 10).replace(/-/g, '');
        if ((startDigits && utcDay < startDigits) || (endDigits && utcDay > endDigits)) continue;
      }

      const values = filters.length ? new Map() : null;
      for (const tag of itemTags(item)) {
        if (typeof tag?.category !== 'string') continue;
        const value = effectiveValue(tag);
        if (typeof value !== 'string' || !value) continue;
        if (!facets.has(tag.category)) facets.set(tag.category, new Set());
        if (!categoriesOnly) facets.get(tag.category).add(value);
        values?.set(tag.category, value);
      }
      if (categoriesOnly || !filters.every(({ category, value, match }) => {
        const actual = values.get(category);
        return match === 'contains' ? actual?.toLowerCase().includes(value) : actual === value;
      })) continue;
      rows.push({ item, machine: m, key, timestamp, value: sortValue(item, timestamp) });
    }
  }

  const categories = [...facets.keys()].sort((a, b) => a.localeCompare(b));
  if (categoriesOnly) return { categories };
  const tagFacets = categories.map(category => ({
    category, values: [...facets.get(category)].sort((a, b) => a.localeCompare(b)),
  }));
  rows.sort((a, b) => compareValue(a.value, b.value) * direction
    || (version2 ? compareText(a.machine, b.machine) || compareText(a.key, b.key) : 0));

  const total = rows.length;
  if (page !== undefined && page !== null && page !== '') {
    const totalPages = Math.ceil(total / limit) || 1;
    const currentPage = Math.min(Math.max(1, parseInt(page, 10) || 1), totalPages);
    const start = (currentPage - 1) * limit;
    return {
      items: rows.slice(start, start + limit).map(publicItem),
      tagFacets, total, page: currentPage, totalPages, limit, hasMore: currentPage < totalPages,
    };
  }

  let start = 0;
  if (anchor) {
    const index = rows.findIndex(row => row.machine === anchor[0] && row.key === anchor[1]);
    if (index < 0) throw invalidCursor();
    start = index + 1;
  } else if (cursor && !version2) {
    const mtime = parseInt(cursor, 10);
    if (!Number.isNaN(mtime)) {
      const index = rows.findIndex(row => row.timestamp < mtime);
      start = index < 0 ? total : index;
    }
  }
  const pageRows = rows.slice(start, start + limit);
  const hasMore = start + pageRows.length < total;
  const last = pageRows.at(-1);
  const nextCursor = !hasMore ? null : version2
    ? encodeCursor(last, queryId) : String(last.timestamp);
  return { items: pageRows.map(publicItem), tagFacets, total, nextCursor, hasMore };
}

function itemTags(item) {
  return Array.isArray(item.tags) ? item.tags : [];
}

function publicItem({ item, machine }) {
  return { ...item, tags: galleryTags(itemTags(item).filter(tag => typeof tag?.category === 'string')), machine };
}

function compareText(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function encodeCursor(row, queryId) {
  return 'v2.' + Buffer.from(JSON.stringify([queryId, row.machine, row.key])).toString('base64url');
}

function decodeCursor(cursor, queryId) {
  if (typeof cursor !== 'string' || cursor.length > 4096 || !/^v2\.[\w-]+$/.test(cursor)) throw invalidCursor();
  let value;
  try {
    value = JSON.parse(Buffer.from(cursor.slice(3), 'base64url').toString('utf8'));
  } catch (_) {
    throw invalidCursor();
  }
  if (!Array.isArray(value) || value.length !== 3 || value[0] !== queryId
    || typeof value[1] !== 'string' || typeof value[2] !== 'string') throw invalidCursor();
  return [value[1], value[2]];
}

function invalidCursor() {
  return new ApiError(400, 'Invalid or expired cursor; restart without cursor');
}

module.exports = { queryItems };
