import copy
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from datetime import datetime

from openpyxl import Workbook, load_workbook

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('roundnote_excel', ROOT / 'scripts' / 'import_rounds.py')
excel = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(excel)


def make_round(identifier='round-one', day='2026-11-01'):
    return {'id': identifier, 'date': day, 'place': '東京ゴルフ場', 'active': 17,
            'finished': True, 'createdAt': day + 'T01:00:00.000Z', 'updatedAt': day + 'T02:00:00.000Z',
            'holes': [{'par': 4, 'long': 2, 'short': 1, 'putts': 2, 'obTee': 0,
                       'obLater': 0, 'direct': False, 'tee': 'straight', 'teeShort': False, 'approach': None}
                      for _ in range(18)]}


class ImportTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which('node'), 'Node.js is needed for cross-language parity')
    def test_shared_penalty_fixtures_match_excel_and_browser(self):
        cases = json.loads((ROOT / 'tests' / 'fixtures' / 'penalty-cases.json').read_text(encoding='utf-8'))['cases']
        script = """const fs = require('fs'), core = require('./roundnote-core.js');
const cases = JSON.parse(fs.readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(cases.map(({hole}) => {
  const review = core.reviewHole(hole);
  return {tags: review.status === 'incomplete' ? null : review.tags,
    adjusted: core.penaltyAdjusted(hole),
    warnings: Object.fromEntries(['long', 'short', 'putts'].map(field => [field, core.scorecardWarning(hole, field)]))};
})));"""
        browser = json.loads(subprocess.check_output(['node', '-e', script], input=json.dumps(cases).encode(), cwd=ROOT))
        for case, actual in zip(cases, browser):
            with self.subTest(case=case['name']):
                hole = excel.normalize_hole(case['hole'])
                original = copy.deepcopy(hole)
                expected = case['expected']
                tags = None if expected['status'] == 'incomplete' else expected['tags']
                warnings = {field: expected['warnings'][field] for field in ('long', 'short', 'putts')}
                self.assertEqual(excel.penalty_adjusted(hole), expected['adjusted'])
                self.assertEqual(excel.shot_warnings(hole), warnings)
                self.assertEqual(excel.review_hole(hole), tags)
                self.assertEqual({'tags': tags, 'adjusted': expected['adjusted'], 'warnings': warnings}, actual)
                self.assertEqual(hole, original)

    def test_one_penalty_shot_details_roundtrip_and_combined_counts_match_browser(self):
        record = make_round()
        record['holes'][0]['obTee'] = 1
        record['holes'][1].update(obLater=1, laterOB=[{'direction': 'right', 'club': 'iron'}])
        details = [
            {'stage': 'tee', 'club': 'driver', 'direction': 'left'},
            {'stage': 'short', 'club': 'wedge', 'direction': 'right'},
            {'stage': 'long', 'club': 'wood_ut', 'direction': 'other'},
            {'stage': 'long', 'club': None, 'direction': None},
            {'stage': 'long'},
        ]
        record['holes'][2]['onePenalties'] = details
        normalized = excel.normalize_round(record)
        self.assertEqual(normalized['holes'][2]['onePenalties'], details)
        self.assertNotIn('club', normalized['holes'][2]['onePenalties'][-1])
        data = {'schemaVersion': 2, 'currentRoundId': record['id'], 'goals': excel.DEFAULT_GOALS, 'rounds': [record]}
        script = "const c=require('./roundnote-core');const r=c.validateImport(JSON.parse(process.argv[1])).rounds[0];console.log(JSON.stringify({round:r,metrics:c.analyze(r.holes)}));"
        browser = json.loads(subprocess.check_output(['node', '-e', script, json.dumps(data)], cwd=ROOT, text=True))
        self.assertEqual(normalized, browser['round'])
        metrics = excel.analyze(normalized['holes'])
        self.assertEqual(metrics['obTotal'], 2)
        self.assertEqual(metrics['onePenaltyTotal'], 5)
        self.assertEqual(metrics['penaltyTotal'], 7)
        self.assertEqual(metrics['score'], 90)
        for field in ('obTotal', 'onePenaltyTotal', 'penaltyTotal'):
            self.assertEqual(metrics[field], browser['metrics'][field])
        second = make_round('round-two', '2026-11-02')
        second['holes'][0]['onePenalties'] = [{'stage': 'tee'}, {'stage': 'long'}]
        excel.write_workbook([normalized, excel.normalize_round(second)], self.output)
        values = load_workbook(self.output, data_only=True)
        self.assertEqual(values[excel.HISTORY]['M2'].value, 2)
        self.assertEqual(values[excel.HISTORY]['AK1'].value, 'ワンペナ回数')
        self.assertEqual(values[excel.HISTORY]['AK2'].value, 5)
        self.assertEqual(values[excel.HISTORY]['AL1'].value, 'OB・ワンペナ合計')
        self.assertEqual(values[excel.HISTORY]['AL2'].value, 7)
        self.assertEqual(values[excel.HISTORY]['AL3'].value, 2)
        self.assertIn('ティーショット/ドライバー/左', values[excel.DETAIL]['AH4'].value)
        self.assertIn('アプローチ/ウェッジ/右', values[excel.DETAIL]['AH4'].value)
        self.assertEqual(values[excel.DASHBOARD]['B7'].value, 4.5)
        self.assertEqual(values[excel.DASHBOARD]['D19'].value, 7)
        self.assertEqual(values[excel.DASHBOARD]['D20'].value, 2)
        self.assertEqual(values[excel.DASHBOARD]['A7'].value, 'OB・ワンペナ（回）')
        values.close()
        formulas = load_workbook(self.output)
        self.assertEqual(formulas[excel.HISTORY]['AL2'].value, '=SUM(M2,AK2)')
        self.assertIn("'ラウンド履歴'!AL2", formulas[excel.DASHBOARD]['B7'].value)
        self.assertEqual(formulas[excel.DASHBOARD]['D19'].value, "='ラウンド履歴'!AL2")
        formulas.close()
        self.assertEqual(excel.previous_rounds(self.output)[0], normalized)
        partial = copy.deepcopy(normalized)
        partial['holes'][2]['putts'] = None
        self.assertEqual(excel.analyze(partial['holes'])['penaltyTotal'], 7)

    def test_penalty_area_and_stage_direction_breakdown_survive_excel(self):
        record = make_round()
        record['holes'][0].update(tee='left', obTee=2, obLater=1,
                                 laterOB=[{'direction': 'right', 'club': 'iron'}],
                                 onePenalties=[{'stage': 'tee', 'direction': 'area', 'club': 'driver'},
                                               {'stage': 'tee'},
                                               {'stage': 'long', 'direction': 'right'},
                                               {'stage': 'short', 'direction': 'area'}])
        record['holes'][1].update(tee='right', obTee=1,
                                 onePenalties=[{'stage': 'tee', 'direction': 'left'},
                                               {'stage': 'tee', 'direction': 'right'},
                                               {'stage': 'tee', 'direction': None}])
        normalized = excel.normalize_round(record)
        original = copy.deepcopy(normalized)
        metrics = excel.analyze(normalized['holes'])
        self.assertEqual(metrics['obTotal'], 4)
        self.assertEqual(metrics['penaltyTotal'], 11)
        self.assertEqual(metrics['teePenaltyTotal'], 8)
        self.assertEqual(metrics['laterPenaltyTotal'], 3)
        self.assertEqual(metrics['teePenaltyDirection'], {'left': 3, 'right': 2, 'area': 1, 'other': 2})
        self.assertEqual(sum(metrics['teePenaltyDirection'].values()), metrics['teePenaltyTotal'])
        self.assertEqual(metrics['teePenaltyTotal'] + metrics['laterPenaltyTotal'], metrics['penaltyTotal'])
        self.assertEqual(normalized, original)
        script = "const c=require('./roundnote-core');const r=c.validateImport(JSON.parse(process.argv[1])).rounds[0];console.log(JSON.stringify(c.analyze(r.holes)));"
        payload = {'schemaVersion': 2, 'currentRoundId': record['id'], 'goals': excel.DEFAULT_GOALS, 'rounds': [record]}
        browser = json.loads(subprocess.check_output(['node', '-e', script, json.dumps(payload)], cwd=ROOT, text=True))
        for field in ('teePenaltyTotal', 'laterPenaltyTotal', 'teePenaltyDirection', 'penaltyTotal', 'teeOBDirection'):
            self.assertEqual(metrics[field], browser[field], field)
        excel.write_workbook([normalized], self.output)
        values = load_workbook(self.output, data_only=True)
        history, detail, dashboard = (values[name] for name in (excel.HISTORY, excel.DETAIL, excel.DASHBOARD))
        self.assertEqual([history.cell(2, col).value for col in range(39, 45)], [8, 3, 3, 2, 1, 2])
        self.assertEqual([history.cell(2, col).value for col in (13, 14, 15, 16, 17, 18)], [4, 3, 1, 2, 1, 0])
        self.assertEqual([detail.cell(2, col).value for col in range(36, 42)], [4, 3, 2, 0, 1, 1])
        self.assertIn('ティーショット/ドライバー/ワンペナ区域', detail['AH2'].value)
        self.assertEqual([dashboard.cell(19, col).value for col in range(4, 13)], [11, 3, 2, 1, 2, 0, 2, 1, 0])
        self.assertEqual(dashboard['G18'].value, 'ティーOB・ワンペナ区域')
        self.assertEqual(history.cell(1, excel.JSON_COLUMN).value, excel.JSON_HEADER)
        values.close()
        formulas = load_workbook(self.output)
        self.assertEqual(formulas[excel.HISTORY]['AM2'].value, "=SUM('ホール別記録'!$AJ$2:$AJ$19)")
        self.assertEqual(formulas[excel.DASHBOARD]['G19'].value, "='ラウンド履歴'!AQ2")
        self.assertEqual(formulas[excel.DASHBOARD]['I19'].value, "='ラウンド履歴'!AS2")
        self.assertEqual(len(formulas[excel.DASHBOARD]._charts[1].series), 4)
        self.assertEqual(len(formulas[excel.DASHBOARD]._charts[2].series), 4)
        formulas.close()
        self.assertEqual(excel.previous_rounds(self.output)[0], normalized)
        partial = copy.deepcopy(normalized)
        partial['holes'][2].update(putts=None, tee=None, obTee=1, onePenalties=[{'stage': 'tee', 'direction': 'area'}])
        metrics = excel.analyze(partial['holes'])
        self.assertEqual(metrics['penaltyTotal'], 13)
        self.assertEqual(metrics['teePenaltyTotal'], 10)
        self.assertEqual(metrics['teePenaltyDirection'], {'left': 3, 'right': 2, 'area': 2, 'other': 3})

    def test_later_penalty_directions_match_browser_and_excel_without_losing_unknowns(self):
        record = make_round()
        record['holes'][0].update(tee='left', obTee=1, obLater=3,
                                 laterOB=[{'direction': 'left', 'club': 'iron'},
                                          {'direction': 'right', 'club': 'wedge'},
                                          {'direction': None, 'club': None}],
                                 onePenalties=[{'stage': 'tee', 'direction': 'area'},
                                               {'stage': 'long', 'direction': 'left'},
                                               {'stage': 'short', 'direction': 'area'},
                                               {'stage': 'long', 'direction': 'other'},
                                               {'stage': 'short'},
                                               {'stage': 'long', 'direction': None}])
        # Historical later OBs without details count as unknown, never borrowing tee direction.
        record['holes'][1].update(tee='right', obLater=1)
        normalized = excel.normalize_round(record)
        expected = {'left': 2, 'right': 1, 'area': 1, 'other': 5}
        metrics = excel.analyze(normalized['holes'])
        self.assertEqual(metrics['laterPenaltyDirection'], expected)
        self.assertEqual(sum(expected.values()), metrics['laterPenaltyTotal'])
        self.assertEqual(sum(metrics['teePenaltyDirection'].values()) + sum(expected.values()), metrics['penaltyTotal'])
        script = "const c=require('./roundnote-core');console.log(JSON.stringify(c.analyze(JSON.parse(process.argv[1]))));"
        browser = json.loads(subprocess.check_output(['node', '-e', script, json.dumps(normalized['holes'])], cwd=ROOT, text=True))
        for field in ('laterPenaltyDirection', 'laterPenaltyTotal', 'teePenaltyDirection', 'penaltyTotal'):
            self.assertEqual(metrics[field], browser[field], field)
        partial = copy.deepcopy(normalized)
        partial['holes'][0]['putts'] = None
        self.assertEqual(excel.analyze(partial['holes'])['laterPenaltyDirection'], expected)
        excel.write_workbook([normalized], self.output)
        values = load_workbook(self.output, data_only=True)
        history, detail, dashboard = (values[name] for name in (excel.HISTORY, excel.DETAIL, excel.DASHBOARD))
        self.assertEqual([history.cell(2, col).value for col in range(45, 49)], list(expected.values()))
        self.assertEqual([detail.cell(2, col).value for col in range(42, 46)], [2, 1, 1, 4])
        self.assertEqual([detail.cell(3, col).value for col in range(42, 46)], [0, 0, 0, 1])
        self.assertEqual([dashboard.cell(19, col).value for col in range(9, 13)], list(expected.values()))
        self.assertEqual(sum(dashboard.cell(19, col).value for col in range(5, 13)), dashboard['D19'].value)
        self.assertEqual(dashboard['K18'].value, '2打目以降OB・ワンペナ区域')
        self.assertEqual([dashboard.cell(19, col).value for col in range(13, 17)],
                         [metrics['teeShortRate'], metrics['approachRate'], metrics['putts'], metrics['bogeyRate']])
        self.assertTrue(history.column_dimensions['AZ'].hidden)
        self.assertEqual(history['AZ1'].value, excel.JSON_HEADER)
        values.close()
        formulas = load_workbook(self.output)
        history, dashboard = formulas[excel.HISTORY], formulas[excel.DASHBOARD]
        self.assertEqual([history.cell(2, col).value for col in range(45, 49)],
                         ["=SUM('ホール別記録'!$%s$2:$%s$19)" % (col, col) for col in ('AP', 'AQ', 'AR', 'AS')])
        self.assertEqual([dashboard.cell(19, col).value for col in range(9, 17)],
                         ["='ラウンド履歴'!%s2" % col for col in ('AS', 'AT', 'AU', 'AV', 'V', 'Y', 'L', 'AA')])
        self.assertEqual(len(dashboard._charts[1].series), 4)
        self.assertEqual(len(dashboard._charts[2].series), 4)
        self.assertEqual(dashboard._charts[2].series[0].title.v, '2打目以降OB・ワンペナ左')
        formulas.close()
        self.assertEqual(excel.previous_rounds(self.output)[0], normalized)

    def test_penalty_area_is_not_an_ob_direction(self):
        record = make_round()
        record['holes'][0]['onePenalties'] = [{'stage': 'tee', 'direction': 'area'}]
        self.assertEqual(excel.normalize_round(record)['holes'][0]['onePenalties'][0]['direction'], 'area')
        for invalid in ('pond', 'penalty_area', ['area'], {'area': True}):
            record['holes'][0]['onePenalties'][0]['direction'] = invalid
            with self.subTest(direction=invalid), self.assertRaises(ValueError):
                excel.normalize_round(record)
        record['holes'][0]['onePenalties'][0]['direction'] = 'area'
        record['holes'][0].update(obLater=1, laterOB=[{'direction': 'area', 'club': 'iron'}])
        with self.assertRaises(ValueError):
            excel.normalize_round(record)

    def test_one_penalty_optional_shot_fields_validate_without_guessing_legacy_values(self):
        record = make_round()
        record['holes'][0]['onePenalties'] = [{'stage': 'tee'}, {'stage': 'long', 'direction': None, 'club': None}]
        normalized = excel.normalize_round(record)
        self.assertEqual(normalized['holes'][0]['onePenalties'], record['holes'][0]['onePenalties'])
        for field, bad_values in [('direction', ['straight', '', False, 0, ['left'], {}]), ('club', ['putter', '', False, 0, ['driver'], {}])]:
            for value in bad_values:
                invalid = copy.deepcopy(record)
                invalid['holes'][0]['onePenalties'][0][field] = value
                with self.subTest(field=field, value=value):
                    with self.assertRaises(ValueError):
                        excel.normalize_round(invalid)
        for club in excel.CLUBS:
            record['holes'][0]['onePenalties'] = [{'stage': 'tee', 'club': club, 'direction': 'left'}]
            self.assertEqual(excel.normalize_round(record)['holes'][0]['onePenalties'][0]['club'], club)

    def test_penalty_events_and_review_survive_excel_and_match_browser(self):
        record = make_round()
        h = record['holes'][0]
        h.update(long=3, short=3, obLater=1, laterOB=[{'direction': 'right', 'club': 'wedge', 'stage': 'short'}], onePenalties=[{'stage': 'tee'}])
        normalized = excel.normalize_round(record)
        data = {'schemaVersion': 2, 'currentRoundId': record['id'], 'goals': excel.DEFAULT_GOALS, 'rounds': [record]}
        js = "const c=require('./roundnote-core');const r=c.validateImport(JSON.parse(process.argv[1])).rounds[0];console.log(JSON.stringify({round:r,tags:c.reviewHole(r.holes[0]).tags}));"
        browser = json.loads(subprocess.check_output(['node', '-e', js, json.dumps(data)], cwd=ROOT, text=True))
        self.assertEqual(normalized, browser['round'])
        self.assertEqual(excel.review_hole(normalized['holes'][0]), browser['tags'])
        self.assertEqual(browser['tags'], ['OB', 'ワンペナ'])
        excel.write_workbook([normalized], self.output)
        book = load_workbook(self.output, data_only=True)
        self.assertEqual(book[excel.DETAIL]['AG2'].value, 1)
        self.assertIn('ティーショット', book[excel.DETAIL]['AH2'].value)
        self.assertEqual(book[excel.DETAIL]['AI2'].value, 'OB・ワンペナ')
        self.assertIn('アプローチ', book[excel.DETAIL]['AF2'].value)
        book.close()
        restored = excel.previous_rounds(self.output)[0]
        self.assertEqual(restored, normalized)
        for key, val in [('onePenalties', None), ('onePenalties', [{'stage': 'putts'}]), ('onePenalties', [{'stage': ['tee']}]), ('onePenalties', [{'stage': 'long'}] * 10), ('laterOB', [{'direction': None, 'club': None, 'stage': 'tee'}])]:
            invalid = json.loads(json.dumps(record)); invalid['holes'][0][key] = val
            with self.assertRaises(ValueError):
                excel.normalize_round(invalid)

    def test_hole_details_and_in_first_numbering_survive_workbook_updates(self):
        record = make_round()
        record['courseNames'] = ['IN', 'OUT']
        h = record['holes'][0]
        h.update(bunker=2, obLater=2, laterOB=[{'direction': 'left', 'club': 'wood_ut'}, {'direction': 'right', 'club': 'wedge'}])
        normalized = excel.normalize_round(record)
        excel.write_workbook([normalized], self.output)
        book = load_workbook(self.output, data_only=True)
        detail = book[excel.DETAIL]
        self.assertEqual([detail.cell(row, 4).value for row in (2, 10, 11, 19)], [10, 18, 1, 9])
        self.assertEqual(detail['AE2'].value, 2)
        self.assertIn('ウッド・ユーティリティ/左', detail['AF2'].value)
        book.close()
        restored = excel.previous_rounds(self.output)[0]
        self.assertEqual(restored['holes'][0]['laterOB'], h['laterOB'])
        self.assertEqual(restored['holes'][0]['bunker'], 2)
        record['courseNames'] = ['東', '西']
        record['courseStarts'] = [1, 1]
        normalized = excel.normalize_round(record)
        self.assertEqual(normalized['courseStarts'], [1, 1])
        core = "const c=require('./roundnote-core');const r=c.validateImport(JSON.parse(process.argv[1])).rounds[0];console.log(JSON.stringify(r));"
        data = {'schemaVersion': 2, 'goals': excel.DEFAULT_GOALS, 'currentRoundId': record['id'], 'rounds': [record]}
        js = json.loads(subprocess.check_output(['node', '-e', core, json.dumps(data)], cwd=ROOT, text=True))
        self.assertEqual(normalized, js)
        for key, value in [('bunker', -1), ('laterOB', []), ('laterOB', [{'direction': 'left', 'club': 'driver'}, {'direction': None, 'club': None}])]:
            invalid = json.loads(json.dumps(record))
            invalid['holes'][0][key] = value
            with self.assertRaises(ValueError):
                excel.normalize_round(invalid)

    def test_custom_half_names_roundtrip_and_totals_use_position_not_labels(self):
        record = make_round()
        # Same names, formula prefixes and wildcard characters must remain literal.
        for names in (['IN', 'OUT'], ['東', '西'], ['=*同名?', '=*同名?']):
            record['courseNames'] = names
            for h in record['holes'][9:]:
                h['long'] = 3
            normalized = excel.normalize_round(record)
            excel.write_workbook([normalized], self.output)
            workbook = load_workbook(self.output, data_only=True)
            self.assertEqual(workbook[excel.DETAIL]['E2'].value, names[0])
            self.assertEqual(workbook[excel.DETAIL]['E11'].value, names[1])
            self.assertEqual(workbook[excel.HISTORY]['AE2'].value, 45)
            self.assertEqual(workbook[excel.HISTORY]['AF2'].value, 54)
            self.assertEqual(workbook[excel.HISTORY]['AI2'].value, names[0])
            self.assertEqual(workbook[excel.HISTORY]['AJ2'].value, names[1])
            workbook.close()
            formulas = load_workbook(self.output)
            self.assertEqual(formulas[excel.DETAIL]['E2'].data_type, 's')
            self.assertNotIn('SUMIFS', formulas[excel.HISTORY]['AE2'].value)
            self.assertIn('$Q$2:$Q$10', formulas[excel.HISTORY]['AE2'].value)
            self.assertIn('$Q$11:$Q$19', formulas[excel.HISTORY]['AF2'].value)
            formulas.close()
            self.assertEqual(excel.previous_rounds(self.output)[0]['courseNames'], names)
        for names in (None, [], ['東'], ['東', 3], ['東', ''], ['東', 'a' * 21]):
            record['courseNames'] = names
            with self.assertRaises(ValueError):
                excel.normalize_round(record)

    def test_old_goals_and_unnamed_courses_remain_compatible(self):
        record = make_round()
        data = {'schemaVersion': 2, 'currentRoundId': record['id'], 'rounds': [record], 'goals': {**excel.DEFAULT_GOALS, 'long': 40}}
        self.assertEqual(excel.read_json(data)[0]['courseNames'], ['OUT', 'IN'])
        del data['goals']['long']
        self.assertEqual(excel.read_json(data)[0]['courseNames'], ['OUT', 'IN'])

    def test_tee_club_column_and_canonical_backup_preserve_all_four_choices(self):
        record = make_round()
        clubs = list(excel.CLUBS)
        for index, club in enumerate(clubs):
            record['holes'][index]['teeClub'] = club
        self.write_json([record])
        excel.import_file(self.source, self.output)
        workbook = load_workbook(self.output, data_only=True)
        for index, club in enumerate(clubs):
            self.assertEqual(workbook[excel.DETAIL].cell(index + 2, 30).value, excel.CLUBS[club])
        self.assertIsNone(workbook[excel.DETAIL].cell(6, 30).value)
        canonical = json.loads(workbook[excel.HISTORY].cell(2, excel.JSON_COLUMN).value)
        self.assertEqual(canonical['holes'][0]['teeClub'], 'driver')
        workbook.close()
        self.assertEqual(excel.import_file(self.source, self.output), 1)
        record['holes'][0]['teeClub'] = 'putter'
        with self.assertRaises(ValueError):
            excel.normalize_round(record)

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='roundnote-test-')
        self.directory = Path(self.temporary.name)
        self.source = self.directory / 'rounds.json'
        self.output = self.directory / 'rounds.xlsx'

    def tearDown(self):
        self.temporary.cleanup()

    def write_json(self, rounds):
        self.source.write_text(json.dumps({'schemaVersion': 2, 'currentRoundId': rounds[0]['id'], 'goals': excel.DEFAULT_GOALS, 'rounds': rounds}, ensure_ascii=False), encoding='utf-8')

    def test_upsert_and_older_data_cannot_duplicate_or_revert(self):
        record = make_round()
        self.write_json([record])
        self.assertEqual(excel.import_file(self.source, self.output), 1)
        self.assertEqual(excel.import_file(self.source, self.output), 1)
        updated = copy.deepcopy(record)
        updated['holes'][0]['long'] = 3
        updated['updatedAt'] = '2026-11-02T02:00:00.000Z'
        self.write_json([updated])
        excel.import_file(self.source, self.output)
        self.write_json([record])
        excel.import_file(self.source, self.output)
        workbook = load_workbook(self.output, data_only=True)
        self.assertEqual(workbook[excel.HISTORY].max_row, 2)
        self.assertEqual(workbook[excel.DETAIL].max_row, 19)
        self.assertEqual(workbook[excel.HISTORY]['H2'].value, 91)
        self.assertEqual(workbook[excel.DETAIL]['G2'].value, 3)
        workbook.close()

    def test_formulas_cached_values_charts_and_three_sheets(self):
        record = make_round()
        record['holes'][0].update(direct=True, short=0, obTee=2, tee='left', teeShort=True)
        record['holes'][1].update(short=2, obLater=1, tee='right')
        record['holes'][2].update(putts=3)
        self.write_json([record])
        excel.import_file(self.source, self.output)
        workbook = load_workbook(self.output, data_only=True)
        self.assertEqual(workbook.sheetnames, [excel.DASHBOARD, excel.HISTORY, excel.DETAIL])
        history = workbook[excel.HISTORY]
        self.assertEqual(history['H2'].value, 91)
        self.assertEqual(history['M2'].value, 3)
        self.assertEqual(history['P2'].value, 2)
        self.assertEqual(history['Q2'].value, 0)
        self.assertEqual(history['W2'].value, 17)
        self.assertEqual(history['X2'].value, 1)
        self.assertAlmostEqual(history['Y2'].value, 1 / 17)
        self.assertEqual(history['AD2'].value, 1)
        self.assertEqual(history['AB2'].value, 1)
        self.assertAlmostEqual(history['AC2'].value, 1 / 18)
        self.assertIsInstance(history['B2'].value, datetime)
        self.assertTrue(history.column_dimensions['AZ'].hidden)
        self.assertEqual(len(workbook[excel.DASHBOARD]._charts), 7)
        workbook.close()
        formulas = load_workbook(self.output, data_only=False)
        self.assertTrue(formulas[excel.HISTORY]['Y2'].value.startswith('=IF('))
        self.assertTrue(formulas[excel.DASHBOARD]['B9'].value.startswith('=IF('))
        self.assertIn("'分析ダッシュボード'!", formulas[excel.DASHBOARD]._charts[0].series[0].val.numRef.f)
        self.assertEqual(formulas[excel.DASHBOARD]._charts[1].series[0].title.v, 'ティーOB・ワンペナ左')
        formulas.close()

    def test_no_eligible_approaches_are_blank_not_zero(self):
        record = make_round()
        for hole in record['holes']:
            hole.update(short=0, direct=True)
        self.write_json([record])
        excel.import_file(self.source, self.output)
        workbook = load_workbook(self.output, data_only=True)
        self.assertEqual(workbook[excel.HISTORY]['W2'].value, 0)
        self.assertIsNone(workbook[excel.HISTORY]['Y2'].value)
        self.assertIsNone(workbook[excel.DASHBOARD]['B9'].value)
        self.assertEqual(workbook[excel.HISTORY]['AC2'].value, 1)
        workbook.close()

    def test_legacy_unknown_short_flags_are_preserved_and_excluded_from_rate(self):
        legacy = make_round()
        for key in ('id', 'createdAt', 'updatedAt', 'finished'):
            legacy.pop(key)
        for hole in legacy['holes']:
            hole.pop('teeShort')
            hole['tee'] = 'good'
        record = excel.read_json(legacy)[0]
        metrics = excel.analyze(record['holes'])
        self.assertEqual(metrics['teeRecorded'], 18)
        self.assertEqual(metrics['teeShortRecorded'], 0)
        self.assertIsNone(metrics['teeShortRate'])
        self.assertTrue(all(h['teeShort'] is None for h in record['holes']))
        self.write_json([record])
        excel.import_file(self.source, self.output)
        workbook = load_workbook(self.output, data_only=True)
        self.assertEqual(workbook[excel.HISTORY]['U2'].value, 18)
        self.assertEqual(workbook[excel.HISTORY]['AH2'].value, 0)
        self.assertIsNone(workbook[excel.HISTORY]['V2'].value)
        self.assertIsNone(workbook[excel.DETAIL]['K2'].value)
        self.assertIsNone(workbook[excel.DASHBOARD]['B8'].value)
        workbook.close()
        for hole in record['holes'][9:]:
            hole['teeShort'] = False
        record['holes'][17]['teeShort'] = True
        record['updatedAt'] = '2026-11-02T03:00:00.000Z'
        self.write_json([record])
        excel.import_file(self.source, self.output)
        workbook = load_workbook(self.output, data_only=True)
        self.assertEqual(workbook[excel.HISTORY]['AH2'].value, 9)
        self.assertAlmostEqual(workbook[excel.HISTORY]['V2'].value, 1 / 9)
        self.assertAlmostEqual(workbook[excel.DASHBOARD]['B8'].value, 1 / 9)
        workbook.close()

    def test_weighted_rates_and_only_finished_full_rounds_in_dashboard(self):
        one = make_round('one', '2026-11-01')
        for hole in one['holes']:
            hole.update(short=0, direct=True, tee=None)
        one['holes'][0].update(short=1, direct=False, teeShort=True)
        two = make_round('two', '2026-11-02')
        for hole in two['holes'][:9]:
            hole['short'] = 2
        partial = make_round('partial', '2026-11-03')
        partial['holes'][1]['putts'] = None
        unfinished = make_round('unfinished', '2026-11-04')
        unfinished['finished'] = False
        self.write_json([one, two, partial, unfinished])
        excel.import_file(self.source, self.output)
        workbook = load_workbook(self.output, data_only=True)
        dashboard = workbook[excel.DASHBOARD]
        self.assertAlmostEqual(dashboard['B8'].value, 1 / 19)
        self.assertAlmostEqual(dashboard['B9'].value, 9 / 19)
        self.assertEqual(dashboard['A19'].value, '2026-11-01')
        self.assertEqual(dashboard['A20'].value, '2026-11-02')
        self.assertIsNone(dashboard['A21'].value)
        self.assertIsNone(dashboard['C6'].value)
        self.assertIsNone(dashboard['D6'].value)
        self.assertEqual(workbook[excel.HISTORY].max_row, 5)
        workbook.close()

    def test_latest_five_compared_to_previous_five(self):
        records = [make_round(str(index), f'2026-11-{index + 1:02}') for index in range(11)]
        for index, record in enumerate(records):
            record['holes'][0]['long'] = index + 1
        self.write_json(records)
        excel.import_file(self.source, self.output)
        workbook = load_workbook(self.output, data_only=True)
        dashboard = workbook[excel.DASHBOARD]
        self.assertEqual(dashboard['B6'].value, 97)
        self.assertEqual(dashboard['C6'].value, 92)
        self.assertEqual(dashboard['D6'].value, 5)
        workbook.close()

    def test_legacy_id_matches_browser_and_unentered_values_remain_null(self):
        raw = make_round()
        raw['active'] = 2
        raw['view'] = 'result'
        for hole in raw['holes']:
            hole['tee'] = 'good'
        for key in ('id', 'createdAt', 'updatedAt', 'finished'):
            raw.pop(key)
        imported = excel.read_json(raw)[0]
        self.assertEqual(imported['id'], 'legacy-308b0825')
        self.assertEqual(imported['holes'][0]['tee'], 'straight')
        raw['holes'][0]['putts'] = None
        self.assertIsNone(excel.read_json(raw)[0]['holes'][0]['putts'])
        raw['holes'][0]['putts'] = 0
        self.assertEqual(excel.read_json(raw)[0]['holes'][0]['putts'], 0)

    def test_invalid_input_and_unrelated_workbooks_are_not_overwritten(self):
        record = make_round()
        self.write_json([record])
        excel.import_file(self.source, self.output)
        original = self.output.read_bytes()
        for payload in ({'schemaVersion': 99, 'rounds': []}, {'schemaVersion': 2, 'rounds': [record, record]}):
            self.source.write_text(json.dumps(payload), encoding='utf-8')
            with self.assertRaises(ValueError):
                excel.import_file(self.source, self.output)
            self.assertEqual(self.output.read_bytes(), original)
        record['holes'][0]['putts'] = -1
        self.write_json([record])
        with self.assertRaises(ValueError):
            excel.import_file(self.source, self.output)
        other = self.directory / 'unrelated.xlsx'
        wb = Workbook()
        wb.save(other)
        wb.close()
        self.write_json([make_round()])
        with self.assertRaises(ValueError):
            excel.import_file(self.source, other)

    def test_course_names_are_literal_not_excel_formulas(self):
        record = make_round()
        record['place'] = '=HYPERLINK("https://example.com")'
        self.write_json([record])
        excel.import_file(self.source, self.output)
        workbook = load_workbook(self.output, data_only=False)
        self.assertEqual(workbook[excel.HISTORY]['C2'].data_type, 's')
        self.assertEqual(workbook[excel.DETAIL]['C2'].data_type, 's')
        workbook.close()

    def test_equal_timestamp_preserves_existing_round_and_legacy_v1_is_accepted(self):
        record = make_round()
        changed = copy.deepcopy(record)
        changed['holes'][0]['long'] = 5
        self.assertEqual(excel.upsert([record], [changed])[0]['holes'][0]['long'], 2)
        legacy = copy.deepcopy(record)
        legacy['schemaVersion'] = 1
        legacy['holes'][0]['tee'] = 'good'
        imported = excel.read_json(legacy)[0]
        self.assertEqual(imported['id'], record['id'])
        self.assertEqual(imported['holes'][0]['tee'], 'straight')
        first = make_round('first')
        later = make_round('later')
        first['createdAt'] = '2026-11-01T08:00:00+09:00'
        later['createdAt'] = '2026-11-01T00:30:00Z'
        self.assertEqual([r['id'] for r in excel.upsert([], [later, first])], ['first', 'later'])
        changed['updatedAt'] = '2026-11-01T02:00:00.000999Z'
        self.assertEqual(excel.upsert([record], [changed])[0]['holes'][0]['long'], 2)

    @unittest.skipUnless(shutil.which('node'), 'Node.js is needed for cross-language parity')
    def test_statistics_match_browser_core(self):
        record = make_round()
        record['holes'][0].update(short=0, direct=True, tee='left', teeShort=True, obTee=2)
        record['holes'][1].update(short=2, tee=None, teeShort=True, obTee=1, obLater=1)
        record['holes'][2].update(putts=None, tee='right', obTee=1)
        record['holes'][3]['teeShort'] = None
        script = 'const fs=require("fs"),c=require("./roundnote-core.js");process.stdout.write(JSON.stringify(c.analyze(JSON.parse(fs.readFileSync(0,"utf8")))));'
        actual = json.loads(subprocess.check_output(['node', '-e', script], input=json.dumps(record['holes']).encode(), cwd=ROOT))
        expected = excel.analyze(record['holes'])
        for key in ('done', 'score', 'long', 'short', 'putts', 'par', 'teeOB', 'lateOB', 'obTotal', 'bon', 'threePutts', 'approachAttempts', 'approachMisses', 'directCount', 'teeRecorded', 'teeShortRecorded', 'teeShortCount', 'teeDirectionRecorded', 'teeOBDirection'):
            self.assertEqual(expected[key], actual[key], key)
        for key in ('bogeyRate', 'approachRate', 'directRate', 'teeShortRate'):
            self.assertAlmostEqual(expected[key], actual[key] / 100, msg=key)
        legacy = make_round()
        for key in ('id', 'createdAt', 'updatedAt', 'finished'):
            legacy.pop(key)
        for hole in legacy['holes']:
            hole.pop('teeShort')
            hole['tee'] = 'good'
        migration = 'const fs=require("fs"),c=require("./roundnote-core.js");const raw=JSON.parse(fs.readFileSync(0,"utf8"));process.stdout.write(JSON.stringify(c.validateImport(raw).rounds[0]));'
        browser_round = json.loads(subprocess.check_output(['node', '-e', migration], input=json.dumps(legacy).encode(), cwd=ROOT))
        self.assertEqual(excel.read_json(legacy)[0], browser_round)


if __name__ == '__main__':
    unittest.main()
