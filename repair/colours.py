"""Contrast between text and background: measure it, and change the colour of text.

Every drawing step that shows text has an address: the content stream it is in ('p0' for the first page,
'o12' for reused block 12) and its number among the text steps there. Addresses stay valid because a stored PDF never changes.
"""
import ctypes
import io
import re

import pikepdf
import pypdfium2 as pdfium
import pypdfium2.raw as raw
from pikepdf import ContentStreamInstruction, Dictionary, Name, Operator

from review import TEXT, RepairError, clean, content_mark, object_text, objects_after_space, relative, union

LARGE, LARGE_BOLD = 18, 14  # points; WCAG asks less contrast of large text
PLACES = 200  # per colour; more places aren't worth listing one by one
FILL = {'g', 'rg', 'k', 'cs', 'sc', 'scn'}


# ---- Finding text steps ----

def streams(pdf, number, seen):
    """The content streams that draw a page: (address, stream or page, steps). Reused blocks come only once."""
    page = pdf.pages[number]
    todo = [(f'p{number}', page, page.get('/Resources', Dictionary()))]
    while todo:
        key, stream, resources = todo.pop()
        yield key, stream, list(pikepdf.parse_content_stream(stream))
        blocks = resources.get('/XObject', Dictionary()) if isinstance(resources, Dictionary) else {}
        for block in blocks.values():
            if isinstance(block, pikepdf.Stream) and block.get('/Subtype') == Name.Form and block.objgen not in seen:
                seen.add(block.objgen)
                todo.append((f'o{block.objgen[0]}', block, block.get('/Resources', resources)))


def write(pdf, stream, steps):
    data = pikepdf.unparse_content_stream(steps)
    if isinstance(stream, pikepdf.Stream):
        stream.write(data)
    else:
        stream.obj.Contents = pdf.make_stream(data)


def number_texts(pdf, pages=None):
    """Gives every text step a number of its own instead of the existing marks. Returns the addresses by number.
    Only for copies: it takes the content away from its tags."""
    addresses, seen = [], set()
    for number in range(len(pdf.pages)) if pages is None else pages:
        for key, stream, steps in streams(pdf, number, seen):
            out, count = [], 0
            for step in steps:
                operator = str(step.operator)
                if operator in ('BMC', 'BDC') and str(step.operands[0]) != '/OC':  # that one can hide a layer
                    out.append(ContentStreamInstruction([Name.X], Operator('BMC')))
                elif operator in TEXT:
                    out += [content_mark(len(addresses)), step, ContentStreamInstruction([], Operator('EMC'))]
                    addresses.append((key, count))
                    count += 1
                else:
                    out.append(step)
            write(pdf, stream, out)
    return addresses


# ---- Measuring ----

def luminance(colour):
    parts = [v / 255 / 12.92 if v / 255 <= .04045 else ((v / 255 + .055) / 1.055) ** 2.4 for v in colour]
    return .2126 * parts[0] + .7152 * parts[1] + .0722 * parts[2]


def ratio(a, b):
    dark, light = sorted((luminance(a), luminance(b)))
    return (light + .05) / (dark + .05)


def hexed(colour):
    return '#%02x%02x%02x' % tuple(colour)


def text_objects(page):
    """All text on a page with its box, including that in reused blocks, which have their own coordinates."""
    def matrix_of(obj):
        m = raw.FS_MATRIX()
        raw.FPDFPageObj_GetMatrix(obj, m)
        return m.a, m.b, m.c, m.d, m.e, m.f

    def times(m, n):
        return (m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
                m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5])

    def walk(obj, outer):
        kind = raw.FPDFPageObj_GetType(obj)
        if kind == raw.FPDF_PAGEOBJ_FORM:
            matrix = times(matrix_of(obj), outer)
            for i in range(max(raw.FPDFFormObj_CountObjects(obj), 0)):
                yield from walk(raw.FPDFFormObj_GetObject(obj, i), matrix)
        elif kind == raw.FPDF_PAGEOBJ_TEXT:
            edges = [ctypes.c_float() for _ in range(4)]
            if raw.FPDFPageObj_GetBounds(obj, *edges):
                x1, y1, x2, y2 = (e.value for e in edges)
                corners = [(x * outer[0] + y * outer[2] + outer[4], x * outer[1] + y * outer[3] + outer[5]) for x in (x1, x2) for y in (y1, y2)]
                box = tuple(pick(c[axis] for c in corners) for pick in (min, max) for axis in (0, 1))
                m = times(matrix_of(obj), outer)
                size = ctypes.c_float()
                raw.FPDFTextObj_GetFontSize(obj, size)
                yield obj, box, abs(size.value) * (m[2] ** 2 + m[3] ** 2) ** .5

    for i in range(raw.FPDFPage_CountObjects(page.raw)):
        yield from walk(raw.FPDFPage_GetObject(page.raw, i), (1, 0, 0, 1, 0, 0))


def is_bold(obj):
    font = raw.FPDFTextObj_GetFont(obj)
    if raw.FPDFFont_GetWeight(font) >= 700:
        return True
    size = raw.FPDFFont_GetBaseFontName(font, None, 0)
    name = ctypes.create_string_buffer(size + 1)
    raw.FPDFFont_GetBaseFontName(font, name, size)
    return bool(re.search(rb'bold|black|heavy', name.value, re.I))


def fill_of(obj):
    parts = [ctypes.c_uint() for _ in range(4)]
    if not raw.FPDFPageObj_GetFillColor(obj, *parts):
        return None, 1
    return tuple(p.value for p in parts[:3]), parts[3].value / 255


def blend(colour, alpha, behind):
    return tuple(round(c * alpha + b * (1 - alpha)) for c, b in zip(colour, behind))


def behind_text(picture):
    """The colours behind a piece of text, with how much of it each covers; one colour if that is nearly all there is."""
    colours = picture.getcolors(picture.width * picture.height)
    total = sum(n for n, _ in colours)
    most, colour = max(colours)
    if most >= .7 * total:
        return [(1, colour)]
    if len(colours) > 600:
        picture = picture.resize((min(picture.width, 40), min(picture.height, 15)), 0)
        colours = picture.getcolors(picture.width * picture.height)
        total = sum(n for n, _ in colours)
    return sorted(((n / total, colour) for n, colour in colours), reverse=True)


def low_contrast(doc, index):
    """The text on a page that has, or may have, too little contrast, in the order in which it is drawn."""
    page = doc[index]
    scale = min(2, 3000 / max(page.get_width(), page.get_height(), 1))
    textpage = page.get_textpage()
    starts = objects_after_space(textpage)
    texts = list(text_objects(page))
    if not texts:
        return
    shown = page.render(scale=scale).to_pil().convert('RGB')
    found = []
    for obj, box, size in texts:
        words = object_text(obj, textpage, starts)
        # Only text that is filled with a colour; the rest is invisible or only an outline.
        if words.strip() and raw.FPDFTextObj_GetTextRenderMode(obj) in (0, 2, 4, 6):
            found.append((obj, box, size, words))
    for obj, _, _ in texts:
        raw.FPDFTextObj_SetTextRenderMode(obj, raw.FPDF_TEXTRENDERMODE_INVISIBLE)
    empty = page.render(scale=scale).to_pil().convert('RGB')
    for obj, box, size, words in found:
        place = relative(page, box)
        x, y, width, height = (v * side for v, side in zip(place, (shown.width, shown.height) * 2))
        area = (int(x), int(y), min(int(x + width) + 1, shown.width), min(int(y + height) + 1, shown.height))
        if area[0] >= area[2] or area[1] >= area[3]:
            continue  # outside the page
        without = empty.crop(area)
        if shown.crop(area).tobytes() == without.tobytes():
            continue  # behind something else
        colour, alpha = fill_of(obj)
        large = size >= LARGE or size >= LARGE_BOLD and is_bold(obj)
        needed = 3 if large else 4.5
        colours = behind_text(without)
        ratios = [(part, ratio(blend(colour, alpha, behind), behind)) for part, behind in colours] if colour else []
        low = sum(part for part, value in ratios if value < needed)
        if colour and low <= .1:
            continue
        clear = bool(colour) and low >= .9
        behind = max(((part, c) for part, c in colours if not colour or ratio(blend(colour, alpha, c), c) < needed), default=(0, None))[1] if clear else None
        yield {'number': raw.FPDFPageObj_GetMarkedContentID(obj), 'colour': colour, 'alpha': round(alpha, 2), 'large': large,
               'behind': behind, 'box': box, 'text': words}


def group_by_colour(found, addresses):
    """Texts with the same colours together. `found` holds (page number, text) pairs."""
    groups = []
    for index, text in found:
        def fits(group):
            if any(group[key] != text[key] for key in ('colour', 'alpha', 'large')) or (group['behind'] is None) != (text['behind'] is None):
                return False
            return text['behind'] is None or max(abs(a - b) for a, b in zip(group['first'], text['behind'])) <= 12

        group = next(filter(fits, groups), None)
        if group is None:
            group = {key: text[key] for key in ('colour', 'alpha', 'large', 'behind')} | {'first': text['behind'], 'texts': set(), 'places': []}
            groups.append(group)
        # Backgrounds that are nearly the same count as one; the new colour has to work on the worst.
        if text['behind'] and ratio(text['colour'], text['behind']) < ratio(text['colour'], group['behind']):
            group['behind'] = text['behind']
        group['texts'].add(addresses[text['number']])
        last, box = group['places'][-1] if group['places'] else None, text['box']
        height = box[3] - box[1]
        if last and last[0] == index and abs(last[1][1] + last[1][3] - box[1] - box[3]) < height and -height < box[0] - last[1][2] < height * 1.5:
            last[1], last[2] = union(last[1], box), last[2] + text['text']
        else:
            group['places'].append([index, box, text['text']])
    return groups


def contrast(doc, addresses):
    found = [(index, text) for index in range(len(doc)) for text in low_contrast(doc, index)]
    answer = []
    for group in group_by_colour(found, addresses):
        texts = {}
        for key, number in sorted(group['texts']):
            texts.setdefault(key, []).append(number)
        colour, behind = group['colour'], group['behind']
        answer.append({
            'colour': hexed(colour) if colour else None, 'background': hexed(behind) if behind else None, 'alpha': group['alpha'], 'large': group['large'],
            'ratio': int(ratio(blend(colour, group['alpha'], behind), behind) * 100) / 100 if behind else None,  # rounding up could hide a failure
            'needed': 3 if group['large'] else 4.5, 'count': len(group['places']), 'texts': texts,
            'places': [{'page': index + 1, 'box': relative(doc[index], box), 'text': clean(words)[:120]} for index, box, words in group['places'][:PLACES]]})
    return sorted(answer, key=lambda group: (group['background'] is None, -group['count']))


# ---- Changing colours ----

def read_colours(chosen):
    """New colours per stream: {'p0': {text number: (red, green, blue)}}."""
    wanted = {}
    for choice in chosen:
        if not re.fullmatch(r'#[0-9a-f]{6}', str(choice.get('to')), re.I) or not isinstance(choice.get('texts'), dict):
            raise RepairError('Unknown colour.')
        colour = tuple(int(choice['to'][i:i + 2], 16) for i in (1, 3, 5))
        for key, numbers in choice['texts'].items():
            wanted.setdefault(key, {}).update((int(n), colour) for n in numbers)
    return wanted


def recolour(source, target, chosen, pages=None):
    """Saves a copy in which the chosen texts have another colour. Returns how many texts changed."""
    wanted, changed, seen = read_colours(chosen), set(), set()
    with pikepdf.open(source) as pdf:
        for number in range(len(pdf.pages)) if pages is None else pages:
            for key, stream, steps in streams(pdf, number, seen):
                if key not in wanted:
                    continue
                out, count, above = [], 0, []
                space = colour = own = None  # the steps that set the current colour, and the new colour while it is in use
                for step in steps:
                    operator = str(step.operator)
                    to = None
                    if operator in TEXT:
                        to = wanted[key].get(count)
                        if to:
                            changed.add((key, count))
                        count += 1
                    # Back to the old colour as soon as anything else could be drawn with it.
                    if own and (operator in FILL or operator not in ('Td', 'TD', 'Tm', 'T*', 'Tc', 'Tw', 'Tz', 'TL', 'Tf', 'Ts')) and to != own:
                        out += [s for s in (space, colour) if s] or [ContentStreamInstruction([0], Operator('g'))]
                        own = None
                    if to and to != own:
                        out.append(ContentStreamInstruction([round(v / 255, 4) for v in to], Operator('rg')))
                        own = to
                    out.append(step)
                    if operator == 'q':
                        above.append((space, colour))
                    elif operator == 'Q' and above:
                        space, colour = above.pop()
                    elif operator == 'cs':
                        space, colour = step, None
                    elif operator in ('sc', 'scn'):
                        colour = step
                    elif operator in FILL:
                        space, colour = None, step
                write(pdf, stream, out)
        pdf.save(target)
    if pages is None and len(changed) != sum(map(len, wanted.values())):
        raise RepairError('These corrections don’t belong to this version. Reload the page and try again.')
    return len(changed)


def numbered(source, pages=None):
    """A copy of the PDF in which every text has a number, opened for reading, and the addresses by number."""
    copy = io.BytesIO()
    with pikepdf.open(source) as pdf:
        addresses = number_texts(pdf, pages)
        pdf.save(copy)
    return pdfium.PdfDocument(copy), addresses
