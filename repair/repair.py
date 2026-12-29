"""Repairs one PDF: repair.py <input.pdf> <output.pdf> <options.json>. Prints what it did as JSON.

Options: name (original file name), and for a correction by a person: title and lang.
A PDF that already has tags keeps them. Only a PDF without tags goes through Accessure, because
that replaces existing tables and image descriptions with its own guesses.
"""
import collections
import json
import os
import pathlib
import re
import subprocess
import sys

import pikepdf
import pypdfium2 as pdfium
from PIL import ImageChops
from pikepdf import Array, Dictionary, Name, String

JAR = os.environ.get('ACCESSURE_JAR', '/opt/accessure.jar')
JAVA_TIMEOUT = 200
COMMON_WORDS = {
    'nl': 'de het een en van is dat op te voor met niet zijn je aan ook als naar wordt',
    'en': 'the and of to is that for with not are you on as it this from be',
    'de': 'der die das und ist nicht ein eine mit von den zu auf für sich auch wird',
    'fr': 'le la les et des est une dans pour que qui sur pas avec du au sont',
}


class RepairError(Exception):
    """A problem that can be shown to the user."""


def plural(n, one, many):
    return f'{n} {one if n == 1 else many}'


def structure_elements(pdf):
    root = pdf.Root.get('/StructTreeRoot')
    stack, seen = [root.get('/K')] if isinstance(root, Dictionary) else [], set()
    while stack:
        node = stack.pop()
        if isinstance(node, Array):
            stack.extend(node)
        elif isinstance(node, Dictionary):
            if node.is_indirect:
                if node.objgen in seen:
                    continue
                seen.add(node.objgen)
            if '/S' in node:
                yield node
            if '/K' in node:
                stack.append(node.K)


def has_tags(pdf):
    # Some programs write an empty structure; that doesn't count.
    return any(node.S != Name.Document for node in structure_elements(pdf))


def add_tags(source, folder):
    out = folder / 'tagged'
    out.mkdir()
    try:
        result = subprocess.run(
            ['java', f"-Xmx{os.environ.get('JAVA_HEAP', '750m')}", '-jar', JAR, '--format', 'tagged-pdf', '-o', str(out), str(source)],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=JAVA_TIMEOUT)
    except subprocess.TimeoutExpired:
        raise RepairError('Tags couldn’t be added: it took too long.')
    files = list(out.glob('*.pdf'))
    if result.returncode or len(files) != 1:
        print(result.stdout.decode(errors='replace')[-2000:], file=sys.stderr)
        raise RepairError('Tags couldn’t be added to this PDF.')
    return files[0]


def drop_placeholder_descriptions(pdf):
    # Accessure calls every image "image 1", "image 2"… That satisfies the checks but tells nobody anything.
    for node in structure_elements(pdf):
        if '/Alt' in node and re.fullmatch(r'\s*(image|picture|figure)?\s*\d*\s*', str(node.Alt), re.I):
            del node['/Alt']


def guess_language(doc):
    words = collections.Counter()
    for i in range(min(len(doc), 20)):
        words.update(re.findall(r'[^\W\d_]+', doc[i].get_textpage().get_text_bounded().lower()))
    scores = sorted(((sum(words[w] for w in common.split()), lang) for lang, common in COMMON_WORDS.items()), reverse=True)
    (best, lang), (second, _) = scores[:2]
    return lang if best >= 5 and best > 1.3 * second else None


def title_from(name):
    return re.sub(r'[\s_-]+', ' ', re.sub(r'\.pdf$', '', name, flags=re.I)).strip()


def set_title_and_language(pdf, doc, options):
    with pdf.open_metadata(set_pikepdf_as_editor=False) as meta:
        old = str(meta.get('dc:title') or '').strip()
        found = old or str(pdf.docinfo.get('/Title', '')).strip()
        title = options.get('title') or found or title_from(options.get('name', '')) or 'Untitled'
        if title != old:
            meta['dc:title'] = title
    if options.get('title'):
        pdf.docinfo['/Title'] = String(title)
    found_lang = str(pdf.Root.get('/Lang', '')).strip()
    lang = options.get('lang') or found_lang or guess_language(doc)
    if lang and lang != found_lang:
        pdf.Root.Lang = String(lang)
    return (
        {'value': title, 'suggested': not (found or options.get('title')), 'changed': title != old},
        {'value': lang, 'suggested': bool(lang) and not (found_lang or options.get('lang')), 'changed': bool(lang) and lang != found_lang},
    )


def describe_links(pdf, doc):
    """Gives links without a description the text they cover, or else their address."""
    links = generic = tabs = 0
    for i, page in enumerate(pdf.pages):
        annots = page.get('/Annots')
        if not isinstance(annots, Array) or not len(annots):
            continue
        if page.get('/Tabs') != Name.S:
            page.obj.Tabs = Name.S
            tabs += 1
        text_page = None
        for annot in annots:
            if not isinstance(annot, Dictionary) or annot.get('/Subtype') != Name.Link or str(annot.get('/Contents', '')).strip():
                continue
            text = ''
            try:
                x1, y1, x2, y2 = (float(v) for v in annot.Rect)
                text_page = text_page or doc[i].get_textpage()
                text = ' '.join(text_page.get_text_bounded(min(x1, x2) - 1, min(y1, y2) - 1, max(x1, x2) + 1, max(y1, y2) + 1).split())
            except (AttributeError, KeyError, TypeError, ValueError):
                pass  # no usable rectangle
            action = annot.get('/A')
            address = str(action.get('/URI', '')) if isinstance(action, Dictionary) else ''
            if not text and not address:
                generic += 1
            annot.Contents = String((text or address or 'Link in this document')[:500])
            links += 1
    return links, generic, tabs


def drop_font_lists(pdf):
    # Optional lists that are often wrong; without them, readers use the font itself.
    fonts = 0
    for obj in pdf.objects:
        if isinstance(obj, Dictionary) and obj.get('/Type') == Name.FontDescriptor:
            found = [key for key in ('/CIDSet', '/CharSet') if key in obj]
            for key in found:
                del obj[key]
            fonts += bool(found)
    return fonts


def pages_that_differ(before, after):
    a, b = pdfium.PdfDocument(before), pdfium.PdfDocument(after)
    if len(a) != len(b):
        raise RepairError('The repair changed the number of pages, so its result was thrown away.')
    differ = []
    for i in range(len(a)):
        one, two = (doc[i].render(scale=0.6).to_pil().convert('L') for doc in (a, b))
        # Small rounding differences at the edges of letters are invisible.
        if one.size != two.size or sum(ImageChops.difference(one, two).histogram()[64:]) > one.width * one.height * 0.0005:
            differ.append(i + 1)
    return differ


def repair(source, target, options):
    correction = bool(options.get('title') or options.get('lang'))
    changes, warnings = [], []
    try:
        with pikepdf.open(source) as pdf:
            if pdf.is_encrypted:
                raise RepairError('This PDF is protected. Remove the password or restrictions first, then upload it again.')
            tagged = has_tags(pdf)
            form = pdf.Root.get('/AcroForm')
            signed = '/Perms' in pdf.Root or (isinstance(form, Dictionary) and int(form.get('/SigFlags', 0)) & 1)
    except pikepdf.PasswordError:
        raise RepairError('This PDF is protected with a password. Remove it first, then upload the PDF again.')

    doc = pdfium.PdfDocument(source)
    method = 'fix'
    path = source
    if not tagged and not correction:
        if any(doc[i].get_textpage().count_chars() > 0 for i in range(len(doc))):
            try:
                path = add_tags(source, target.parent)
                method = 'tags'
            except RepairError as error:  # the other fixes are still useful
                warnings.append(f'{error} Without tags, screen readers can’t use its structure. Add them in the source document or a PDF editor.')
        else:
            warnings.append('This PDF has no readable text, so it is probably a scan. It needs text recognition (OCR) before it can be made accessible.')

    with pikepdf.open(path) as pdf:
        if method == 'tags':
            if not has_tags(pdf):
                raise RepairError('Tags couldn’t be added to this PDF.')
            drop_placeholder_descriptions(pdf)
            kinds = collections.Counter(str(node.S) for node in structure_elements(pdf))
            headings = sum(n for kind, n in kinds.items() if re.fullmatch(r'/H\d*', kind))
            found = [plural(n, one, many) for n, one, many in (
                (headings, 'heading', 'headings'), (kinds['/P'], 'paragraph', 'paragraphs'), (kinds['/L'], 'list', 'lists'),
                (kinds['/Table'], 'table', 'tables'), (kinds['/Figure'], 'image', 'images')) if n]
            changes.append('Tags added' + (f': {", ".join(found)}' if found else ''))
            warnings.append('Headings, lists, tables and the reading order were detected automatically, and mistakes are likely. Check them in a PDF editor.')
        title, lang = set_title_and_language(pdf, doc, options)
        viewer = pdf.Root.get('/ViewerPreferences')
        if not isinstance(viewer, Dictionary):
            pdf.Root.ViewerPreferences = Dictionary()
            viewer = pdf.Root.ViewerPreferences
        if viewer.get('/DisplayDocTitle') is not True:
            viewer.DisplayDocTitle = True
            changes.append('Window shows the document title instead of the file name')
        mark = pdf.Root.get('/MarkInfo')
        if has_tags(pdf) and not (isinstance(mark, Dictionary) and mark.get('/Marked') is True):
            if isinstance(mark, Dictionary):
                mark.Marked = True
            else:
                pdf.Root.MarkInfo = Dictionary(Marked=True)
            changes.append('PDF marked as tagged')
        links, generic, tabs = describe_links(pdf, doc)
        if links:
            changes.append(f'Description added to {plural(links, "link", "links")}')
        if generic:
            warnings.append(f'{plural(generic, "link has", "links have")} only the general description “Link in this document”.')
        if tabs:
            changes.append(f'Tab order set on {plural(tabs, "page", "pages")}')
        fonts = drop_font_lists(pdf)
        if fonts:
            changes.append(f'Unneeded character lists removed from {plural(fonts, "font", "fonts")}')
        bare = sum(1 for n in structure_elements(pdf) if n.S == Name.Figure and not str(n.get('/Alt', '')).strip() and not str(n.get('/ActualText', '')).strip())
        if bare:
            warnings.append(f'{plural(bare, "image still needs", "images still need")} a description, or should be marked as decoration.')
        if not (changes or title['changed'] or lang['changed']):
            raise RepairError('There is nothing in this PDF that can be repaired automatically.')
        pdf.save(target)

    # A correction doesn't touch the pages, and comparing them can be slow.
    differ = [] if correction else pages_that_differ(source, target)
    if differ:
        shown = ', '.join(map(str, differ[:20])) + (' and more' if len(differ) > 20 else '')
        warnings.insert(0, f'Compare with the original: {"page" if len(differ) == 1 else "pages"} {shown} may look different.')
    if signed:
        warnings.insert(0, 'The original has a digital signature, which isn’t valid for the repaired version.')
    return {'method': method, 'title': title, 'lang': lang, 'changes': changes, 'warnings': warnings, 'sameLook': not differ}


if __name__ == '__main__':
    source, target, options = map(pathlib.Path, sys.argv[1:4])
    try:
        result = repair(source, target, json.loads(options.read_text('utf-8')))
    except RepairError as error:
        result = {'error': str(error)}
    except (pikepdf.PdfError, pdfium.PdfiumError) as error:
        print(repr(error), file=sys.stderr)
        result = {'error': 'This PDF is damaged and couldn’t be repaired.'}
    print(json.dumps(result))
