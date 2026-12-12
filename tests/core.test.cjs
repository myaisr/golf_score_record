const { test } = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../roundnote-core.js');

const hole = overrides => ({ ...Core.blankHole(), long: 2, short: 1, putts: 2, ...overrides });
const full = overrides => Array.from({ length: 18 }, () => hole(overrides));
const makeDatabase = round => ({ schemaVersion: 2, currentRoundId: round.id, goals: { ...Core.DEFAULT_GOALS }, rounds: [round] });
const round = (options = {}) => Core.newRound({ id: 'round-test', date: '2026-11-01', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', ...options });

test('tee chart counts holes by club and direction, using tee OB only even for repeated OB', () => {
  const holes = [hole({ teeClub: 'driver', tee: 'right', obTee: 3 }), hole({ teeClub: 'driver', tee: 'right', obLater: 2 }),
    hole({ teeClub: 'wood_ut', tee: 'left', obTee: 1, putts: null }), hole({ teeClub: 'iron', tee: 'straight' }), hole({ teeClub: 'wedge', tee: 'straight' })];
  const original = JSON.stringify(holes), a = Core.teeShotBreakdown(holes);
  assert.equal(a.total, 5);
  assert.deepEqual(a.directions, { left: { total: 1, ob: 1 }, straight: { total: 2, ob: 0 }, right: { total: 2, ob: 1 } });
  assert.deepEqual(a.series.find(s => s.key === 'driver').counts.right, { safe: 1, ob: 1 });
  assert.equal(JSON.stringify(holes), original);
});

test('tee chart filters multiple clubs without changing the axis or including deselected series', () => {
  const holes = [...full({ teeClub: 'driver', tee: 'straight' }).slice(0, 12), hole({ teeClub: 'wood_ut', tee: 'left' }), hole({ teeClub: 'iron', tee: 'right' })];
  const all = Core.teeShotBreakdown(holes), single = Core.teeShotBreakdown(holes, ['wood_ut']);
  const multiple = Core.teeShotBreakdown(holes, ['wood_ut', 'iron', 'iron']), empty = Core.teeShotBreakdown(holes, []);
  assert.equal(all.total, 14); assert.equal(single.total, 1); assert.equal(multiple.total, 2); assert.equal(empty.total, 0);
  assert.deepEqual(multiple.series.map(s => s.key), ['wood_ut', 'iron']);
  for (const a of [single, multiple, empty]) assert.equal(a.axisMax, all.axisMax);
  assert.ok(all.axisMax >= 12);
  assert.deepEqual(empty.series, []);
});

test('tee chart preserves pre-club records in gray and reports missing directions separately', () => {
  const legacy = hole({ tee: 'good', obTee: 2 }); delete legacy.teeClub;
  const holes = [legacy, hole({ teeClub: 'driver', tee: 'left' }), hole({ teeClub: 'driver', tee: null, obTee: 1 }), Core.blankHole()];
  const all = Core.teeShotBreakdown(holes), driver = Core.teeShotBreakdown(holes, ['driver']);
  assert.equal(all.total, 2); assert.equal(all.unknownClub, 1);
  assert.deepEqual(all.series.find(s => s.key === 'unknown').counts.straight, { safe: 0, ob: 1 });
  assert.equal(all.missingDirection, 1); assert.equal(all.missingDirectionOB, 1);
  assert.equal(driver.total, 1); assert.equal(driver.unknownClub, 1);
  assert.equal(driver.missingDirection, 1); assert.equal(driver.missingDirectionOB, 1);
  assert.ok(!driver.series.some(s => s.key === 'unknown'));
});

test('tee chart handles blank and no-direction data with a finite nonzero scale', () => {
  for (const holes of [[], full({ long: null, short: null, putts: null }), [hole({ teeClub: 'wedge', teeShort: true })]]) {
    const a = Core.teeShotBreakdown(holes);
    assert.equal(a.total, 0); assert.equal(a.axisMax, 2); assert.equal(a.axisStep, 2);
    assert.ok(Object.values(a.directions).every(n => n.total === 0 && n.ob === 0));
  }
  const a = Core.teeShotBreakdown(full({ teeClub: 'driver', tee: 'right' }));
  assert.equal(a.axisMax, 20); assert.equal(a.axisStep, 4);
});

test('removed long goal is ignored in older backups while hole-level shot counts remain intact', () => {
  const old = makeDatabase(round({ holes: full(), finished: true }));
  old.goals.long = 40;
  delete old.rounds[0].courseNames;
  const restored = Core.validateImport(old);
  assert.equal(restored.goals.long, undefined);
  assert.deepEqual(restored.rounds[0].courseNames, ['OUT', 'IN']);
  assert.equal(Core.analyze(restored.rounds[0].holes).long, 36);
  for (const scope of ['all', 'out', 'in']) {
    assert.deepEqual(Core.compare(restored.rounds[0].holes, restored.goals, scope).map(row => row.key), ['score', 'ob', 'approachRate', 'putts', 'bogeyRate']);
  }
});

test('per-round course names preserve playing order, accept repeats, and validate imports', () => {
  for (const names of [['IN', 'OUT'], ['東', '西'], ['同名', '同名']]) {
    const db = makeDatabase(round({ courseNames: names }));
    assert.deepEqual(Core.validateImport(db).rounds[0].courseNames, names);
    assert.equal(Core.hasRoundData(db.rounds[0]), true);
  }
  for (const names of [null, [], ['東'], ['東', 2], ['東', ''], ['a'.repeat(21), '西']]) {
    const db = makeDatabase(round()); db.rounds[0].courseNames = names;
    assert.throws(() => Core.validateImport(db), /コース名/);
  }
});

test('optional tee club round-trips, rejects unknown choices, and keeps pre-club legacy IDs', () => {
  const saved = makeDatabase(round());
  delete saved.rounds[0].holes[0].teeClub;
  assert.equal(Core.validateImport(saved).rounds[0].holes[0].teeClub, null);
  for (const teeClub of Object.keys(Core.CLUBS)) {
    saved.rounds[0].holes[0].teeClub = teeClub;
    assert.equal(Core.validateImport(saved).rounds[0].holes[0].teeClub, teeClub);
  }
  saved.rounds[0].holes[0].teeClub = 'putter';
  assert.throws(() => Core.validateImport(saved), /クラブ/);
  const legacy = { date: '2026-11-01', place: '互換性確認', holes: Array.from({ length: 18 }, () => Core.blankHole()) };
  assert.equal(Core.migrate(legacy).currentRoundId, 'legacy-77ba78fb');
});

test('score is exactly three shot segments and never adds OB a second time', () => {
  const a = Core.analyze([hole({ obTee: 2, obLater: 1 })]);
  assert.equal(a.score, 5);
  assert.equal(a.long + a.short + a.putts, a.score);
  assert.equal(a.obTotal, 3);
});

test('direct ON is excluded from short-game attempts without lowering the failure rate', () => {
  const eligible = [hole({ short: 1 }), hole({ short: 2 })];
  const before = Core.analyze(eligible);
  const after = Core.analyze([...eligible, ...Array.from({ length: 9 }, () => hole({ short: 0, direct: true }))]);
  assert.equal(before.approachRate, 50);
  assert.equal(after.approachRate, 50);
  assert.equal(after.approachAttempts, 2);
  assert.equal(after.approachMisses, 1);
  assert.equal(after.directCount, 9);
  assert.equal(after.directRate, 9 / 11 * 100);
});

test('no eligible approach displays a null rate rather than a fabricated zero percent', () => {
  const a = Core.analyze([hole({ short: 0, direct: true })]);
  assert.equal(a.approachAttempts, 0);
  assert.equal(a.approachRate, null);
  assert.equal(Core.analyze([]).directRate, null);
  assert.equal(Core.analyze([]).bogeyRate, null);
});

test('unfinished holes never enter score components or performance denominators', () => {
  const a = Core.analyze([hole(), hole({ short: 4, putts: null }), hole({ long: null, short: 2 })]);
  assert.equal(a.done, 1);
  assert.equal(a.score, 5);
  assert.equal(a.long, 2);
  assert.equal(a.short, 1);
  assert.equal(a.putts, 2);
  assert.equal(a.approachAttempts, 1);
  assert.equal(a.approachMisses, 0);
  assert.equal(a.approachRate, 0);
  assert.equal(a.bogeyRate, 100);
});

test('null and zero stay distinct through normalization and legacy migration', () => {
  const blank = Core.normalizeHole(Core.blankHole());
  assert.equal(blank.short, null);
  assert.equal(Core.score(blank), null);
  const completed = Core.normalizeHole(hole({ short: 0, direct: true, putts: 0 }));
  assert.equal(completed.short, 0);
  assert.equal(completed.putts, 0);
  assert.equal(Core.score(completed), 2);
  const conflict = Core.normalizeHole(hole({ short: 3, direct: true }));
  assert.equal(conflict.short, 3);
  assert.equal(conflict.direct, false);
});

test('tee direction is a single value and short is independently preserved', () => {
  const leftShort = Core.normalizeHole(hole({ tee: 'left', teeShort: true }));
  const straightShort = Core.normalizeHole(hole({ tee: 'straight', teeShort: true }));
  const onlyShort = Core.normalizeHole(hole({ tee: null, teeShort: true }));
  assert.equal(leftShort.tee, 'left');
  assert.equal(leftShort.teeShort, true);
  assert.equal(straightShort.tee, 'straight');
  assert.equal(straightShort.teeShort, true);
  assert.equal(onlyShort.tee, null);
  assert.equal(onlyShort.teeShort, true);
  const a = Core.analyze([leftShort, straightShort, onlyShort, hole()]);
  assert.equal(a.teeRecorded, 3);
  assert.equal(a.teeShortRecorded, 3);
  assert.equal(a.teeShortCount, 3);
  assert.equal(a.teeShortRate, 100);
  assert.equal(a.teeDirectionRecorded, 2);
  assert.deepEqual(a.teeDirection, { straight: 1, left: 1, right: 0 });
  assert.deepEqual(a.teeDirectionRates, { straight: 50, left: 50, right: 0 });
});

test('direction does not imply OB and OB directions weight the recorded OB counts', () => {
  const a = Core.analyze([
    hole({ tee: 'left', obTee: 2 }), hole({ tee: 'right', obTee: 1 }),
    hole({ tee: 'left' }), hole({ tee: 'straight', obTee: 1 }),
    hole({ tee: null, teeShort: true, obTee: 2, obLater: 3 }),
  ]);
  assert.equal(a.teeOB, 6);
  assert.equal(a.lateOB, 3);
  assert.deepEqual(a.teeOBDirection, { left: 2, right: 1, other: 3 });
  assert.equal(Object.values(a.teeOBDirection).reduce((n, value) => n + value, 0), a.teeOB);
});

test('goals compare low-is-good and high-is-good with opposite polarity', () => {
  const rows = Core.compare(full(), { ...Core.DEFAULT_GOALS, score: 99, long: 40, ob: 0, approachRate: 30, putts: 35, bogeyOnHoles: 12 });
  const byKey = Object.fromEntries(rows.map(row => [row.key, row]));
  assert.equal(byKey.score.actual, 90);
  assert.equal(byKey.score.diff, -9);
  assert.equal(byKey.score.good, true);
  assert.equal(byKey.putts.diff, 1);
  assert.equal(byKey.putts.good, false);
  assert.equal(byKey.bogeyRate.actual, 100);
  assert.ok(byKey.bogeyRate.diff > 0);
  assert.equal(byKey.bogeyRate.good, true);
  assert.equal(byKey.approachRate.diff, -30);
  assert.equal(byKey.approachRate.good, true);
});

test('OUT and IN targets add to the independent total target', () => {
  const out = Core.compare(full(), Core.DEFAULT_GOALS, 'out');
  const inn = Core.compare(full(), Core.DEFAULT_GOALS, 'in');
  assert.equal(out.find(row => row.key === 'score').target, 50);
  assert.equal(inn.find(row => row.key === 'score').target, 49);
  assert.equal(out.some(row => row.key === 'long'), false);
  assert.equal(inn.find(row => row.key === 'ob').target, 1);
  assert.equal(out.find(row => row.key === 'approachRate').target, 30);
  assert.equal(out.find(row => row.key === 'bogeyRate').target, 12 / 18 * 100);
});

test('incomplete count targets are not judged against an 18-hole target', () => {
  const holes = [...Array.from({ length: 9 }, () => hole()), ...Array.from({ length: 9 }, Core.blankHole)];
  const total = Core.compare(holes, Core.DEFAULT_GOALS);
  assert.equal(total.find(row => row.key === 'score').actual, 45);
  assert.equal(total.find(row => row.key === 'score').diff, null);
  assert.equal(total.find(row => row.key === 'score').good, null);
  assert.equal(Core.compare(holes, Core.DEFAULT_GOALS, 'out').find(row => row.key === 'score').diff, -5);
  assert.equal(total.find(row => row.key === 'approachRate').eligible, true);
});

test('legacy migration keeps data and produces stable IDs independent of view/active', () => {
  const legacy = { date: '2026-11-01', place: '東京ゴルフ場', active: 2, view: 'result', holes: full({ tee: 'good' }) };
  const migrated = Core.migrate(legacy);
  const again = Core.migrate({ ...legacy, active: 12, view: 'input' });
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(migrated.rounds[0].finished, true);
  assert.equal(migrated.rounds[0].holes[0].tee, 'straight');
  assert.equal(migrated.rounds[0].holes[0].teeShort, false);
  assert.equal(migrated.rounds[0].id, again.rounds[0].id);
  assert.equal(migrated.rounds[0].createdAt, '2026-11-01T00:00:00.000Z');
  assert.equal(Core.analyze(migrated.rounds[0].holes).score, 90);
});

test('legacy missing short flags remain unknown instead of reducing the observed short rate', () => {
  const oldHoles = full({ tee: 'good' });
  for (const h of oldHoles) delete h.teeShort;
  const migrated = Core.migrate({ date: '2026-11-01', place: '', holes: oldHoles });
  assert.equal(migrated.rounds[0].holes[0].teeShort, null);
  assert.equal(Core.validateImport(migrated).rounds[0].holes[0].teeShort, null);
  const legacyStats = Core.analyze(migrated.rounds[0].holes);
  assert.equal(legacyStats.teeRecorded, 18);
  assert.equal(legacyStats.teeShortRecorded, 0);
  assert.equal(legacyStats.teeShortRate, null);
  const combined = Core.analyze([...migrated.rounds[0].holes, hole({ tee: 'left', teeShort: true }), hole({ tee: 'right', teeShort: false }), hole({ tee: null, teeShort: true })]);
  assert.equal(combined.teeRecorded, 21);
  assert.equal(combined.teeShortRecorded, 3);
  assert.equal(combined.teeShortCount, 2);
  assert.equal(combined.teeShortRate, 2 / 3 * 100);
  assert.equal(Core.blankHole().teeShort, false);
});

test('valid versioned JSON round-trips and legacy imports remain supported', () => {
  const database = makeDatabase(round({ holes: full(), finished: true }));
  assert.deepEqual(Core.validateImport(JSON.stringify(database)), database);
  const legacy = { date: '2026-11-01', place: '', holes: full({ tee: 'good' }) };
  assert.equal(Core.validateImport(legacy).rounds[0].holes[0].tee, 'straight');
});

test('blank editable dates remain portable while timestamps require an unambiguous instant', () => {
  const database = makeDatabase(round({ date: '', holes: full() }));
  assert.equal(Core.validateImport(database).rounds[0].date, '');
  const offset = structuredClone(database); offset.rounds[0].updatedAt = '2026-11-01T09:00:00+09:00';
  assert.equal(Core.validateImport(offset).rounds[0].updatedAt, '2026-11-01T09:00:00+09:00');
  for (const updatedAt of ['1', '2026-11-01', '2026-11-01T00:00:00', '2026-02-30T00:00:00Z', '2026-11-01T24:00:00Z']) {
    const invalid = structuredClone(database); invalid.rounds[0].updatedAt = updatedAt;
    assert.throws(() => Core.validateImport(invalid), /更新日時/);
  }
});

test('import rejects future versions, broken rounds, invalid values, and duplicate IDs', () => {
  const database = makeDatabase(round({ holes: full() }));
  assert.throws(() => Core.validateImport({ ...database, schemaVersion: 99 }), /スキーマ/);
  assert.throws(() => Core.validateImport({ ...database, rounds: [{ ...database.rounds[0], holes: [] }] }), /18ホール/);
  assert.throws(() => Core.validateImport({ ...database, rounds: [database.rounds[0], database.rounds[0]] }), /重複/);
  for (const patch of [{ long: -1 }, { putts: 2.5 }, { obTee: 10 }, { direct: true, short: 2 }, { tee: 'bad' }, { teeShort: 1 }]) {
    const edited = structuredClone(database); Object.assign(edited.rounds[0].holes[0], patch);
    assert.throws(() => Core.validateImport(edited));
  }
  const invalidDate = structuredClone(database); invalidDate.rounds[0].date = '2026-02-30';
  assert.throws(() => Core.validateImport(invalidDate), /日付/);
});

test('same round import upserts newer changes once while preserving current selection and goals', () => {
  const original = round({ holes: full(), place: '元のコース' });
  const existing = makeDatabase(original);
  existing.goals.score = 95;
  const updated = round({ holes: full({ putts: 3 }), place: '更新コース', updatedAt: '2026-11-02T00:00:00.000Z' });
  const imported = makeDatabase(updated); imported.goals.score = 90;
  const merged = Core.mergeDatabases(existing, imported);
  assert.equal(merged.rounds.length, 1);
  assert.equal(merged.rounds[0].place, '更新コース');
  assert.equal(merged.goals.score, 95);
  assert.equal(merged.currentRoundId, original.id);
  assert.equal(Core.mergeDatabases(merged, imported).rounds.length, 1);
  assert.equal(Core.mergeDatabases(merged, existing).rounds[0].place, '更新コース');
  assert.equal(existing.rounds[0].place, '元のコース');
});

test('equal update timestamps retain the existing round consistently', () => {
  const existing = makeDatabase(round({ holes: full(), place: '保持するコース' }));
  const incoming = makeDatabase(round({ holes: full({ putts: 3 }), place: '同日時の別内容' }));
  assert.equal(Core.mergeDatabases(existing, incoming).rounds[0].place, '保持するコース');
});

test('fresh blank database imports history without leaving a placeholder round', () => {
  const existing = makeDatabase(round({ id: 'blank-placeholder' }));
  const incoming = makeDatabase(round({ id: 'real-round', holes: full(), finished: true }));
  incoming.goals.score = 96;
  const merged = Core.mergeDatabases(existing, incoming);
  assert.equal(merged.rounds.length, 1);
  assert.equal(merged.currentRoundId, 'real-round');
  assert.equal(merged.goals.score, 96);
});

test('merged histories are capped before returning data that could not be reloaded', () => {
  const existing = makeDatabase(round({ place: '記録あり' }));
  for (let i = 1; i < 2000; i++) existing.rounds.push(round({ id: `round-${i}`, place: '履歴' }));
  const incoming = makeDatabase(round({ id: 'round-over-limit', holes: full(), finished: true }));
  assert.throws(() => Core.mergeDatabases(existing, incoming), /2000件/);
  assert.equal(existing.rounds.length, 2000);
  const update = makeDatabase(round({ id: 'round-1', place: '更新', updatedAt: '2026-11-02T00:00:00.000Z' }));
  const merged = Core.mergeDatabases(existing, update);
  assert.equal(merged.rounds.length, 2000);
  assert.equal(merged.rounds.find(r => r.id === 'round-1').place, '更新');
});

test('bunker counts and individual later OB details survive strict JSON without changing score or legacy IDs', () => {
  const old = round();
  old.holes.forEach(h => { delete h.bunker; delete h.laterOB; });
  delete old.courseStarts;
  const restored = Core.validateImport(makeDatabase(old));
  assert.equal(restored.rounds[0].holes[0].bunker, null);
  const data = round({holes: full({bunker: 2, obLater: 2, laterOB: [{direction:'left',club:'wood_ut'},{direction:'other',club:'wedge'}]})});
  const output = Core.validateImport(JSON.stringify(makeDatabase(data))).rounds[0];
  assert.deepEqual(output.holes[0].laterOB, data.holes[0].laterOB);
  assert.equal(output.holes[0].bunker, 2);
  assert.equal(Core.score(output.holes[0]), 5);
  for (const mutate of [h=>h.bunker=-1, h=>h.bunker=10, h=>h.laterOB.pop(), h=>h.laterOB[0].club='driver', h=>h.laterOB[0].direction='straight', h=>h.laterOB[0].direction=['left'], h=>h.laterOB[0].club=['iron']]) {
    const invalid = JSON.parse(JSON.stringify(makeDatabase(data))); mutate(invalid.rounds[0].holes[0]);
    assert.throws(()=>Core.validateImport(invalid));
  }
  const legacy = {date:old.date,place:old.place,holes:old.holes};
  const id = Core.migrate(legacy).rounds[0].id;
  legacy.holes[0].bunker=2;
  assert.equal(Core.migrate(legacy).rounds[0].id,id);
});

test('course numbers preserve playing order with IN first and independent custom starts', () => {
  const r = round({courseNames:['IN','OUT']});
  assert.deepEqual([0,8,9,17].map(i=>Core.holeNumber(r,i)),[10,18,1,9]);
  for(const starts of [[1,1],[10,1],[10,10]]) {
    const custom=round({courseNames:['東','西'],courseStarts:starts});
    const restored=Core.validateImport(makeDatabase(custom)).rounds[0];
    assert.deepEqual(restored.courseStarts,starts);
    assert.deepEqual([0,8,9,17].map(i=>Core.holeNumber(restored,i)),[starts[0],starts[0]+8,starts[1],starts[1]+8]);
  }
  const bad=makeDatabase(r);bad.rounds[0].courseStarts=[0,10];assert.throws(()=>Core.validateImport(bad));
});

test('penalty review tags separate penalties from other mistakes without inferring one-putt recovery', () => {
  const cases = [
    [hole({long:4,obTee:1}), ['OB']],
    [hole({long:5,putts:1,obTee:1}), ['OB','50yまで']],
    [hole({short:2,putts:1}), ['アプローチ2打以上']],
    [hole({putts:3}), ['3パット以上']],
    [hole({long:3,onePenalties:[{stage:'tee'}]}), ['ワンペナ']],
    [hole({long:3,onePenalties:[{stage:'long'}]}), ['ワンペナ']],
    [hole({short:2,onePenalties:[{stage:'short'}]}), ['ワンペナ']],
    [hole({short:3,onePenalties:[{stage:'short'}]}), ['ワンペナ','アプローチ2打以上']],
    [hole({short:3,obLater:1,laterOB:[{direction:null,club:null,stage:'short'}]}), ['OB']],
    [hole({long:4,obLater:1}), ['OB']],
    [hole({par:3,long:4,short:0,direct:true,obTee:1}), ['OB']],
    [hole({par:5,long:4,short:2,putts:3}), ['50yまで','アプローチ2打以上','3パット以上']],
  ];
  for (const [h,tags] of cases) {
    const before=JSON.stringify(h), review=Core.reviewHole(h);
    assert.equal(review.status,'ready');assert.deepEqual(review.tags,tags);
    assert.equal(review.score,Core.score(h));assert.equal(JSON.stringify(h),before);
    assert.ok(review.tags.every(t=>!t.includes('カバー')));
  }
  assert.equal(Core.reviewHole(hole({long:null,obTee:1})).status,'incomplete');
  for(const h of [hole({long:1,obTee:1}),hole({short:1,onePenalties:[{stage:'short'}]})]) {
    const r=Core.reviewHole(h);assert.equal(r.status,'invalid');assert.deepEqual(r.causes,[]);assert.ok(r.tags.includes('入力を確認'));
  }
});

test('penalty review filters completed holes by actual score and uses playing-order hole labels', () => {
  const r=round({courseNames:['IN','OUT'],holes:[
    hole({long:4,obTee:1}),hole({long:5,putts:1,obTee:1}),hole({short:2,putts:1}),
    hole({putts:3}),hole({long:3,onePenalties:[{stage:'long'}]}),hole({short:3,onePenalties:[{stage:'short'}]}),
    ...Array.from({length:12},()=>Core.blankHole())]});
  const summary=Core.reviewRound(r);
  assert.deepEqual(summary.rows.map(x=>x.number),[10,11,13,14,15]);
  assert.deepEqual([summary.penaltyOnly,summary.both,summary.mistakeOnly],[2,2,1]);
  assert.equal(Core.reviewRound(r,'triple').rows.length,3);
  assert.equal(Core.reviewRound(r,'all').rows.length,6);
  assert.equal(Core.reviewRound(r,'all').mistakeOnly,2);
  assert.equal(Core.reviewRound(round({holes:full()}),'all').noIssue,18);
});

test('one-penalty and per-OB stages round-trip strictly, while old data and legacy IDs remain compatible', () => {
  const old=round();old.holes.forEach(h=>delete h.onePenalties);
  const db=Core.validateImport(makeDatabase(old));assert.deepEqual(db.rounds[0].holes[0].onePenalties,[]);
  const h=hole({obLater:1,laterOB:[{direction:'left',club:'iron',stage:'short'}],onePenalties:[{stage:'tee'},{stage:'short'}]});
  const data=makeDatabase(round({holes:[h,...Array.from({length:17},()=>Core.blankHole())]}));
  assert.deepEqual(Core.validateImport(JSON.stringify(data)).rounds[0].holes[0],Core.normalizeHole(h));
  for(const mutate of [h=>h.onePenalties=null,h=>h.onePenalties=Array.from({length:10},()=>({stage:'long'})),h=>h.onePenalties=[{stage:'putts'}],h=>h.onePenalties=[{stage:['tee']}],h=>h.laterOB[0].stage='tee',h=>h.laterOB[0].stage=null]) {
    const invalid=JSON.parse(JSON.stringify(data));mutate(invalid.rounds[0].holes[0]);assert.throws(()=>Core.validateImport(invalid));
  }
  const legacy={date:old.date,place:old.place,holes:old.holes};const id=Core.migrate(legacy).rounds[0].id;
  legacy.holes[0].onePenalties=[{stage:'long'}];assert.equal(Core.migrate(legacy).rounds[0].id,id);
  const blank=Core.blankHole();blank.onePenalties.push({stage:'long'});assert.equal(Core.started(blank),true);
});

test('shared scorecard and review rules retain captured pre-refactor boundary behavior', () => {
  const fixtures = require('./fixtures/penalty-cases.json').cases;
  for (const { name, hole: h, expected } of fixtures) {
    const before = JSON.stringify(h);
    const review = Core.reviewHole(h);
    assert.equal(review.status, expected.status, `${name}: review status`);
    assert.equal(review.score, expected.score, `${name}: actual score`);
    assert.deepEqual(review.tags, expected.tags, `${name}: review tags`);
    assert.deepEqual(Core.penaltyAdjusted(h), expected.adjusted, `${name}: penalty adjustments`);
    for (const field of ['long', 'short', 'putts', 'ob', 'score']) {
      assert.equal(Core.scorecardWarning(h, field), expected.warnings[field], `${name}: ${field} warning`);
      assert.equal(Core.scorecardTone(h, field), expected.tones[field], `${name}: ${field} color`);
    }
    assert.equal(JSON.stringify(h), before, `${name}: source record is unchanged`);
  }
});

test('scorecard warnings retain partial/raw semantics independently of normalized review eligibility', () => {
  const raw = hole({ long: 3, short: 2, direct: true });
  // The historical color function uses the recorded direct flag, whereas a
  // normalized review repairs a contradictory direct flag before judging it.
  assert.equal(Core.scorecardWarning(raw, 'long'), false);
  assert.deepEqual(Core.reviewHole(raw).causes, ['50yまで', 'アプローチ2打以上']);
  const partial = hole({ long: null, putts: 3 });
  assert.equal(Core.reviewHole(partial).status, 'incomplete');
  assert.equal(Core.scorecardWarning(partial, 'putts'), true);
  assert.equal(Core.scorecardTone(partial, 'score'), '');
  assert.equal(Core.scorecardWarning(partial, 'head'), false);
  assert.equal(Core.scorecardTone(partial, 'head'), '');
});

test('one-penalty direction and club remain optional and round-trip without borrowing tee-shot details', () => {
  const legacy = hole({ tee: 'left', teeClub: 'driver', onePenalties: [{ stage: 'tee' }, { stage: 'short' }] });
  const before = JSON.stringify(legacy);
  assert.deepEqual(Core.normalizeHole(legacy).onePenalties, [{ stage: 'tee' }, { stage: 'short' }]);
  assert.equal(JSON.stringify(legacy), before);
  const entries = Object.keys(Core.CLUBS).map((club, index) => ({
    stage: ['tee', 'long', 'short'][index % 3], direction: ['left', 'right', 'other'][index % 3], club,
  }));
  entries.push({ stage: 'long', direction: null, club: null });
  const r = round({ holes: [hole({ onePenalties: entries }), ...Array.from({ length: 17 }, () => Core.blankHole())] });
  const restored = Core.validateImport(JSON.stringify(makeDatabase(r))).rounds[0];
  assert.deepEqual(restored.holes[0].onePenalties, entries);
  assert.equal(restored.holes[0].onePenalties[0].club, 'driver');
  assert.equal(Core.score(restored.holes[0]), 5);
  assert.deepEqual(Core.validateImport(makeDatabase(round({ holes: [legacy, ...Array.from({ length: 17 }, () => Core.blankHole())] }))).rounds[0].holes[0].onePenalties, legacy.onePenalties);
  assert.deepEqual(Core.normalizeHole(hole({ onePenalties: [{ stage: 'tee', direction: 'invalid', club: 'invalid' }] })).onePenalties,
    [{ stage: 'tee', direction: null, club: null }]);
});

test('one-penalty import rejects malformed explicit directions and clubs before merging saved data', () => {
  const data = makeDatabase(round({ holes: [hole({ onePenalties: [{ stage: 'long', direction: 'right', club: 'iron' }] }), ...Array.from({ length: 17 }, () => Core.blankHole())] }));
  for (const [key, badValues] of [['direction', ['straight', '', 'Left', ['left'], {}, true, 1]], ['club', ['putter', '', ['iron'], {}, true, 1]]]) {
    for (const value of badValues) {
      const invalid = JSON.parse(JSON.stringify(data));
      invalid.rounds[0].holes[0].onePenalties[0][key] = value;
      assert.throws(() => Core.validateImport(invalid), `${key}: ${JSON.stringify(value)}`);
      assert.throws(() => Core.mergeDatabases(data, invalid), `${key}: merge rejects ${JSON.stringify(value)}`);
    }
  }
  const newer = JSON.parse(JSON.stringify(data));
  newer.rounds[0].updatedAt = '2026-11-02T00:00:00.000Z';
  newer.rounds[0].holes[0].onePenalties[0] = { stage: 'long', direction: 'other', club: 'wedge' };
  const merged = Core.mergeDatabases(data, newer);
  assert.deepEqual(merged.rounds[0].holes[0].onePenalties, newer.rounds[0].holes[0].onePenalties);
  assert.deepEqual(data.rounds[0].holes[0].onePenalties, [{ stage: 'long', direction: 'right', club: 'iron' }]);
});

test('combined penalty comparison counts OB and one-penalty events once, including incomplete holes', () => {
  const holes = Array.from({ length: 18 }, () => Core.blankHole());
  holes[0] = hole({ long: 4, obTee: 2, obLater: 1, onePenalties: [{ stage: 'tee' }, { stage: 'long', direction: 'right', club: 'iron' }] });
  holes[1] = { ...Core.blankHole(), obTee: 1, onePenalties: [{ stage: 'short' }] };
  holes[9] = hole({ obLater: 1, onePenalties: [{ stage: 'tee' }, { stage: 'long' }, { stage: 'short' }] });
  const original = JSON.stringify(holes), partial = Core.analyze(holes);
  assert.equal(partial.done, 2);
  assert.equal(partial.score, 12);
  assert.equal(partial.obTotal, 5);
  assert.equal(partial.onePenaltyTotal, 6);
  assert.equal(partial.penaltyTotal, 11);
  assert.deepEqual(['all', 'out', 'in'].map(scope => Core.compare(holes, Core.DEFAULT_GOALS, scope).find(r => r.key === 'ob').actual), [11, 7, 4]);
  assert.equal(Core.compare(holes, Core.DEFAULT_GOALS)[1].diff, null);
  const completed = holes.map(h => ({ ...h, long: h.long ?? 2, short: h.short ?? 1, putts: h.putts ?? 2 }));
  const comparison = Core.compare(completed, Core.DEFAULT_GOALS)[1];
  assert.equal(comparison.key, 'ob');
  assert.equal(comparison.label, 'OB・ワンペナ回数');
  assert.equal(comparison.actual, 11);
  assert.equal(comparison.target, 2);
  assert.equal(comparison.diff, 9);
  assert.equal(comparison.good, false);
  assert.equal(JSON.stringify(holes), original);
  assert.equal(Core.analyze(full()).onePenaltyTotal, 0);
  assert.equal(Core.analyze(full()).penaltyTotal, 0);
});

test('one-penalty areas survive JSON round-trips without expanding OB directions or filling legacy details', () => {
  assert.deepEqual(Core.PENALTY_DIRECTIONS, { left: '左', right: '右', area: 'ワンペナ区域', other: 'その他' });
  assert.deepEqual(Core.OB_DIRECTIONS, { left: '左', right: '右', other: 'その他' });
  const entries = [
    { stage: 'tee', direction: 'area', club: 'driver' },
    { stage: 'long', direction: 'area', club: 'wood_ut' },
    { stage: 'short', direction: 'area', club: 'wedge' },
    { stage: 'tee' },
    { stage: 'long', direction: null, club: null },
  ];
  const original = makeDatabase(round({ holes: [hole({ onePenalties: entries }), ...full().slice(1)] }));
  const restored = Core.validateImport(JSON.stringify(original));
  assert.deepEqual(restored.rounds[0].holes[0].onePenalties, entries);
  assert.deepEqual(Core.mergeDatabases(original, restored).rounds[0].holes[0].onePenalties, entries);
  assert.equal(Core.score(restored.rounds[0].holes[0]), 5);
  for (const direction of ['area', 'pond']) {
    const invalid = JSON.parse(JSON.stringify(original));
    invalid.rounds[0].holes[0].obLater = 1;
    invalid.rounds[0].holes[0].laterOB = [{ direction, club: 'iron' }];
    assert.throws(() => Core.validateImport(invalid), /2打目以降OB詳細/);
  }
  const invalid = JSON.parse(JSON.stringify(original));
  invalid.rounds[0].holes[0].onePenalties[0].direction = 'pond';
  assert.throws(() => Core.validateImport(invalid), /ワンペナ方向/);
});

test('combined penalty stages and tee directions reconcile without inferring missing one-penalty directions', () => {
  const holes = [
    hole({ tee: 'left', obTee: 2, obLater: 1, onePenalties: [
      { stage: 'tee', direction: 'right' }, { stage: 'tee', direction: 'area' },
      { stage: 'long', direction: 'area' }, { stage: 'short', direction: 'right' },
    ] }),
    { ...Core.blankHole(), tee: 'right', obTee: 1, obLater: 2, onePenalties: [
      { stage: 'tee' }, { stage: 'tee', direction: null }, { stage: 'tee', direction: 'other' }, { stage: 'short', direction: 'area' },
    ] },
    hole({ tee: 'straight', obTee: 1, onePenalties: [{ stage: 'tee', direction: 'left' }] }),
  ];
  const before = JSON.stringify(holes), a = Core.analyze(holes);
  assert.equal(a.done, 2);
  assert.equal(a.score, 10);
  assert.equal(a.obTotal, 7);
  assert.equal(a.onePenaltyTotal, 9);
  assert.equal(a.penaltyTotal, 16);
  assert.equal(a.teePenaltyTotal, 10);
  assert.equal(a.laterPenaltyTotal, 6);
  assert.equal(a.teePenaltyTotal + a.laterPenaltyTotal, a.penaltyTotal);
  assert.deepEqual(a.teePenaltyDirection, { left: 3, right: 2, area: 1, other: 4 });
  assert.equal(Object.values(a.teePenaltyDirection).reduce((sum, n) => sum + n, 0), a.teePenaltyTotal);
  assert.deepEqual(a.laterPenaltyDirection, { left: 0, right: 1, area: 2, other: 3 });
  assert.equal(Object.values(a.laterPenaltyDirection).reduce((sum, n) => sum + n, 0), a.laterPenaltyTotal);
  assert.deepEqual(a.teeOBDirection, { left: 2, right: 1, other: 1 });
  assert.equal(JSON.stringify(holes), before);
  const blank = Core.analyze([]);
  assert.equal(blank.teePenaltyTotal, 0);
  assert.equal(blank.laterPenaltyTotal, 0);
  assert.deepEqual(blank.teePenaltyDirection, { left: 0, right: 0, area: 0, other: 0 });
  assert.deepEqual(blank.laterPenaltyDirection, { left: 0, right: 0, area: 0, other: 0 });
});

test('later directions include every OB and non-tee one-penalty without borrowing tee directions', () => {
  const holes = [
    hole({ tee: 'left', obTee: 1, obLater: 3, laterOB: [{ direction: 'left' }, { direction: 'right' }, { direction: null }],
      onePenalties: [{ stage: 'tee', direction: 'area' }, { stage: 'long', direction: 'area' }, { stage: 'short', direction: 'left' }] }),
    { ...Core.blankHole(), tee: 'right', obLater: 2,
      onePenalties: [{ stage: 'tee', direction: 'right' }, { stage: 'short', direction: null }, { stage: 'long' }] },
    hole({ obLater: 1, laterOB: [{ direction: 'other' }],
      onePenalties: [{ stage: 'short', direction: 'right' }, { stage: 'long', direction: 'area' }] }),
  ];
  const before = JSON.stringify(holes), a = Core.analyze(holes);
  assert.equal(a.done, 2);
  assert.equal(a.score, 10);
  assert.equal(a.obTotal, 7);
  assert.equal(a.onePenaltyTotal, 8);
  assert.equal(a.penaltyTotal, 15);
  assert.equal(a.teePenaltyTotal, 3);
  assert.equal(a.laterPenaltyTotal, 12);
  assert.deepEqual(a.teePenaltyDirection, { left: 1, right: 1, area: 1, other: 0 });
  assert.deepEqual(a.laterPenaltyDirection, { left: 2, right: 2, area: 2, other: 6 });
  const total = directions => Object.values(directions).reduce((sum, n) => sum + n, 0);
  assert.equal(total(a.laterPenaltyDirection), a.laterPenaltyTotal);
  assert.equal(total(a.teePenaltyDirection) + total(a.laterPenaltyDirection), a.penaltyTotal);
  assert.equal(JSON.stringify(holes), before);
});
