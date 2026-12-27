const { test } = require('node:test');
const assert = require('node:assert/strict');
const { deflateSync, inflateSync } = require('node:zlib');
const { normalizeSectionExport } = require('../dist/node/lib/game/section-codec');
const zip = value => deflateSync(JSON.stringify(value)).toString('base64');
const unzip = value => JSON.parse(inflateSync(Buffer.from(value, 'base64')));

const envelope = parts => ({ section_codec: 1, section_count: parts.length,
  sections: parts.map((part, index) => zip({ version: 1, seq: index + 1, ...part })) });

test('sections preserve every field, cargo quality, lane identity and false values', async () => {
  const entities = Array.from({ length: 1000 }, (_, i) => ({ id: i, direction: i % 8, inventory: 'x'.repeat(100), lane: i % 2 }));
  const values = { tiles: [], belt_side_groups: [], platform: { name: 'Étoile', schedule: {} },
    verification: { item_counts: { 'iron-plate:rare': 123 }, fluid_counts: {} }, empty: {}, disabled: false };
  const artifact = await normalizeSectionExport(envelope([
    ...[0, 250, 500, 750].map(at => ({ key: 'entities', first: at + 1, values: entities.slice(at, at + 250) })),
    ...Object.entries(values).map(([key, value]) => ({ key, value })),
  ]));
  assert.deepEqual(unzip(artifact.payload), { entities, ...values });
  assert.equal(artifact.compression, 'deflate');
  assert.equal(artifact.section_codec, undefined, 'internal frames escaped into downloadable format');
});

test('a sectioned export keeps its lineage', async () => {
  const artifact = await normalizeSectionExport(envelope([
    { key: 'generation', value: 2 }, { key: 'lineage', value: 'lineage:boot:7' }, { key: 'platform_name', value: 'ship' }]));
  assert.deepEqual([artifact.lineage, artifact.generation, artifact.platform_name], ['lineage:boot:7', 2, 'ship']);
});

test('a normal export passes through unchanged', async () => {
  const original = { compressed: true, payload: zip({ entities: [] }) };
  assert.equal(await normalizeSectionExport(original), original);
});

test('missing, duplicate, reordered, malformed and oversized frames cannot become artifacts', async () => {
  const frames = [
    { version: 1, seq: 1, key: 'entities', first: 1, values: [{ name: 'belt' }] },
    { version: 1, seq: 2, key: 'entities', first: 2, values: [{ name: 'belt2' }] },
  ];
  for (const bad of [[], [frames[1]], [frames[0], frames[0]], [...frames].reverse(),
    [frames[0], { ...frames[1], first: 3 }], [{ ...frames[0], values: [null] }],
    [{ version: 1, seq: 1, key: 'x' }], [{ version: 1, seq: 1, key: 'x', value: 'a'.repeat(70000) }]]) {
    await assert.rejects(normalizeSectionExport({ section_codec: 1, section_count: bad.length, sections: bad.map(zip) }));
  }
  await assert.rejects(normalizeSectionExport({ section_codec: 9, sections: [zip(frames[0])] }));
  await assert.rejects(normalizeSectionExport({ section_codec: 1, section_count: 1, sections: ['not base64'] }));
});
