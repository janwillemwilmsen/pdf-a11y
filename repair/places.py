"""Where on the page an issue is. veraPDF names a place by its route through the file, such as
pages[3](...)/contentStream[0](...)/operators[255]/font[0](Arial) or StructTreeRoot[0](...)/K[2](70 0 obj SETD TD).
"""
import io
import re

import pikepdf
import pypdfium2 as pdfium
from pikepdf import Array, Dictionary

import review

PAGE = re.compile(r'/pages\[(\d+)\]')
ANNOTATION = re.compile(r'/annots\[(\d+)\]')
STREAM = re.compile(r'/contentStream\[0\](?:\([^)]*\))?/(operators|content)\[(\d+)\](.*)', re.S)
ITEM = re.compile(r'/contentItem\[(\d+)\]')
TAG = re.compile(r'/K\[\d+\]\((\d+) (\d+) obj ')
MARKS = ('BMC', 'BDC', 'EMC')


def numbered_as_verapdf(steps):
    """The steps as veraPDF counts them: a picture inside the page's code is three steps there."""
    found = []
    for i, step in enumerate(steps):
        operator = str(step.operator)
        found += [(i, 'BI'), (i, 'ID'), (i, operator)] if operator == 'INLINE IMAGE' else [(i, operator)]
    return found


def groups(steps, loose):
    """The marked pieces at the top level, in order, and with `loose` also what is between them: (first, last, is it marked)."""
    found, opened, start = [], [], 0
    for n, (_, operator) in enumerate(steps):
        if operator in ('BMC', 'BDC'):
            if not opened and loose and start < n:
                found.append((start, n, False))
            opened.append(n)
        elif operator == 'EMC' and opened:
            first = opened.pop()
            if not opened:
                found.append((first + 1, n, True))
                start = n + 1
    if loose and start < len(steps):
        found.append((start, len(steps), False))
    return found


def items(steps, first, last, images):
    """What veraPDF calls the items of a piece: everything it draws, and the marked pieces directly inside it."""
    inner = {begin - 1: (begin, end) for begin, end, _ in ((first + a, first + b, c) for a, b, c in groups(steps[first:last], False))}
    found, n = [], first
    while n < last:
        if n in inner:
            found.append(inner[n])
            n = inner[n][1]
        elif steps[n][1] in review.SHAPES or steps[n][1] in review.TEXT or steps[n][1] == 'INLINE IMAGE' or steps[n][0] in images:
            found.append((n, n + 1))
        n += 1
    return found


def steps_of(route, steps, images):
    """The numbers of the drawing steps that a route leads to."""
    kind, number, rest = STREAM.search(route).groups()
    number = int(number)
    if kind == 'operators':
        return [steps[number][0]] if number < len(steps) else []
    pieces = groups(steps, True)
    if number >= len(pieces):
        return []
    first, last, _ = pieces[number]
    for choice in ITEM.findall(rest):
        inside = items(steps, first, last, images)
        if int(choice) >= len(inside):
            return []
        first, last = inside[int(choice)]
    return sorted({i for i, _ in steps[first:last]})


def drawn(pdf, wanted):
    """Gives the wanted steps of each page a number of their own in a copy, so their place can be looked up with certainty.
    `wanted` is {page: {key: route}}; returns the copy's layout and {key: numbers}."""
    numbers = {}
    for index, routes in wanted.items():
        page = pdf.pages[index]
        steps = list(pikepdf.parse_content_stream(page))
        counted = numbered_as_verapdf(steps)
        blocks = page.obj.get('/Resources', Dictionary()).get('/XObject', Dictionary())
        images = {i for i, step in enumerate(steps) if str(step.operator) == 'Do'
                  and blocks.get(str(step.operands[0]), Dictionary()).get('/Subtype') == '/Image'}
        for key, route in routes.items():
            numbers[key] = steps_of(route, counted, images)
        chosen = {i for key in routes for i in numbers[key]}
        out = []
        for i, step in enumerate(steps):
            operator = str(step.operator)
            if operator in MARKS:
                continue
            paints = operator in review.SHAPES or operator in review.TEXT or operator in ('INLINE IMAGE', 'Do')
            out += [review.content_mark(i), step, review.END] if i in chosen and paints else [step]
        page.obj.Contents = pdf.make_stream(pikepdf.unparse_content_stream(out))
    copy = io.BytesIO()
    pdf.save(copy)
    return review.Layout(pdfium.PdfDocument(copy)), numbers


def annotation_box(annotation):
    box = annotation.get('/Rect') if isinstance(annotation, Dictionary) else None
    return tuple(map(float, box)) if isinstance(box, Array) and len(box) == 4 else None


def tag_place(element, layout, pages):
    """A tag's own content, else the link or field it stands for, else what is around it, such as the row of an empty cell."""
    for near in (element, element.parent):
        if near is None:
            break
        page, box, _ = layout.find(near.refs())
        if box:
            return page, box
        for part in near.descend():
            for kid in review.kids(part.node):
                annotation = kid.get('/Obj') if isinstance(kid, Dictionary) else None
                box = annotation_box(annotation)
                if box and annotation.is_indirect and annotation.objgen in pages:
                    return pages[annotation.objgen], box
    return element.page if element.page is not None else page, None


def locate(source, routes):
    """For each route the page and the box on it. Without a box, only the page is known; without both, it's about the whole file.
    `tags` holds the numbers of the tag and those around it, from the inside out, as in review.inspect."""
    found, wanted = [None] * len(routes), {}
    layout = review.Layout(pdfium.PdfDocument(source))
    with pikepdf.open(source) as pdf:
        elements = review.structure(pdf) if any('/StructTreeRoot' in r for r in routes) else []
        numbers = {id(e): i for i, e in enumerate(elements)}
        tags = {e.node.objgen: e for e in elements if e.node.is_indirect}
        pages = {a.objgen: i for i, page in enumerate(pdf.pages) for a in page.obj.get('/Annots', [])} if tags else {}
        for key, route in enumerate(routes):
            page, box, tag, chain = PAGE.search(route), None, TAG.findall(route), []
            if page:
                index = int(page[1])
                if index >= len(pdf.pages):
                    continue
                annotation = ANNOTATION.search(route)
                if annotation:
                    there = pdf.pages[index].obj.get('/Annots', [])
                    box = annotation_box(there[int(annotation[1])]) if int(annotation[1]) < len(there) else None
                elif STREAM.search(route):
                    wanted.setdefault(index, {})[key] = route
            elif tag and tuple(map(int, tag[-1])) in tags:
                element = tags[tuple(map(int, tag[-1]))]
                chain = [numbers[id(e)] for e in (element, *review.ancestors(element, None))]
                index, box = tag_place(element, layout, pages)
                if index is None:
                    continue
            else:
                continue
            found[key] = {'page': index + 1, 'box': layout.relative(index, box), 'tags': chain}
        if wanted:
            marked, steps = drawn(pdf, wanted)
            for index, there in wanted.items():
                for key in there:
                    found[key]['box'] = marked.relative(index, marked.area(index, [(index, n) for n in steps[key]]))
    return {'places': found}
