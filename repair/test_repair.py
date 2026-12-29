"""Tests for repair.py with small PDFs made on the spot. See "Tests" in README.md."""
import pathlib
import tempfile
import unittest

import pikepdf
from pikepdf import Array, Dictionary, Name, String

import repair
import review


def make(path, text='The report is for you and it is about the work that we do with this team.', **root):
    pdf = pikepdf.new()
    page = pdf.add_blank_page(page_size=(600, 300))
    page.obj.Resources = Dictionary(Font=Dictionary(F1=pdf.make_indirect(Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica))))
    page.obj.Contents = pdf.make_stream(f'BT /F1 12 Tf 40 200 Td ({text}) Tj ET'.encode() if text else b'0 0 50 50 re f')
    link = Dictionary(Type=Name.Annot, Subtype=Name.Link, Rect=Array([38, 195, 95, 214]), A=Dictionary(S=Name.URI, URI=String('https://example.com')))
    page.obj.Annots = Array([pdf.make_indirect(link), pdf.make_indirect(Dictionary(Type=Name.Annot, Subtype=Name.Link))])
    for key, value in root.items():
        pdf.Root[f'/{key}'] = value
    return pdf, path


def tags(pdf, alt='image 1'):
    return pdf.make_indirect(Dictionary(Type=Name.StructTreeRoot, K=Dictionary(S=Name.Document, K=Array([
        Dictionary(S=Name.Table), Dictionary(S=Name.Figure, Alt=String(alt)), Dictionary(S=Name.Figure)]))))


class RepairTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.source, self.target = (pathlib.Path(folder.name) / n for n in ('in.pdf', 'out.pdf'))

    def run_repair(self, **options):
        return repair.repair(self.source, self.target, options)

    def test_tagged_pdf_keeps_its_tags_and_descriptions(self):
        pdf, path = make(self.source)
        pdf.Root.StructTreeRoot = tags(pdf)
        pdf.save(path)
        result = self.run_repair(name='Mijn_rapport-2026.PDF')
        self.assertEqual(result['method'], 'fix')
        self.assertEqual(result['title'], {'value': 'Mijn rapport 2026', 'suggested': True, 'changed': True})
        self.assertEqual(result['lang'], {'value': 'en', 'suggested': True, 'changed': True})
        self.assertTrue(result['sameLook'])
        self.assertEqual(result['imagesWithout'], 1)
        with pikepdf.open(self.target) as out:
            self.assertEqual([e.kind for e in repair.structure(out)].count('Table'), 1)
            self.assertIn('image 1', [review.description(e.node) for e in repair.structure(out)])
            self.assertTrue(out.Root.MarkInfo.Marked)
            self.assertEqual(str(out.pages[0].Annots[0].Contents), 'The report')
            self.assertEqual(str(out.pages[0].Annots[1].Contents), 'Link in this document')

    def test_untagged_pdf_gets_tags(self):
        pdf, path = make(self.source)
        del pdf.pages[0].Annots[1]
        pdf.save(path)
        result = self.run_repair(name='x.pdf')
        self.assertEqual(result['method'], 'tags')
        with pikepdf.open(self.target) as out:
            self.assertTrue(repair.has_tags(out))

    def test_other_fixes_remain_when_tagging_fails(self):
        pdf, path = make(self.source)  # Accessure can't handle its link without a position
        pdf.save(path)
        result = self.run_repair(name='x.pdf')
        self.assertEqual(result['method'], 'fix')
        self.assertIn('Tags couldn’t be added', result['warnings'][0])
        self.assertTrue(result['title']['changed'])

    def test_correction_only_changes_title_and_language(self):
        pdf, path = make(self.source, Lang=String('en'))
        pdf.save(path)
        repair.edit(self.source, self.target, {'title': 'Één titel', 'lang': 'nl'})
        with pikepdf.open(self.target) as out, out.open_metadata() as meta:
            self.assertEqual((meta['dc:title'], str(out.docinfo.Title), str(out.Root.Lang)), ('Één titel', 'Één titel', 'nl'))
            self.assertFalse(repair.has_tags(out))

    def test_scan_without_text(self):
        pdf, path = make(self.source, text='')
        pdf.save(path)
        result = self.run_repair(name='scan.pdf')
        self.assertIn('OCR', result['warnings'][0])
        self.assertIsNone(result['lang']['value'])

    def test_signed_pdf_gives_a_warning(self):
        pdf, path = make(self.source, AcroForm=Dictionary(SigFlags=3))
        pdf.Root.StructTreeRoot = tags(pdf)
        pdf.save(path)
        self.assertIn('signature', self.run_repair(name='x.pdf')['warnings'][0])

    def test_protected_pdf_is_refused(self):
        for user in ('secret', ''):
            pdf, path = make(self.source)
            pdf.save(path, encryption=pikepdf.Encryption(owner='owner', user=user))
            with self.assertRaisesRegex(repair.RepairError, 'protected'):
                self.run_repair(name='x.pdf')

    def test_second_repair_finds_nothing(self):
        pdf, path = make(self.source)
        pdf.Root.StructTreeRoot = tags(pdf)
        pdf.save(path)
        self.run_repair(name='x.pdf')
        self.source.write_bytes(self.target.read_bytes())
        self.assertEqual(self.run_repair(name='x.pdf')['changes'], [])

    def test_pages_that_look_different_are_noticed(self):
        make(self.source)[0].save(self.source)
        make(self.target, text='Something else')[0].save(self.target)
        self.assertEqual(repair.pages_that_differ(self.source, self.target), [1])

    def test_placeholder_descriptions(self):
        for alt, kept in (('image 12', False), ('', False), ('Image of a cat', True), ('Louise avatar', True)):
            pdf, _ = make(self.source)
            pdf.Root.StructTreeRoot = tags(pdf, alt)
            repair.drop_placeholder_descriptions(pdf)
            self.assertEqual(any('/Alt' in e.node for e in repair.structure(pdf)), kept, alt)


def rich(path):
    """One page with a heading, paragraph, image, two-by-two table, badly built list, link, and loose content."""
    pdf = pikepdf.new()
    page = pdf.add_blank_page(page_size=(600, 800))
    page.obj.Resources = Dictionary(Font=Dictionary(F1=pdf.make_indirect(Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica))))
    page.obj.StructParents = 0
    words = ['Title here', 'Some text', None, 'Name', 'Age', 'Ann', '41', 'Item one']
    content = ['0.9 g 0 0 600 800 re f 0 g']
    for i, word in enumerate(words):
        y = 740 - 40 * i
        draw = f'BT /F1 12 Tf 40 {y} Td ({word}) Tj ET' if word else f'1 0 0 rg 40 {y} 30 20 re f 0 g'
        content.append(f'/Span <</MCID {i}>> BDC {draw} EMC')
    content.append('BT /F1 12 Tf 40 100 Td (loose) Tj ET /Artifact BMC 10 10 5 5 re f EMC')
    page.obj.Contents = pdf.make_stream('\n'.join(content).encode())
    root = pdf.make_indirect(Dictionary(Type=Name.StructTreeRoot, RoleMap=Dictionary(Kop=Name.H2)))
    pdf.Root.StructTreeRoot = root
    owners = {}

    def tag(parent, kind, mcid=None):
        node = pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name('/' + kind), P=parent, Pg=page.obj))
        if mcid is not None:
            node.K = mcid
            owners[mcid] = node
        if '/K' not in parent:
            parent.K = Array([])
        parent.K.append(node)
        return node

    top = tag(root, 'Document')
    tag(top, 'Kop', 0)
    tag(top, 'P', 1)
    tag(top, 'Figure', 2)
    table = tag(top, 'Table')
    for cells in ((3, 4), (5, 6)):
        row = tag(table, 'TR')
        for mcid in cells:
            tag(row, 'TD', mcid)
    tag(tag(tag(top, 'L'), 'LI'), 'P', 7)
    root.ParentTree = pdf.make_indirect(Dictionary(Nums=Array([0, pdf.make_indirect(Array([owners[i] for i in range(8)]))])))
    page.obj.Annots = Array([pdf.make_indirect(Dictionary(Type=Name.Annot, Subtype=Name.Link, Rect=Array([38, 695, 95, 714]), Contents=String('x')))])
    pdf.save(path)


class ReviewTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.source, self.target = (pathlib.Path(folder.name) / n for n in ('in.pdf', 'out.pdf'))
        rich(self.source)
        self.seen = review.inspect(self.source)

    def edit(self, **options):
        return repair.edit(self.source, self.target, options), review.inspect(self.target)

    def test_everything_is_listed_with_its_place(self):
        seen = self.seen
        self.assertEqual([(b['level'], b['text']) for b in seen['blocks']], [('H2', 'Title here'), ('P', 'Some text')])
        self.assertEqual([(i['alt'], i['canHide']) for i in seen['images']], [('', True)])
        x, y, width, height = seen['images'][0]['box']
        for value, expected in ((x, 40 / 600), (y, 120 / 800), (width, 30 / 600), (height, 20 / 800)):
            self.assertAlmostEqual(value, expected, 2)
        self.assertEqual(seen['tables'][0]['preview'], [['Name', 'Age'], ['Ann', '41']])
        self.assertEqual((seen['links'][0]['text'], seen['links'][0]['description']), ('Some text', 'x'))
        page, = seen['untagged']
        self.assertEqual([(p['kind'], p['count'], p['text']) for p in page['parts']], [('shapes', 1, ''), ('text', 1, 'loose')])
        self.assertEqual(page['groups'][1], {'parts': [1], 'slot': 5})  # below everything else
        self.assertEqual([a['kind'] for a in page['anchors']], ['H2', 'P', 'Figure', 'Table', 'L'])

    def test_corrections_are_applied(self):
        heading, paragraph = (str(b['id']) for b in self.seen['blocks'])
        result, after = self.edit(
            images={str(self.seen['images'][0]['id']): {'decoration': True}}, links={'0-0': 'Read more'},
            headings={heading: 'H1', paragraph: 'H2'}, tables={str(self.seen['tables'][0]['id']): 'row'},
            untagged=[{'page': 1, 'parts': [0], 'as': 'Artifact'}], outline=True)
        self.assertTrue(result['sameLook'])
        self.assertEqual(result['imagesWithout'], 0)
        self.assertEqual([b['level'] for b in after['blocks']], ['H1', 'H2'])
        self.assertEqual((after['images'], after['links'][0]['description']), ([], 'Read more'))
        self.assertEqual((after['tables'][0]['headerRow'], after['tables'][0]['headerColumn']), (True, False))
        self.assertEqual([p['kind'] for p in after['untagged'][0]['parts']], ['text'])
        with pikepdf.open(self.target) as pdf, pdf.open_outline() as outline:
            self.assertEqual([(i.title, [c.title for c in i.children]) for i in outline.root], [('Title here', ['Some text'])])
            self.assertIsNone(pdf.Root.StructTreeRoot.ParentTree.Nums[1][2])

    def test_description_is_saved(self):
        result, after = self.edit(images={str(self.seen['images'][0]['id']): {'alt': ' Een rood vlak '}})
        self.assertEqual((after['images'][0]['alt'], result['imagesWithout']), ('Een rood vlak', 0))

    def test_list_items_are_corrected(self):
        with pikepdf.open(self.source, allow_overwriting_input=True) as pdf:
            self.assertEqual(review.fix_list_items(pdf, review.structure(pdf)), 1)
            self.assertEqual(review.fix_list_items(pdf, review.structure(pdf)), 0)
            self.assertEqual([e.kind for e in review.structure(pdf)][-4:], ['L', 'LI', 'LBody', 'P'])

    def test_wrong_corrections_are_refused(self):
        heading = str(self.seen['blocks'][0]['id'])
        for edits in ({'images': {heading: {'alt': 'x'}}}, {'images': {'999': {'alt': 'x'}}}, {'headings': {heading: 'Table'}},
                      {'links': {'0-0': ' '}}, {'links': {'5-5': 'x'}}, {'untagged': [{'page': 9, 'parts': [0], 'as': 'P'}]},
                      {'untagged': [{'page': 1, 'parts': [0], 'as': 'Table'}]}, {'untagged': [{'page': 1, 'parts': [7], 'as': 'P'}]},
                      {'untagged': [{'page': 1, 'parts': [0], 'as': 'P', 'slot': 6}]}, {'untagged': [{'page': 1, 'parts': [0, 0], 'as': 'P'}]}):
            with self.assertRaises(repair.RepairError):
                self.edit(**edits)

    def test_untagged_content_gets_tags(self):
        result, after = self.edit(untagged=[
            {'page': 1, 'parts': [1], 'as': 'H3', 'slot': 1}, {'page': 1, 'parts': [0], 'as': 'Figure', 'alt': 'Grijs vlak', 'slot': 1}], outline=True)
        self.assertTrue(result['sameLook'])
        self.assertEqual(after['untagged'], [])
        self.assertEqual([(b['level'], b['text']) for b in after['blocks']], [('H2', 'Title here'), ('H3', 'loose'), ('P', 'Some text')])
        self.assertEqual([i['alt'] for i in after['images']], ['Grijs vlak', ''])
        with pikepdf.open(self.target) as pdf, pdf.open_outline() as outline:
            self.assertEqual([(i.title, [c.title for c in i.children]) for i in outline.root], [('Title here', ['loose'])])
            owners = pdf.Root.StructTreeRoot.ParentTree.Nums[1]
            self.assertEqual([str(owners[n].S) for n in (0, 8, 9)], ['/Kop', '/H3', '/Figure'])
            self.assertEqual([int(n) for n in owners[8].K], [8])

    def loose_page(self, content):
        pdf = pikepdf.new()
        page = pdf.add_blank_page(page_size=(600, 800))
        page.obj.Resources = Dictionary(Font=Dictionary(F1=pdf.make_indirect(Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica))))
        page.obj.Contents = pdf.make_stream(content.encode())
        pdf.save(self.source)
        return review.inspect(self.source)['untagged'][0]

    def test_text_is_grouped_and_becomes_one_list(self):
        page = self.loose_page('BT /F1 12 Tf 40 700 Td (First ) Tj 30 0 Td (line) Tj -30 -14 Td (second line) Tj 0 -40 Td (- one) Tj 0 -14 Td (- two) Tj 0 -14 Td (  ) Tj ET')
        self.assertEqual([(p['kind'], p['text'], p['count']) for p in page['parts']],
                         [('text', 'First line', 2), ('text', 'second line', 1), ('text', '- one', 1), ('text', '- two', 1), ('blank', '', 1)])
        self.assertEqual([g['parts'] for g in page['groups']], [[0, 1], [2], [3], [4]])
        # This PDF had no tags at all, so it also gets a structure.
        result, after = self.edit(untagged=[{'page': 1, 'parts': p, 'as': kind} for p, kind in (([0, 1], 'P'), ([2], 'LI'), ([3], 'LI'), ([4], 'Artifact'))])
        self.assertEqual((result['sameLook'], after['untagged']), (True, []))
        with pikepdf.open(self.target) as pdf:
            elements = review.structure(pdf)
            self.assertEqual([e.kind for e in elements], ['Document', 'P', 'L', 'LI', 'LBody', 'LI', 'LBody'])
            self.assertEqual(len(elements[1].content), 1)  # pieces that follow each other share a number
            self.assertTrue(all(review.same(e.node.P, e.parent.node) for e in elements[1:]))

    def test_blocks_are_judged_by_their_contents(self):
        self.loose_page('/A Do /B Do /C Do')
        with pikepdf.open(self.source, allow_overwriting_input=True) as pdf:
            forms = [pdf.make_stream(c, Type=Name.XObject, Subtype=Name.Form, BBox=Array([0, 0, 99, 99])) for c in (
                b'/Artifact BMC 0 0 9 9 re f EMC', b'/Artifact BMC 0 0 9 9 re f EMC 0 9 9 9 re f', b'0 0 9 9 re f')]
            pdf.pages[0].obj.Resources.XObject = Dictionary(A=forms[0], B=forms[1], C=forms[2])
            pdf.save(self.source)
        self.assertEqual([p['kind'] for p in review.inspect(self.source)['untagged'][0]['parts']], ['mixed', 'graphics'])
        with self.assertRaises(repair.RepairError):
            self.edit(untagged=[{'page': 1, 'parts': [0], 'as': 'P'}])

    def test_shapes_near_each_other_are_grouped(self):
        page = self.loose_page('0 0 600 800 re f 40 600 20 20 re f 62 600 20 40 re f 400 100 20 20 re f')
        self.assertEqual([len(g['parts']) for g in page['groups']], [1, 2, 1])

    def test_page_picture(self):
        review.render(self.source, self.target, 1)
        self.assertEqual(self.target.read_bytes()[:2], b'\xff\xd8')
        with self.assertRaises(repair.RepairError):
            review.render(self.source, self.target, 2)


if __name__ == '__main__':
    unittest.main()
