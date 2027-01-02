"""Tests for repair.py with small PDFs made on the spot. See "Tests" in README.md."""
import pathlib
import tempfile
import unittest

import pikepdf
from pikepdf import Array, Dictionary, Name, String

import colours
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

    def test_corrections_guess_nothing(self):
        pdf, path = make(self.source)
        pdf.save(path)
        result = repair.edit(self.source, self.target, {})
        self.assertEqual((result['title'], result['lang']), ({'value': '', 'suggested': False, 'changed': False}, {'value': '', 'suggested': False, 'changed': False}))
        with pikepdf.open(self.target) as out, out.open_metadata() as meta:
            self.assertEqual((meta.get('dc:title'), '/Lang' in out.Root), (None, False))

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
            for action in (lambda: self.run_repair(name='x.pdf'), lambda: repair.inspect(self.source), lambda: repair.edit(self.source, self.target, {})):
                with self.assertRaisesRegex(repair.RepairError, 'protected'):
                    action()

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
        self.seen = repair.inspect(self.source)

    def edit(self, **options):
        return repair.edit(self.source, self.target, options), repair.inspect(self.target)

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
            images={str(self.seen['images'][0]['id']): {'decoration': True}}, links={'0-0': {'description': 'Read more'}},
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

    def test_text_and_images_change_places(self):
        heading, paragraph = (b['id'] for b in self.seen['blocks'])
        image = self.seen['images'][0]['id']
        self.assertEqual([t['retag'] for t in self.seen['tagged']][:4], ['text', 'text', 'picture', ''])
        _, after = self.edit(headings={str(paragraph): 'Figure', str(image): 'H3'}, images={str(paragraph): {'alt': 'Words in a picture'}})
        self.assertEqual([(t['kind'], t['alt']) for t in after['tagged']][:3], [('H2', ''), ('Figure', 'Words in a picture'), ('H3', '')])
        with pikepdf.open(self.target) as pdf:
            self.assertEqual(len(next(e for e in review.structure(pdf) if e.kind == 'Figure').node.A.BBox), 4)
        with self.assertRaises(repair.RepairError):
            self.edit(headings={str(self.seen['tables'][0]['id']): 'Figure'})

    def test_table_becomes_paragraphs(self):
        result, after = self.edit(tables={str(self.seen['tables'][0]['id']): 'none'})
        self.assertEqual(after['tables'], [])
        self.assertEqual([b['text'] for b in after['blocks']], ['Title here', 'Some text', 'Name', 'Age', 'Ann', '41'])
        self.assertIn('1 table was turned into paragraphs', result['changes'])
        self.assertTrue(result['sameLook'])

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
        for edits in ({'images': {heading: {'alt': 'x'}}}, {'images': {'999': {'alt': 'x'}}}, {'headings': {heading: 'Table'}}, {'lists': {heading: 'paragraphs'}},
                      {'links': {'0-0': {'description': ' '}}}, {'links': {'5-5': {'description': 'x'}}}, {'untagged': [{'page': 9, 'parts': [0], 'as': 'P'}]},
                      {'untagged': [{'page': 1, 'parts': [0], 'as': 'Table'}]}, {'untagged': [{'page': 1, 'parts': [7], 'as': 'P'}]},
                      {'untagged': [{'page': 1, 'parts': [0], 'as': 'P', 'slot': 6}]}, {'untagged': [{'page': 1, 'parts': [0, 0], 'as': 'P'}]}):
            with self.assertRaises(repair.RepairError):
                self.edit(**edits)

    def find(self, text, source=None):
        return repair.phrases.find(source or self.source, {'page': 1, 'text': text})['found']

    def test_links_can_be_changed_and_removed(self):
        self.assertEqual([l['goes'] for l in self.seen['links']], ['nowhere'])
        _, after = self.edit(links={'0-0': {'address': 'https://example.com/a b'.replace(' ', 'é')}})
        self.assertEqual((after['links'][0]['goes'], after['links'][0]['address'], after['links'][0]['description']), ('address', 'https://example.com/a%C3%A9b', 'x'))
        _, after = self.edit(links={'0-0': {'page': 1}})
        self.assertEqual((after['links'][0]['goes'], after['links'][0]['toPage']), ('page', 1))
        result, after = self.edit(links={'0-0': {'remove': True}})
        self.assertEqual((after['links'], result['changes'][-1]), ([], '1 link was removed'))
        for bad in ({'address': 'javascript:alert(1)'}, {'address': 'file:///etc/passwd'}, {'address': 'https:// x'}, {'page': 2}, {'page': '1'}):
            with self.assertRaises(repair.RepairError):
                self.edit(links={'0-0': bad})

    def test_words_become_a_link_or_another_language(self):
        title, = self.find('HERE')
        self.assertEqual((title['text'], title['can'], len(title['boxes'])), ('here', 'all', 1))
        some, = self.find('ome')
        self.assertEqual([w['can'] for w in self.find('loose')], ['nothing'])  # not tagged
        plain = lambda words: {k: words[k] for k in ('page', 'start', 'count', 'text')}
        result, after = self.edit(newLinks=[{**plain(title), 'description': 'Go', 'address': 'https://example.com'}], phrases=[{**plain(some), 'lang': 'en'}])
        self.assertTrue(result['sameLook'])
        self.assertEqual([b['text'] for b in after['blocks']], ['Title here', 'Some text'])
        self.assertEqual([(l['text'], l['description'], l['address']) for l in after['links'][1:]], [('here', 'Go', 'https://example.com')])
        with pikepdf.open(self.target) as pdf:
            elements = review.structure(pdf)
            layout = review.Layout(review.pdfium.PdfDocument(self.target))
            self.assertEqual([(e.kind, layout.find(e.refs())[2]) for e in elements if e.kind in ('Link', 'Span')], [('Link', 'here'), ('Span', 'ome')])
            link = next(e.node for e in elements if e.kind == 'Link')
            tree = pikepdf.NumberTree(pdf.Root.StructTreeRoot.ParentTree)
            self.assertTrue(review.same(tree[int(link.K[1].Obj.StructParent)], link))
            self.assertTrue(review.same(tree[0][int(link.K[0])], link))
        self.assertEqual([w['can'] for w in self.find('here', self.target)], ['language'])  # already a link
        # Without the link, everything reads as before.
        self.source.write_bytes(self.target.read_bytes())
        _, after = self.edit(links={'0-1': {'remove': True}})
        self.assertEqual(([b['text'] for b in after['blocks']], len(after['links'])), (['Title here', 'Some text'], 1))

    def test_words_that_changed_or_overlap_are_refused(self):
        words = {k: v for k, v in self.find('here')[0].items() if k in ('page', 'start', 'count', 'text')}
        link = {**words, 'description': 'x', 'address': 'https://example.com'}
        for edits in ({'newLinks': [{**link, 'text': 'other'}]}, {'newLinks': [link, link]}, {'newLinks': [{**link, 'address': ''}]},
                      {'newLinks': [{**link, 'page': 3}]}, {'phrases': [{**words, 'lang': '?'}]}, {'newLinks': [{**link, 'start': 9999}]}):
            with self.assertRaises(repair.RepairError):
                self.edit(**edits)

    def test_every_way_to_show_text_can_be_cut(self):
        for show, expected in ((b"[(ab) 20 (cd)] TJ", ['[ (a) ] TJ', '[ (b) 20 (c) ] TJ', '[ (d) ] TJ']), (b"14 TL (abcd) '", ['T*', '[ (a) ] TJ', '[ (bc) ] TJ', '[ (d) ] TJ'])):
            pdf = pikepdf.new()
            step = list(pikepdf.parse_content_stream(pdf.make_stream(show)))[-1]
            parts = repair.phrases.split_step(step, [(None, 1), (0, 2), (None, 1)])
            self.assertEqual([' '.join(pikepdf.unparse_content_stream([s]).decode().split()) for s, _ in parts], expected)

    def test_text_gets_another_language(self):
        paragraph = str(self.seen['blocks'][1]['id'])
        _, after = self.edit(langs={paragraph: 'fr'})
        self.assertEqual([t['lang'] for t in after['tagged']][:2], ['', 'fr'])
        with self.assertRaises(repair.RepairError):
            self.edit(langs={paragraph: 'fr"'})

    def test_low_contrast_is_found_and_solved(self):
        with pikepdf.open(self.source, allow_overwriting_input=True) as pdf:
            page = pdf.pages[0]
            # Light text, text in the same colour in a reused block that is drawn at another place, and hidden text.
            block = pdf.make_stream(b'0.8 g BT /F1 12 Tf 0 0 Td (block) Tj ET', Type=Name.XObject, Subtype=Name.Form, BBox=Array([0, 0, 90, 20]), Resources=page.obj.Resources)
            page.obj.Resources.XObject = Dictionary(B=pdf.make_indirect(block))
            page.contents_add(b'q 1 0 0 1 300 500 cm /B Do Q BT 0.8 g /F1 12 Tf 300 600 Td (light) Tj 0 g ( dark) Tj 3 Tr 0.8 g (hidden) Tj ET')
            pdf.save(self.source)
        found = repair.measure(self.source)['colours']
        self.assertEqual([(g['colour'], g['background'], g['needed'], g['count']) for g in found], [('#cccccc', '#e6e6e6', 4.5, 2)])
        places = {p['text']: p['box'] for p in found[0]['places']}
        self.assertEqual(set(places), {'light', 'block'})
        self.assertAlmostEqual(places['block'][0], .5, 1)
        result, _ = self.edit(colours=[{'to': '#333333', 'texts': found[0]['texts']}])
        self.assertEqual((result['changes'], result['sameLook'], result['warnings']), (['Colour changed of 2 pieces of text'], False, []))
        self.assertEqual(repair.measure(self.target)['colours'], [])
        with pikepdf.open(self.target) as pdf:
            self.assertIn(b'0.2 0.2 0.2 rg\n(light) Tj\n0.8 g\n0 g\n( dark)', b'\n'.join(l.strip() for l in pdf.pages[0].Contents.read_bytes().splitlines()))
        for bad in ({'to': 'red', 'texts': {'p0': [0]}}, {'to': '#333333', 'texts': {'p0': [99]}}, {'to': '#333333', 'texts': {'p7': [0]}}):
            with self.assertRaises(repair.RepairError):
                self.edit(colours=[bad])

    def test_contrast_follows_wcag(self):
        for a, b, expected in (((0, 0, 0), (255, 255, 255), 21), ((118, 118, 118), (255, 255, 255), 4.54), ((255, 0, 0), (255, 255, 255), 4.0)):
            self.assertAlmostEqual(colours.ratio(a, b), expected, 2)

    def test_forgotten_addresses_are_suggested(self):
        make(self.source, text='Go to "www.example.com/a", or mail a@example.com.')[0].save(self.source)
        with pikepdf.open(self.source, allow_overwriting_input=True) as pdf:
            del pdf.pages[0].obj['/Annots']
            pdf.save(self.source)
        self.assertEqual([(l['text'], l['address'], l['can']) for l in repair.measure(self.source)['forgottenLinks']], [
            ('www.example.com/a', 'http://www.example.com/a', 'nothing'), ('a@example.com', 'mailto:a@example.com', 'nothing')])

    def test_tagged_content_is_listed_in_reading_order(self):
        self.assertEqual([(t['kind'], t['text'], t['depth']) for t in self.seen['tagged']], [
            ('H2', 'Title here', 0), ('P', 'Some text', 0), ('Figure', '', 0), ('Table', 'Name Age Ann 41', 0), ('L', '', 0), ('LI', 'Item one', 0)])
        self.assertEqual([(l['count'], l['items'], l['nested']) for l in self.seen['lists']], [(1, ['Item one'], False)])

    def test_text_without_a_type_gets_one(self):
        with pikepdf.open(self.source, allow_overwriting_input=True) as pdf:
            review.structure(pdf)[2].node.S = Name.NonStruct
            pdf.save(self.source)
        block = review.inspect(self.source)['blocks'][1]
        self.assertEqual((block['level'], block['text']), ('NonStruct', 'Some text'))
        self.assertEqual(self.edit(headings={str(block['id']): 'P'})[1]['blocks'][1]['level'], 'P')

    def order(self, seen):
        return [t['text'] or t['kind'] for t in seen['tagged'] if t['group'] == 'top']

    def test_reading_order_can_be_changed(self):
        ids = {t['text'] or t['kind']: t['id'] for t in self.seen['tagged']}
        self.assertEqual(self.order(self.seen), ['Title here', 'Some text', 'Figure', 'Name Age Ann 41', 'L'])
        result, after = self.edit(moves=[[ids['L'], 'before', ids['Some text']], [ids['Title here'], 'after', ids['Figure']]],
                                  untagged=[{'page': 1, 'parts': [1], 'as': 'P', 'slot': 1}])
        # Newly tagged content stays after the item it was put after, wherever that went.
        self.assertEqual(self.order(after), ['L', 'Some text', 'Figure', 'Title here', 'loose', 'Name Age Ann 41'])
        self.assertTrue(result['sameLook'])
        self.assertIn('2 items were moved in the reading order', result['changes'])
        for wrong in ([ids['L'], 'before', ids['Item one']], [ids['L'], 'on', ids['Figure']], [ids['L'], 'after', ids['L']], [999, 'after', 1], ['1', 'after', 2], 'x'):
            with self.assertRaises(repair.RepairError):
                self.edit(moves=[wrong])

    def test_moving_between_sections_and_in_lists(self):
        with pikepdf.open(self.source, allow_overwriting_input=True) as pdf:
            top = review.structure(pdf)[0].node
            section = pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name.Sect, P=top, Pg=pdf.pages[0].obj, K=Array(list(top.K)[:2])))
            for node in section.K:
                node.P = section
                del node['/Pg']  # comes from the section
            item = list(top.K)[4].K[0]
            body = pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name.LI, P=item.P, Pg=pdf.pages[0].obj, K=Array([])))
            item.P.K = Array([item, body])
            top.K = Array([section, *list(top.K)[2:]])
            pdf.save(self.source)
        seen = review.inspect(self.source)
        ids = {t['text'] or t['kind']: t['id'] for t in seen['tagged']}
        _, after = self.edit(moves=[[ids['Title here'], 'after', ids['Name Age Ann 41']]])
        self.assertEqual(self.order(after), ['Some text', 'Figure', 'Name Age Ann 41', 'Title here', 'L'])
        self.edit(moves=[[ids[text], 'after', ids['Name Age Ann 41']] for text in ('Title here', 'Some text')])
        with pikepdf.open(self.target) as pdf:
            self.assertNotIn('Sect', [e.kind for e in review.structure(pdf)])  # nothing left in it
        with pikepdf.open(self.source) as pdf:
            first, second = (i for i, e in enumerate(review.structure(pdf)) if e.kind == 'LI')
        self.edit(moves=[[second, 'before', first]])
        with pikepdf.open(self.target) as pdf:
            self.assertEqual([len(e.refs()) for e in review.structure(pdf) if e.kind == 'LI'], [0, 1])

    def test_moves_go_together_with_joined_texts_and_lists(self):
        self.loose_page('BT /F1 12 Tf 40 700 Td (a ) Tj 0 -40 Td (b) Tj 0 -40 Td (c) Tj 0 -40 Td (d) Tj ET')
        self.edit(untagged=[{'page': 1, 'parts': [n], 'as': 'P'} for n in range(4)])
        self.source.write_bytes(self.target.read_bytes())
        _, after = self.edit(headings={'2': 'join:1', '4': 'LI', '1': 'LI'}, moves=[[4, 'before', 1]])
        self.assertEqual(([l['items'] for l in after['lists']], self.order(after)), ([['d', 'a b']], ['L', 'c']))
        with self.assertRaises(repair.RepairError):
            self.edit(headings={'2': 'join:1'}, moves=[[2, 'after', 4]])

    def test_header_cells_can_be_chosen_one_by_one(self):
        table = self.seen['tables'][0]
        self.assertEqual([[(c['text'], c['header']) for c in row] for row in table['cells']], [[('Name', ''), ('Age', '')], [('Ann', ''), ('41', '')]])
        key = str(table['id'])
        _, after = self.edit(tables={key: {'cells': {'0,1': 'Column', '1,0': 'Row', '0,0': 'Both'}}})
        self.assertEqual([[c['header'] for c in row] for row in after['tables'][0]['cells']], [['Both', 'Column'], ['Row', '']])
        self.assertEqual((after['tables'][0]['headers'], after['tables'][0]['unclear']), (3, False))
        self.source.write_bytes(self.target.read_bytes())
        _, after = self.edit(tables={key: {'cells': {'0,0': ''}}})
        self.assertEqual(after['tables'][0]['cells'][0][0]['header'], '')
        for wrong in ({'5,0': 'Row'}, {'0,0': 'Side'}, {'x': 'Row'}):
            with self.assertRaises(repair.RepairError):
                self.edit(tables={key: {'cells': wrong}})

    def test_pieces_of_text_are_joined(self):
        self.loose_page('BT /F1 12 Tf 40 700 Td (One ) Tj 0 -40 Td (two ) Tj 0 -40 Td (  ) Tj 0 -40 Td (three) Tj 0 -40 Td (four) Tj ET')
        self.edit(untagged=[{'page': 1, 'parts': [n], 'as': 'P'} for n in (0, 1, 4, 2, 3)])
        with pikepdf.open(self.target) as pdf:
            for element in review.structure(pdf)[1:]:
                element.node.S = Name.NonStruct
            pdf.save(self.source)
        blocks = review.inspect(self.source)['blocks']
        self.assertEqual([(b['text'], b['joinTo']) for b in blocks], [('One', None), ('two', 1), ('three', 2), ('four', 4)])
        # The empty piece in between goes along.
        _, after = self.edit(headings={'1': 'LI', '2': 'join:1', '4': 'join:2', '5': 'P'})
        self.assertEqual(([l['items'] for l in after['lists']], [b['text'] for b in after['blocks']]), ([['One two three']], ['four']))
        for wrong in ({'2': 'join:4'}, {'4': 'join:0'}, {'2': 'join:2'}, {'1': 'Artifact', '2': 'join:1'}, {'2': 'join:99'}):
            with self.assertRaises(repair.RepairError):
                self.edit(headings=wrong)

    def test_list_becomes_paragraphs(self):
        for simple in (False, True):
            if simple:  # with the text directly in the body of the item
                with pikepdf.open(self.source, allow_overwriting_input=True) as pdf:
                    review.structure(pdf)[-1].node.S = Name.LBody
                    pdf.save(self.source)
            result, after = self.edit(lists={str(self.seen['lists'][0]['id']): 'paragraphs'})
            self.assertEqual((after['lists'], after['blocks'][-1]['text'], after['blocks'][-1]['level']), ([], 'Item one', 'P'))
            self.assertIn('1 list was turned into paragraphs', result['changes'])

    def test_paragraphs_become_a_list(self):
        self.loose_page('BT /F1 12 Tf 40 700 Td (Intro) Tj 0 -40 Td (- one) Tj 0 -40 Td (- two) Tj 0 -40 Td (- three) Tj ET')
        self.edit(untagged=[{'page': 1, 'parts': [n], 'as': 'P'} for n in range(4)])
        self.source.write_bytes(self.target.read_bytes())
        seen = review.inspect(self.source)
        self.assertEqual(seen['maybeLists'], [[2, 3, 4]])
        # The second time, the last one joins the list that is already there.
        _, after = self.edit(headings={'2': 'LI', '3': 'LI'})
        self.assertEqual([(l['count'], l['items']) for l in after['lists']], [(2, ['- one', '- two'])])
        self.source.write_bytes(self.target.read_bytes())
        last = str(after['blocks'][-1]['id'])
        _, after = self.edit(headings={last: 'LI', '1': 'Artifact'})
        self.assertEqual(([l['items'] for l in after['lists']], after['blocks'], after['untagged']), ([['- one', '- two', '- three']], [], []))
        with pikepdf.open(self.target) as pdf:
            elements = review.structure(pdf)
            self.assertEqual([e.kind for e in elements], ['Document', 'L', *['LI', 'LBody'] * 3])
            self.assertTrue(all(review.same(e.node.P, e.parent.node) for e in elements[1:]))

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

    def test_content_of_deleted_tags_can_be_tagged(self):
        with pikepdf.open(self.source, allow_overwriting_input=True) as pdf:
            del pdf.Root.StructTreeRoot
            pdf.save(self.source)
        seen = repair.inspect(self.source)
        self.assertFalse(seen['hasTags'])
        parts = seen['untagged'][0]['parts']
        title = next(i for i, part in enumerate(parts) if part['text'].startswith('Title here'))
        result, after = self.edit(untagged=[{'page': 1, 'parts': [title], 'as': 'H1'}])
        self.assertEqual([(b['level'], b['text'][:10]) for b in after['blocks']], [('H1', 'Title here')])
        self.assertEqual(len(after['untagged'][0]['parts']), len(parts) - 1)
        self.assertTrue(result['sameLook'])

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

    def pdf2(self):
        """The test page as PDF 2.0, with every tag in a namespace."""
        with pikepdf.open(self.source, allow_overwriting_input=True) as pdf:
            root = pdf.Root.StructTreeRoot
            standard = pdf.make_indirect(Dictionary(Type=Name.Namespace, NS=String('http://iso.org/pdf2/ssn')))
            own = pdf.make_indirect(Dictionary(Type=Name.Namespace, NS=String('http://example.com'), RoleMapNS=Dictionary(Kop=Array([Name.H2, standard]))))
            root.Namespaces = Array([standard, own])
            del root['/RoleMap']
            for element in review.structure(pdf):
                element.node.NS = own if element.node.S == Name.Kop else standard
            with pdf.open_metadata() as meta:
                meta['pdfuaid:part'] = '2'
            pdf.save(self.source, force_version='2.0')

    def test_pdf_2_is_understood(self):
        self.pdf2()
        seen = review.inspect(self.source)
        self.assertEqual([(b['level'], b['text']) for b in seen['blocks']], [('H2', 'Title here'), ('P', 'Some text')])
        _, after = self.edit(headings={str(seen['blocks'][0]['id']): 'H1'}, outline=True)
        self.assertEqual(after['blocks'][0]['level'], 'H1')
        with pikepdf.open(self.target) as pdf:
            self.assertEqual(pdf.pdf_version, '2.0')
            self.assertEqual(str(pdf.Root.Outlines.First.A.SD[0].S), '/H1')

    def test_what_a_pdf_says_about_itself(self):
        self.assertEqual(review.about(self.source), {'version': '1.3', 'tagged': True, 'claims': []})
        self.pdf2()
        self.assertEqual(review.about(self.source), {'version': '2.0', 'tagged': True, 'claims': ['ua2']})
        with pikepdf.open(self.source, allow_overwriting_input=True) as pdf:
            pdf.Root.Metadata = pdf.make_stream(b'<x:xmpmeta broken')
            pdf.Root.Version = Name('/1.7')
            del pdf.Root['/StructTreeRoot']
            pdf.save(self.source, force_version='1.4')
        self.assertEqual(review.about(self.source), {'version': '1.7', 'tagged': False, 'claims': []})

    def test_places_of_issues_are_found(self):
        pdf, path = make(self.source)
        page = pdf.pages[0]
        page.obj.Contents = pdf.make_stream(
            b'/P <</MCID 0>> BDC BT /F1 12 Tf 40 200 Td (Tagged) Tj ET EMC '
            b'q 20 0 0 20 300 100 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \x00 EI Q '
            b'BT /F1 12 Tf 40 50 Td (Loose) Tj ET 500 250 60 30 re f '
            b'/Artifact BMC /Span BMC 0 0 10 10 re f EMC 580 0 20 20 re f EMC')
        cell = pdf.make_indirect(Dictionary(S=Name.TD, K=0, Pg=page.obj))
        empty = pdf.make_indirect(Dictionary(S=Name.TD))
        link = pdf.make_indirect(Dictionary(S=Name.Link, K=Dictionary(Type=Name.OBJR, Obj=page.obj.Annots[0])))
        row = pdf.make_indirect(Dictionary(S=Name.TR, K=Array([cell, empty])))
        pdf.Root.StructTreeRoot = pdf.make_indirect(Dictionary(Type=Name.StructTreeRoot, K=Array([row, link])))
        pdf.save(path)
        with pikepdf.open(path) as saved:
            row, link = saved.Root.StructTreeRoot.K
            tag = lambda node: f'root/document[0]/StructTreeRoot[0](1 0 obj PDStructTreeRoot)/K[0]({node.objgen[0]} 0 obj SETD TD)'
            routes = [tag(row.K[0]), tag(row.K[1]), tag(link), 'root', 'root/document[0]/pages[9](1 0 obj PDPage)']
        stream = 'root/document[0]/pages[0](3 0 obj PDPage)/contentStream[0](4 0 obj PDSemanticContentStream)'
        routes += ['root/document[0]/pages[0](3 0 obj PDPage)', 'root/document[0]/pages[0](3 0 obj PDPage)/annots[0](7 0 obj PDLinkAnnot)',
                   f'{stream}/operators[4]/font[0](Helvetica)', f'{stream}/operators[16]/font[0](Helvetica)',
                   *(f'{stream}/content[1]/contentItem[{n}]' for n in range(4)),
                   f'{stream}/content[2]/contentItem[0]/contentItem[0]', f'{stream}/content[2]/contentItem[1]', f'{stream}/content[0]']
        places = repair.places.locate(path, routes)['places']
        left = [place and place['box'] and round(place['box'][0] * 600) for place in places]
        near = lambda value, wanted: value is wanted if wanted is None else abs(value - wanted) <= 2
        wanted = [40, 40, 38, None, None, None, 38, 40, 40, 300, 40, 500, None, 0, 580, 40]
        self.assertTrue(all(map(near, left, wanted)), left)
        self.assertEqual([place and place['page'] for place in places[:6]], [1, 1, 1, None, None, 1])
        self.assertEqual([place and place['tags'] for place in places[:4]], [[1, 0], [2, 0], [3], None])
        self.assertGreater(places[8]['box'][1], places[7]['box'][1])  # the loose text is lower than the tagged text

    def test_page_picture(self):
        review.render(self.source, self.target, 1)
        self.assertEqual(self.target.read_bytes()[:2], b'\xff\xd8')
        with self.assertRaises(repair.RepairError):
            review.render(self.source, self.target, 2)


if __name__ == '__main__':
    unittest.main()
