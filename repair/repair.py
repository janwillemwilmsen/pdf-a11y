"""Works on one PDF: repair.py <action> <input.pdf> <output> <options.json>. Prints what it did as JSON.

Actions:
  repair   automatic fixes; option name is the original file name
  edit     corrections by a person: title, lang and those in review.py, colours.py and phrases.py
  inspect  lists what a person can correct
  measure  lists text with too little contrast, addresses in the text that aren't links, and pages without text
  find     looks for words; options are page and text
  locate   tells where on the pages the issues are that veraPDF found; option is routes
  about    tells the PDF's version and which standards it claims to follow
  page     draws one page as a JPEG; options are its number (page) and new colours for texts (colours)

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
import pypdfium2.raw as raw
from PIL import ImageChops
from pikepdf import Array, Dictionary, Name, String

import colours
import language
import phrases
import places
import review
from review import RepairError, plural, structure

JAR = os.environ.get('ACCESSURE_JAR', '/opt/accessure.jar')
JAVA_TIMEOUT = 200
LONG_DOCUMENT = 5  # pages; from here on an outline is worth having


def has_tags(pdf):
    # Some programs write an empty structure; that doesn't count.
    return any(e.node.S != Name.Document for e in structure(pdf))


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
    for node in (element.node for element in structure(pdf)):
        if '/Alt' in node and re.fullmatch(r'\s*(image|picture|figure)?\s*\d*\s*', str(node.Alt), re.I):
            del node['/Alt']


def guess_language(doc):
    return language.guess(' '.join(doc[i].get_textpage().get_text_bounded() for i in range(min(len(doc), 20))))


def title_from(name):
    return re.sub(r'[\s_-]+', ' ', re.sub(r'\.pdf$', '', name, flags=re.I)).strip()


def refuse_protected(source):
    """Refuses protected files, and tells whether this one is signed."""
    try:
        with pikepdf.open(source) as pdf:
            if pdf.is_encrypted:
                raise RepairError('This PDF is protected. Remove the password or restrictions first, then upload it again.')
            form = pdf.Root.get('/AcroForm')
            return bool('/Perms' in pdf.Root or (isinstance(form, Dictionary) and int(form.get('/SigFlags', 0)) & 1))
    except pikepdf.PasswordError:
        raise RepairError('This PDF is protected with a password. Remove it first, then upload the PDF again.')


SIGNED = 'The original has a digital signature, which isn’t valid anymore after changes.'


def set_title_and_language(pdf, doc, options, guess=True):
    """`guess` fills in what is missing. Without it, only what a person chose is changed."""
    with pdf.open_metadata(set_pikepdf_as_editor=False) as meta:
        old = str(meta.get('dc:title') or '').strip()
        found = old or str(pdf.docinfo.get('/Title', '')).strip()
        title = options.get('title') or found or (title_from(options.get('name', '')) or 'Untitled' if guess else '')
        if title != old and (guess or options.get('title')):
            meta['dc:title'] = title
    if options.get('title'):
        pdf.docinfo['/Title'] = String(title)
    found_lang = str(pdf.Root.get('/Lang', '')).strip()
    lang = options.get('lang') or found_lang or (guess_language(doc) if guess else '')
    if lang and lang != found_lang:
        pdf.Root.Lang = String(lang)
    return (
        {'value': title, 'suggested': guess and not (found or options.get('title')), 'changed': title != old and (guess or bool(options.get('title')))},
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
            text, box = '', phrases.rectangle(annot)
            if box:
                text_page = text_page or doc[i].get_textpage()
                text = ' '.join(text_page.get_text_bounded(box[0] - 1, box[1] - 1, box[2] + 1, box[3] + 1).split())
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


def pages_that_differ(before, after, pages=None):
    a, b = pdfium.PdfDocument(before), pdfium.PdfDocument(after)
    if len(a) != len(b):
        raise RepairError('The repair changed the number of pages, so its result was thrown away.')
    differ = []
    for i in range(len(a)) if pages is None else pages:
        one, two = (doc[i].render(scale=0.6).to_pil().convert('L') for doc in (a, b))
        # Small rounding differences at the edges of letters are invisible.
        if one.size != two.size or sum(ImageChops.difference(one, two).histogram()[64:]) > one.width * one.height * 0.0005:
            differ.append(i + 1)
    return differ


def compare(source, target, warnings, pages=None):
    differ = pages_that_differ(source, target, pages)
    if differ:
        shown = ', '.join(map(str, differ[:20])) + (' and more' if len(differ) > 20 else '')
        warnings.insert(0, f'Compare with the original: {"page" if len(differ) == 1 else "pages"} {shown} may look different.')
    return not differ


def repair(source, target, options):
    changes, warnings = [], []
    signed = refuse_protected(source)
    with pikepdf.open(source) as pdf:
        tagged = has_tags(pdf)

    doc = pdfium.PdfDocument(source)
    method = 'fix'
    path = source
    if not tagged:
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
            kinds = collections.Counter(str(element.node.S) for element in structure(pdf))
            headings = sum(n for kind, n in kinds.items() if re.fullmatch(r'/H\d*', kind))
            found = [plural(n, one, many) for n, one, many in (
                (headings, 'heading', 'headings'), (kinds['/P'], 'paragraph', 'paragraphs'), (kinds['/L'], 'list', 'lists'),
                (kinds['/Table'], 'table', 'tables'), (kinds['/Figure'], 'image', 'images')) if n]
            changes.append('Tags added' + (f': {", ".join(found)}' if found else ''))
            warnings.append('Headings, lists, tables and the reading order were detected automatically, and mistakes are likely. Check them.')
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
        items = review.fix_list_items(pdf, structure(pdf))
        if items:
            changes.append(f'Structure corrected of {plural(items, "list item", "list items")}')
        fonts = drop_font_lists(pdf)
        if fonts:
            changes.append(f'Unneeded character lists removed from {plural(fonts, "font", "fonts")}')
        elements = structure(pdf)
        outline = False
        if len(pdf.pages) >= LONG_DOCUMENT and not review.has_outline(pdf):
            entries = review.outline_entries(review.Layout(pdfium.PdfDocument(path)), elements)
            if len(entries) > 2:
                changes.append(review.make_outline(pdf, entries))
                outline = True
        images = review.images_without_description(elements)
        pdf.save(target)

    same_look = compare(source, target, warnings)
    if signed:
        warnings.insert(0, SIGNED)
    return {'method': method, 'title': title, 'lang': lang, 'changes': changes, 'warnings': warnings,
            'imagesWithout': images, 'outlineMade': outline, 'sameLook': same_look}


def edit(source, target, options):
    warnings, changes = [SIGNED] if refuse_protected(source) else [], []
    recoloured = options.get('colours')
    if recoloured:
        copy = target.with_name('recoloured.pdf')
        n = colours.recolour(source, copy, recoloured)
        changes.append(f'Colour changed of {plural(n, "piece", "pieces")} of text')
        source = copy  # only the colours are different, so everything a person pointed at is still where it was
    doc = pdfium.PdfDocument(source)
    with pikepdf.open(source) as pdf:
        title, lang = set_title_and_language(pdf, doc, options, guess=False)
        corrected, rewritten = review.apply(pdf, source, options)
        links = phrases.correct_links(pdf, options.get('links', {}))
        images = review.images_without_description(structure(pdf))
        pdf.save(target)
    added, pages = phrases.add(target, options.get('newLinks', []), options.get('phrases', []))
    changes += corrected + links + added
    # Only rewritten pages can look different, and comparing is slow.
    same_look = compare(source, target, warnings, sorted({*rewritten, *pages})) and not recoloured
    return {'title': title, 'lang': lang, 'changes': changes, 'warnings': warnings,
            'imagesWithout': images, 'outlineMade': bool(options.get('outline')), 'sameLook': same_look}


def inspect(source):
    refuse_protected(source)
    return {**review.inspect(source), 'links': phrases.listed(source)}


def measure(source):
    doc, addresses = colours.numbered(source)
    empty = [i + 1 for i in range(len(doc)) if doc[i].get_textpage().count_chars() <= 0
             and any(True for _ in doc[i].get_objects(filter=[raw.FPDF_PAGEOBJ_IMAGE], max_depth=3))]
    return {'colours': colours.contrast(doc, addresses), 'forgottenLinks': phrases.suggest_links(source), 'withoutText': empty}


def page(source, target, options):
    number = int(options['page'])
    if options.get('colours'):
        copy = target.with_name('recoloured.pdf')
        with pikepdf.open(source) as pdf:
            exists = 1 <= number <= len(pdf.pages)
        if exists:
            colours.recolour(source, copy, options['colours'], [number - 1])
            source = copy
    return review.render(source, target, number)


ACTIONS = {
    'repair': repair,
    'edit': edit,
    'inspect': lambda source, target, options: inspect(source),
    'measure': lambda source, target, options: measure(source),
    'find': lambda source, target, options: phrases.find(source, options),
    'locate': lambda source, target, options: places.locate(source, options['routes']),
    'about': lambda source, target, options: review.about(source),
    'page': page,
}

if __name__ == '__main__':
    source, target, options = map(pathlib.Path, sys.argv[2:5])
    try:
        result = ACTIONS[sys.argv[1]](source, target, json.loads(options.read_text('utf-8')))
    except RepairError as error:
        result = {'error': str(error)}
    except (pikepdf.PdfError, pdfium.PdfiumError) as error:
        print(repr(error), file=sys.stderr)
        result = {'error': 'This PDF is damaged and couldn’t be repaired.'}
    print(json.dumps(result))
