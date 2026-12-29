"""Tests for repair.py with small PDFs made on the spot. See "Tests" in README.md."""
import pathlib
import tempfile
import unittest

import pikepdf
from pikepdf import Array, Dictionary, Name, String

import repair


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
        self.assertIn('1 image still needs a description, or should be marked as decoration.', result['warnings'])
        with pikepdf.open(self.target) as out:
            self.assertEqual([str(n.S) for n in repair.structure_elements(out)].count('/Table'), 1)
            self.assertIn('image 1', [str(n.get('/Alt', '')) for n in repair.structure_elements(out)])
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
        result = self.run_repair(title='Één titel', lang='nl')
        self.assertEqual(result['method'], 'fix')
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
        with self.assertRaisesRegex(repair.RepairError, 'nothing'):
            self.run_repair(name='x.pdf')

    def test_pages_that_look_different_are_noticed(self):
        make(self.source)[0].save(self.source)
        make(self.target, text='Something else')[0].save(self.target)
        self.assertEqual(repair.pages_that_differ(self.source, self.target), [1])

    def test_placeholder_descriptions(self):
        for alt, kept in (('image 12', False), ('', False), ('Image of a cat', True), ('Louise avatar', True)):
            pdf, _ = make(self.source)
            pdf.Root.StructTreeRoot = tags(pdf, alt)
            repair.drop_placeholder_descriptions(pdf)
            self.assertEqual(any('/Alt' in n for n in repair.structure_elements(pdf)), kept, alt)


if __name__ == '__main__':
    unittest.main()
