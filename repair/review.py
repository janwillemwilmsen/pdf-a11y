"""The review screen's side of the PDF: list what a person can correct, and apply the corrections.

An element's id is its position in document order. That works because a stored PDF never changes:
corrections always make a new file.
"""
import ctypes
import io
import math
import re

import pikepdf
import pypdfium2 as pdfium
import pypdfium2.raw as raw
from pikepdf import Array, ContentStreamInstruction, Dictionary, Name, Operator, String

import language

HEADING = re.compile(r'H[1-6]?')
STANDARD = {'P', 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'Figure', 'Formula', 'Table', 'TR', 'TH', 'TD', 'L', 'LI', 'Lbl', 'LBody', 'TOC', 'Link'}
SHAPES = {'f', 'F', 'f*', 'S', 's', 'B', 'B*', 'b', 'b*', 'sh'}
PATH = {'m', 'l', 'c', 'v', 'y', 'h', 're', 'W', 'W*'}
TEXT = {'Tj', 'TJ', "'", '"'}
# Settings between two pieces of content that don't stop them from sharing one mark.
SETTINGS = {'Td', 'TD', 'Tm', 'T*', 'Tc', 'Tw', 'Tz', 'TL', 'Tf', 'Tr', 'Ts', 'g', 'G', 'rg', 'RG', 'k', 'K', 'cs', 'CS', 'sc', 'SC', 'scn', 'SCN',
            'gs', 'w', 'J', 'j', 'M', 'd', 'ri', 'i'}
# Tags that only group other tags, so new tags can go between their parts.
CONTAINERS = {'Document', 'DocumentFragment', 'Part', 'Art', 'Sect', 'Div', 'Aside', 'BlockQuote', 'NonStruct'}
PICTURES = ('Figure', 'Formula')
# Inside these, only pieces of text can stand, not paragraphs or headings.
TEXTS = {'P', 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'Lbl', 'Span', 'Link', 'Caption'}
BLOCKS = CONTAINERS | {'P', 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'Figure', 'Formula', 'Table', 'L', 'TOC'}
STANDARD_NAMESPACES = {'http://iso.org/pdf/ssn', 'http://iso.org/pdf2/ssn'}
LOOSE = 1_000_000  # numbers from here on stand for untagged content, see `stamp`


class RepairError(Exception):
    """A problem that can be shown to the user."""


# ---- Structure ----

class Element:
    def __init__(self, node, parent, page, kind):
        self.node, self.parent, self.page, self.kind = node, parent, page, kind
        self.children, self.content, self.objects = [], [], 0
        self.parts = []  # both the children and the content, in reading order

    def within(self, kinds):
        up = self.parent
        while up:
            if up.kind in kinds:
                return True
            up = up.parent
        return False

    def descend(self):
        yield self
        for child in self.children:
            yield from child.descend()

    def refs(self):
        """(page, mcid) pairs of all content below this element; mcid is None inside reused content."""
        found, todo = [], [self]
        while todo:
            part = todo.pop()
            if isinstance(part, Element):
                todo += reversed(part.parts)
            else:
                found.append(part)
        return found


def kids(node):
    k = node.get('/K')
    return list(k) if isinstance(k, Array) else [] if k is None else [k]


def in_standard_namespace(space):
    return isinstance(space, Dictionary) and str(space.get('/NS')) in STANDARD_NAMESPACES


def retag(node, kind):
    node.S = Name('/' + kind)
    # In a program's own namespace, a standard tag would mean nothing.
    if '/NS' in node and not in_standard_namespace(node.NS):
        del node['/NS']


def structure(pdf):
    """All structure elements in document order."""
    root = pdf.Root.get('/StructTreeRoot')
    if not isinstance(root, Dictionary):
        return []
    roles = root.get('/RoleMap')
    pages = {page.obj.objgen: i for i, page in enumerate(pdf.pages)}

    def kind_of(node):
        """The standard tag. A program's own tags lead to one, in PDF 2.0 through their namespace."""
        tag, space = str(node.S), node.get('/NS')
        for _ in range(10):
            own = space.get('/RoleMapNS') if isinstance(space, Dictionary) else None
            if isinstance(own, Dictionary) and tag in own:
                target = own[tag]
                tag, space = (str(target[0]), target[1]) if isinstance(target, Array) else (str(target), None)
            elif in_standard_namespace(space) or tag[1:] in STANDARD or not isinstance(roles, Dictionary) or tag not in roles:
                break
            else:
                tag = str(roles[tag])
        return tag[1:]

    def page_of(node, inherited):
        page = node.get('/Pg')
        return pages.get(page.objgen) if isinstance(page, Dictionary) else inherited

    found, seen = [], set()
    stack = [(kid, None, None) for kid in reversed(kids(root))]
    while stack:
        node, parent, page = stack.pop()
        if isinstance(node, int):
            if parent and page is not None:
                parent.content.append((page, node))
                parent.parts.append(parent.content[-1])
        elif isinstance(node, Dictionary):
            page = page_of(node, page)
            if '/S' not in node:
                if parent and node.get('/Type') == Name.OBJR:
                    parent.objects += 1
                elif parent and '/MCID' in node and page is not None:
                    parent.content.append((page, None if '/Stm' in node else int(node.MCID)))
                    parent.parts.append(parent.content[-1])
                continue
            if node.is_indirect:
                if node.objgen in seen:
                    continue
                seen.add(node.objgen)
            element = Element(node, parent, page, kind_of(node))
            if parent:
                parent.children.append(element)
                parent.parts.append(element)
            found.append(element)
            stack.extend((kid, element, page) for kid in reversed(kids(node)))
    return found


def description(node):
    return (str(node.get('/Alt', '')).strip() or str(node.get('/ActualText', '')).strip())


def images_without_description(elements):
    return sum(1 for e in elements if e.kind in ('Figure', 'Formula') and not description(e.node))


# ---- Positions and text ----

def inside(form):
    """The objects in a reused block, including those in blocks inside it."""
    for i in range(max(raw.FPDFFormObj_CountObjects(form), 0)):
        obj = raw.FPDFFormObj_GetObject(form, i)
        if raw.FPDFPageObj_GetType(obj) == raw.FPDF_PAGEOBJ_FORM:
            yield from inside(obj)
        else:
            yield obj


def object_text(obj, textpage, starts):
    kind = raw.FPDFPageObj_GetType(obj)
    if kind == raw.FPDF_PAGEOBJ_FORM:
        return ''.join(object_text(part, textpage, starts) for part in inside(obj))
    if kind != raw.FPDF_PAGEOBJ_TEXT:
        return ''
    size = raw.FPDFTextObj_GetText(obj, textpage.raw, None, 0)
    buffer = ctypes.create_string_buffer(size + 2)
    raw.FPDFTextObj_GetText(obj, textpage.raw, ctypes.cast(buffer, ctypes.POINTER(raw.FPDF_WCHAR)), size)
    text = buffer.raw[:size].decode('utf-16-le', 'ignore').rstrip('\0')
    return ' ' + text if text and address(obj) in starts else text


def text_line(obj):
    """Height of the baseline and size of the letters."""
    size = ctypes.c_float()
    raw.FPDFTextObj_GetFontSize(obj.raw, size)
    matrix = obj.get_matrix()
    return matrix.f, abs(size.value) * math.hypot(matrix.c, matrix.d)


def address(pointer):
    return ctypes.cast(pointer, ctypes.c_void_p).value


def objects_after_space(textpage):
    """Text objects that start a new word: PDFs often place parts of words, or whole words without a space, separately."""
    found, last, space = set(), None, False
    for i in range(textpage.count_chars()):
        if raw.FPDFText_IsGenerated(textpage.raw, i) == 1:
            space = True
            continue
        current = address(raw.FPDFText_GetTextObject(textpage.raw, i))
        if current != last and space:
            found.add(current)
        last, space = current, False
    return found


def union(a, b):
    return b if a is None else (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3]))


def clean(text):
    return ' '.join(text.replace('\x02', '-').split())


def relative(page, box):
    """The box as x, y, width and height in fractions of the page as shown, so rotation and cropping are included."""
    points = []
    for x, y in ((box[0], box[1]), (box[2], box[3])):
        px, py = ctypes.c_int(), ctypes.c_int()
        raw.FPDF_PageToDevice(page.raw, 0, 0, 10000, 10000, 0, x, y, px, py)
        points.append([min(max(v.value / 10000, 0), 1) for v in (px, py)])
    (x1, y1), (x2, y2) = points
    return [round(v, 4) for v in (min(x1, x2), min(y1, y2), abs(x2 - x1), abs(y2 - y1))]


class Layout:
    """Where tagged content is on the pages, and what it says. Boxes are left, bottom, right, top."""

    def __init__(self, doc):
        self.doc, self.cache = doc, {}

    def page(self, index):
        if index not in self.cache:
            page = self.doc[index]
            textpage = page.get_textpage()
            marked, loose, starts = {}, {}, objects_after_space(textpage)
            for obj in page.get_objects(max_depth=1):
                box = obj.get_bounds()
                text = object_text(obj.raw, textpage, starts)
                mcid = raw.FPDFPageObj_GetMarkedContentID(obj.raw)
                if mcid >= LOOSE:
                    line = text_line(obj) if obj.type == raw.FPDF_PAGEOBJ_TEXT else None
                    loose.setdefault(mcid - LOOSE, []).append((box, text, line))
                elif mcid >= 0:
                    marked.setdefault(mcid, []).append((box, text))
            self.cache[index] = (page, marked, loose)
        return self.cache[index]

    def find(self, refs):
        """Page, box and text of a piece of content; the box covers only its first page."""
        page = refs[0][0] if refs else None
        box, text = None, ''
        for index, mcid in refs:
            for part, words in self.page(index)[1].get(mcid, []):
                if index == page:
                    box = union(box, part)
                text += words
            text += ' ' if box is None else ''
        return page, box, clean(text)

    def area(self, index, refs):
        """The box of a piece of content on one page."""
        box = None
        for page, mcid in refs:
            for part, _ in self.page(index)[1].get(mcid, []) if page == index else []:
                box = union(box, part)
        return box

    def relative(self, index, box):
        return None if box is None else relative(self.page(index)[0], box)


# ---- What can be corrected ----

def has_outline(pdf):
    outlines = pdf.Root.get('/Outlines')
    return isinstance(outlines, Dictionary) and '/First' in outlines


def table_rows(table):
    rows = [e for e in table.descend() if e.kind == 'TR' and not any(up.kind == 'Table' and up is not table for up in ancestors(e, table))]
    return [[c for c in row.children if c.kind in ('TH', 'TD')] for row in rows]


def ancestors(element, until):
    up = element.parent
    while up and up is not until:
        yield up
        up = up.parent


def table_attributes(node):
    found = node.get('/A')
    for item in (list(found) if isinstance(found, Array) else [found]):
        if isinstance(item, Dictionary) and item.get('/O') == Name.Table:
            return item
    return None


def is_header(cell):
    return cell.kind == 'TH' and '/Scope' in (table_attributes(cell.node) or {})


def span(cell, name):
    try:
        return max(int((table_attributes(cell.node) or {}).get(name, 1)), 1)
    except (TypeError, ValueError):
        return 1


def cell_details(cell, place):
    where, text = place(cell)
    scope = str(table_attributes(cell.node).Scope)[1:] if is_header(cell) else '?' if cell.kind == 'TH' else ''
    return {**where, 'text': text[:80], 'header': scope, 'colSpan': span(cell, '/ColSpan'), 'rowSpan': span(cell, '/RowSpan')}


# ---- Untagged content ----

def block_kind(block, resources, seen=()):
    """What to do with a reused block or picture without tags of its own: None if its contents are already decoration,
    'mixed' if only some are (it can then only be decoration as a whole), and otherwise 'graphics'."""
    if not isinstance(block, pikepdf.Stream) or block.get('/Subtype') != Name.Form:
        return 'graphics'
    if '/StructParents' in block or block.objgen in seen:
        return None
    resources = block.get('/Resources', resources)
    xobjects = resources.get('/XObject', Dictionary())
    found, stack = set(), []
    for step in pikepdf.parse_content_stream(block):
        operator = str(step.operator)
        if operator in ('BMC', 'BDC'):
            stack.append(str(step.operands[0]) == '/Artifact')
        elif operator == 'EMC' and stack:
            stack.pop()
        elif operator in SHAPES or operator in TEXT or operator in ('INLINE IMAGE', 'Do'):
            if any(stack):
                found.add('decoration')
            elif operator == 'Do':
                found.add(block_kind(xobjects.get(str(step.operands[0])), resources, (*seen, block.objgen)))
            else:
                found.add('graphics')
    found.discard(None)
    if 'mixed' in found or found == {'decoration', 'graphics'}:
        return 'mixed'
    return 'graphics' if found == {'graphics'} else None


class Content:
    """The drawing steps of a page. `loose` holds the kind, first and last step of each untagged piece."""

    def __init__(self, page, bare=False):
        """With `bare`, numbers in the content don't count, because there are no tags that they could belong to."""
        self.page, self.steps, self.loose, self.marks = page, list(pikepdf.parse_content_stream(page)), [], {}
        self.changed = False
        resources = page.get('/Resources', Dictionary())
        properties = resources.get('/Properties', Dictionary())
        xobjects = resources.get('/XObject', Dictionary())
        stack, path, blocks = [], None, {}
        for i, step in enumerate(self.steps):
            operator = str(step.operator)
            if operator in ('BMC', 'BDC'):
                info = step.operands[1] if operator == 'BDC' else None
                if isinstance(info, Name):
                    info = properties.get(str(info))
                mcid = int(info.MCID) if isinstance(info, Dictionary) and '/MCID' in info else None
                if bare and mcid is not None:
                    self.steps[i], mcid = ContentStreamInstruction([Name.Span], Operator('BMC')), None
                    self.changed = True
                stack.append(mcid is not None or str(step.operands[0]) == '/Artifact')
                if mcid is not None:
                    self.marks[i] = mcid
            elif operator == 'EMC' and stack:
                stack.pop()
            elif operator in PATH:
                path = i if path is None else path
                continue
            elif not any(stack):
                if operator in SHAPES:
                    self.loose.append(('shapes', i if path is None else path, i))
                elif operator in TEXT:
                    self.loose.append(('text', i, i))
                elif operator == 'INLINE IMAGE':
                    self.loose.append(('graphics', i, i))
                elif operator == 'Do':
                    name = str(step.operands[0])
                    if name not in blocks:
                        blocks[name] = block_kind(xobjects.get(name), resources)
                    if blocks[name]:
                        self.loose.append((blocks[name], i, i))
            path = None

    def runs(self, pieces):
        """Joins pieces that follow each other directly: (first step, last step)."""
        found, last = [], None
        for n in sorted(pieces):
            _, first, end = self.loose[n]
            if last == n - 1 and all(str(step.operator) in SETTINGS for step in self.steps[found[-1][1] + 1:first]):
                found[-1][1] = end
            else:
                found.append([first, end])
            last = n
        return found

    def rewrite(self, pdf, wrap, hide=()):
        """Puts marks around runs of steps, and turns tagged content with the numbers in `hide` into decoration."""
        begin, end = {}, {last for _, last, _ in wrap}
        for first, _, mark in wrap:
            begin[first] = mark
        out = []
        for i, step in enumerate(self.steps):
            if i in begin:
                out.append(begin[i])
            out.append(DECORATION if self.marks.get(i) in hide else step)
            if i in end:
                out.append(ContentStreamInstruction([], Operator('EMC')))
        self.page.obj.Contents = pdf.make_stream(pikepdf.unparse_content_stream(out))


DECORATION = ContentStreamInstruction([Name.Artifact], Operator('BMC'))
END = ContentStreamInstruction([], Operator('EMC'))


def content_mark(number):
    return ContentStreamInstruction([Name.Span, Dictionary(MCID=number)], Operator('BDC'))


def stamp(source, pages=None):
    """Numbers every untagged piece in a copy, so its place on the page can be looked up with certainty.
    Returns the layout of that copy, and the kinds of the pieces per page."""
    kinds, copy = {}, io.BytesIO()
    with pikepdf.open(source) as pdf:
        bare = not structure(pdf)
        for number, page in enumerate(pdf.pages):
            if pages is not None and number not in pages:
                continue
            content = Content(page, bare)
            if content.loose:
                kinds[number] = [kind for kind, _, _ in content.loose]
                content.rewrite(pdf, [(first, last, content_mark(LOOSE + n)) for n, (_, first, last) in enumerate(content.loose)])
        pdf.save(copy)
    return Layout(pdfium.PdfDocument(copy)), kinds


def make_part(kind, pieces, box=None, text=''):
    return {'kind': kind, 'pieces': pieces, 'box': box, 'text': text}


def group_shapes(shapes, size):
    """Shapes close to each other belong together, such as those of a chart. Large ones are backgrounds."""
    large = [s for s in shapes if (s[1][2] - s[1][0]) * (s[1][3] - s[1][1]) > size[0] * size[1] / 2]
    small = [s for s in shapes if s not in large] if large else shapes
    for gap, most in ((3, 40), (12, 40), (40, 40), (math.inf, 1)):
        groups = []
        for n, box in small:
            pieces = [n]
            touching = True
            while touching:
                touching = [g for g in groups if box[0] - gap <= g[1][2] and g[1][0] <= box[2] + gap and box[1] - gap <= g[1][3] and g[1][1] <= box[3] + gap]
                for group in touching:
                    groups.remove(group)
                    pieces, box = group[0] + pieces, union(box, group[1])
            groups.append((pieces, box))
            if len(groups) > most:
                break
        else:
            break
    boxes = dict(small)
    found = [[make_part('shapes', [n], box)] for n, box in large]
    for pieces, box in groups:
        # Taking a drawing of hundreds of lines apart by hand makes no sense.
        found.append([make_part('shapes', [n], boxes[n]) for n in sorted(pieces)] if len(pieces) <= 60 else [make_part('shapes', pieces, box)])
    return found


BULLET = re.compile(r'\s*([•▪◦‣●○■\uf0b7\uf0a7→⟶➔➢►–—*-]|\d{1,3}[.)])(\s|$)')


def group_text(words):
    """Words on the same line make a part, and lines close below each other a group."""
    lines = []
    for n, box, text, (base, size) in words:
        last = lines[-1] if lines else None
        if last and abs(base - last['base']) < size / 2 and box[0] < last['box'][2] + 1.5 * size and box[2] > last['box'][0] - 1.5 * size:
            last['pieces'].append(n)
            last['box'], last['text'] = union(last['box'], box), last['text'] + text
        else:
            lines.append({**make_part('text', [n], box, text), 'base': base, 'size': size})
    groups = []
    for line in lines:
        last = groups[-1][-1] if groups else None
        size = line['size']
        if (last and not BULLET.match(line['text']) and max(size, last['size']) < 1.2 * min(size, last['size']) + .1
                and size / 2 < last['base'] - line['base'] < 1.8 * size
                and line['box'][0] < last['box'][2] and line['box'][2] > last['box'][0]):
            groups[-1].append(line)
        else:
            groups.append([line])
    return groups


def loose_groups(layout, number, kinds):
    """The untagged content of a page as groups of parts. A part is the smallest thing a person can choose."""
    page, _, places = layout.page(number)
    shapes, words, blank, groups = [], [], [], []
    for n, kind in enumerate(kinds):
        found = places.get(n, [])
        box = None
        for part, _, _ in found:
            box = union(box, part)
        text = ''.join(text for _, text, _ in found)
        if not found or (kind == 'text' and not text.strip()):
            blank.append(n)
        elif kind == 'shapes':
            shapes.append((n, box))
        elif kind == 'text' and found[0][2]:
            words.append((n, box, text, found[0][2]))
        else:
            groups.append([make_part(kind, [n], box, text)])
    groups = group_shapes(shapes, page.get_size()) + groups + group_text(words)
    if blank:
        groups.append([make_part('blank', blank)])
    return groups


def anchors(elements):
    """The tags that new tags can go before or after, in reading order."""
    open_to, found = set(), []
    for element in elements:
        if element.parent is None or id(element.parent) in open_to:
            loose = element.content or element.objects
            if element.kind in CONTAINERS and (not loose or any(child.kind in BLOCKS for child in element.children)):
                open_to.add(id(element))
            else:
                found.append(element)
    return found


def anchors_per_page(elements):
    pages = {}
    for element in anchors(elements):
        for number in dict.fromkeys(page for page, _ in element.refs()) or [element.page]:
            pages.setdefault(number, []).append(element)
    return pages


def suggest_slot(box, places):
    """Where content belongs in the reading order: 0 is before the first tag on the page, 1 after it, and so on."""
    if box is None:
        return len(places)
    middle = (box[1] + box[3]) / 2
    known = [(i, b) for i, b in enumerate(places) if b]
    around = [i for i, b in known if b[0] <= box[0] and b[2] >= box[2] and b[1] <= middle <= b[3]]
    if around:
        return around[-1] + 1
    column = [(i, b) for i, b in known if b[0] < box[2] and b[2] > box[0]]
    for candidates in (column, known):
        above = [(b[1], -i) for i, b in candidates if (b[1] + b[3]) / 2 >= middle]
        if above:
            return 1 - min(above)[1]
        if candidates:
            return min((-b[3], i) for i, b in candidates)[1]
    return 0


def untagged(layout, kinds, elements):
    pages, found = anchors_per_page(elements), []
    for number in kinds:
        tags = pages.get(number, [])
        places = [layout.area(number, tag.refs()) for tag in tags]
        parts, groups = [], []
        for group in loose_groups(layout, number, kinds[number]):
            box = None
            for part in group:
                box = union(box, part['box']) if part['box'] else box
            groups.append({'parts': list(range(len(parts), len(parts) + len(group))), 'slot': suggest_slot(box, places)})
            parts += [{'kind': part['kind'], 'count': len(part['pieces']), 'box': layout.relative(number, part['box']), 'text': clean(part['text'])[:500]}
                      for part in group]
        found.append({'page': number + 1, 'parts': parts, 'groups': groups,
                      'anchors': [{'kind': tag.kind, 'text': layout.find(tag.refs())[2][:80]} for tag in tags]})
    return found


def move_group(element):
    """Tags with the same group can change places: list items in one list, or everything that isn't inside something else."""
    parent = element.parent
    if not element.node.is_indirect or (parent and not parent.node.is_indirect):
        return None
    if element.kind == 'LI' and parent and parent.kind == 'L':
        return id(parent)
    if element.kind in CONTAINERS and any(child.kind in BLOCKS for child in element.children):
        return None
    return 'top' if all(up.kind in CONTAINERS for up in ancestors(element, None)) else None


def tagged(elements, place, spoken):
    """All tagged content in reading order, in the pieces a person thinks in: a paragraph, a table, a list and its items."""
    found, covered, inside, numbers = [], {}, {}, {id(element): i for i, element in enumerate(elements)}
    for i, element in enumerate(elements):
        above = covered.get(id(element.parent))  # None: not part of a piece yet; otherwise how many lists it is in
        picture = element.kind in ('Figure', 'Formula')
        part = element.kind in ('L', 'LI') and above
        container = element.kind in CONTAINERS and above is None
        covered[id(element)] = None if container else (above or 0) + (element.kind == 'L')
        refs = element.content if container else own_refs(element) if element.kind == 'LI' else element.refs()
        inside[id(element)] = inside.get(id(element.parent), [])
        if above is not None and not picture and not part or container and not refs:
            continue
        where, text = place(element, refs)
        if where['box'] or picture:
            group = move_group(element)
            extra = {'group': numbers.get(group, group), 'inside': inside[id(element)]}
            inside[id(element)] = [*inside[id(element)], i]
            other = '' if element.kind == 'L' else language.guess(text, 3, 2)  # its items are asked one by one
            # What a person can make of it: `retag` says which choices make sense, `nested` that it is part of a text.
            extra.update(retag='text' if is_text(element) else 'picture' if picture else '', nested=element.within(TEXTS), canHide=(picture or is_text(element)) and can_hide(element))
            found.append({'id': i, **where, **extra, 'lang': str(element.node.get('/Lang', '')), 'guess': other if other and not spoken.lower().startswith(other) else '', 'kind': element.kind, 'depth': max(covered[id(element)] or 0, 1) - 1,
                          'text': '' if element.kind == 'L' else text[:200], 'alt': description(element.node)[:200] if picture else ''})
    return found


def own_refs(element):
    """The content of a list item without the lists inside it."""
    return [ref for part in element.parts if not isinstance(part, Element) or part.kind != 'L' for ref in (own_refs(part) if isinstance(part, Element) else [part])]


def is_text(element):
    """Whether a person can say what this text is: a heading, a paragraph, or text whose tag only groups."""
    if HEADING.fullmatch(element.kind):
        return True
    if element.kind != 'P' and (element.kind not in CONTAINERS or not element.content or any(child.kind in BLOCKS for child in element.children)):
        return False
    return not element.within({'Table', 'L', 'TOC', 'P', 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'Figure'})


def text_before(elements, texts):
    """The text that each text comes right after, under the same tag: the only one it can be joined to."""
    numbers, found = {id(element): i for i, element in enumerate(elements)}, {}
    for family in [[e for e in elements if e.parent is None], *(e.children for e in elements)]:
        last = None
        for child in family:
            n = numbers[id(child)]
            if n in texts:
                if last is not None:
                    found[n] = last
                last = n
            elif not is_text(child):  # empty pieces in between don't matter
                last = None
    return found


def look_like_lists(elements, texts):
    """Paragraphs in a row that all start with a bullet or number. `texts` holds the text of each paragraph."""
    numbers = {id(element): i for i, element in enumerate(elements)}
    families = [[e for e in elements if e.parent is None], *(e.children for e in elements)]
    found = []
    for family in families:
        run = []
        for child in [*family, None]:
            n = numbers.get(id(child))
            if child and not HEADING.fullmatch(child.kind) and BULLET.match(texts.get(n, '')):
                run.append(n)
                continue
            if len(run) > 1:
                found.append(run)
            run = []
    return sorted(found)


def inspect(source):
    layout, kinds = stamp(source)
    cells_left = 5000  # choosing per cell makes no sense beyond that, and it would make the answer huge
    with pikepdf.open(source) as pdf:
        elements = structure(pdf)
        images, blocks, tables, lists = [], [], [], []

        def place(element, refs=None):
            page, box, text = layout.find(element.refs() if refs is None else refs)
            if page is None:
                page = element.page
            return {'page': None if page is None else page + 1, 'box': None if page is None else layout.relative(page, box)}, text

        for i, element in enumerate(elements):
            if element.kind in ('Figure', 'Formula'):
                where, text = place(element)
                images.append({'id': i, **where, 'kind': element.kind, 'alt': description(element.node), 'text': text[:200],
                               'canHide': can_hide(element)})
            elif is_text(element):
                where, text = place(element)
                if text:
                    blocks.append({'id': i, **where, 'level': element.kind, 'text': text[:300], 'canHide': can_hide(element)})
            elif element.kind == 'L':
                entries = [place(item, own_refs(item))[1][:120] for item in element.children if item.kind == 'LI']
                lists.append({'id': i, **place(element)[0], 'nested': element.within({'L'}), 'count': len(entries), 'items': entries[:8]})
            elif element.kind == 'Table':
                rows = [row for row in table_rows(element) if row]
                if not rows:
                    continue
                where, _ = place(element)
                cells_left -= sum(map(len, rows))
                cells = [[cell_details(cell, place) for cell in row] for row in rows] if cells_left >= 0 else None
                tables.append({
                    'id': i, **where, 'rows': len(rows), 'columns': max(map(len, rows)),
                    'cells': cells, 'headers': sum(is_header(cell) for row in rows for cell in row),
                    'unclear': any(cell.kind == 'TH' and not is_header(cell) for row in rows for cell in row),
                    'preview': [[place(cell)[1][:60] for cell in row[:6]] for row in rows[:4]],
                    'headerRow': all(map(is_header, rows[0])), 'headerColumn': all(is_header(row[0]) for row in rows),
                })
        texts = {block['id']: block['text'] for block in blocks}
        joins = text_before(elements, texts)
        for block in blocks:
            block.update(joinTo=joins.get(block['id']), bullet=bool(BULLET.match(block['text'])))
        lang = str(pdf.Root.get('/Lang', ''))
        with pdf.open_metadata() as meta:
            title = str(meta.get('dc:title') or '')
        return {'pages': len(pdf.pages), 'hasTags': bool(elements), 'outline': has_outline(pdf), 'title': title, 'lang': lang,
                'lists': lists, 'maybeLists': look_like_lists(elements, texts), 'tagged': tagged(elements, place, lang),
                'images': images, 'blocks': blocks, 'tables': tables, 'untagged': untagged(layout, kinds, elements)}


def pdf_version(pdf):
    """The version in the file's first line, unless the document itself names a newer one."""
    return max(pdf.pdf_version, str(pdf.Root.get('/Version', ''))[1:], key=lambda version: float(version) if re.fullmatch(r'\d\.\d', version) else 0)


def about(source):
    """What the PDF says about itself: its version, whether it has tags, and the standards it claims to follow."""
    with pikepdf.open(source) as pdf:
        claims = []
        try:
            with pdf.open_metadata() as meta:
                part = str(meta.get('pdfuaid:part') or '').strip()
                archive = meta.pdfa_status
            if part in ('1', '2'):
                claims.append(f'ua{part}')
            if re.search(rb'declarations/wtpdf/?#accessibility', pdf.Root.Metadata.read_bytes(), re.I):
                claims.append('wt1a')
            if archive:
                claims.append(f'PDF/A-{archive}')
        except Exception:  # broken or missing metadata claims nothing
            pass
        return {'version': pdf_version(pdf), 'tagged': any(e.kind != 'Document' for e in structure(pdf)), 'claims': claims}


def render(source, target, number):
    doc = pdfium.PdfDocument(source)
    if not 1 <= number <= len(doc):
        raise RepairError('This page doesn’t exist.')
    page = doc[number - 1]
    page.render(scale=min(1200 / max(page.get_width(), 1), 4)).to_pil().convert('RGB').save(target, 'JPEG', quality=85)
    return {}


# ---- Corrections ----

def parent_tree(pdf):
    root = pdf.Root.StructTreeRoot
    return pikepdf.NumberTree(root.ParentTree) if '/ParentTree' in root else None


def set_owner(pdf, page, mcid, owner):
    """Keeps the list that leads from content back to its tag in step."""
    tree = parent_tree(pdf)
    key = pdf.pages[page].obj.get('/StructParents')
    if tree is not None and key is not None and int(key) in tree:
        entries = tree[int(key)]
        if isinstance(entries, Array) and mcid < len(entries):
            entries[mcid] = owner


def replace_kids(node, items):
    if items:
        node.K = Array(items)
    elif '/K' in node:
        del node['/K']


def same(a, b):
    return isinstance(a, Dictionary) and isinstance(b, Dictionary) and (a.objgen == b.objgen if a.is_indirect or b.is_indirect else a == b)


def fix_list_items(pdf, elements):
    """A list item may only contain a label and a body, so other parts move into the body."""
    fixed = 0
    for item in elements:
        parts = kids(item.node)
        if item.kind != 'LI' or not parts or not item.node.is_indirect:
            continue
        kinds = {c.node.objgen: c.kind for c in item.children if c.node.is_indirect}
        kind = lambda part: kinds.get(part.objgen) if isinstance(part, Dictionary) and part.is_indirect else None
        if all(kind(part) in ('Lbl', 'LBody') for part in parts) or not all(c.node.is_indirect for c in item.children):
            continue
        labels = [part for part in parts if kind(part) == 'Lbl']
        body = next((part for part in parts if kind(part) == 'LBody'), None)
        # Loose content of the item gets the new body as its owner, which only works for content on a page.
        if any(mcid is None for _, mcid in item.content) or item.objects:
            continue
        inside = []
        for part in parts:
            if kind(part) == 'Lbl':
                continue
            inside.extend(kids(part) if kind(part) == 'LBody' else [part])
        if body is None:
            body = pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name.LBody, P=item.node))
            if '/Pg' in item.node:
                body.Pg = item.node.Pg
        body.K = Array(inside)
        for part in inside:
            if isinstance(part, Dictionary) and '/S' in part:
                part.P = body
        for page, mcid in item.content:
            set_owner(pdf, page, mcid, body)
        replace_kids(item.node, labels + [body])
        fixed += 1
    return fixed


def undo_list(element):
    """Turns a list into ordinary paragraphs. Lists inside it stay."""
    def become(part, kind):
        retag(part.node, kind)
        part.kind = kind

    become(element, 'Div')
    if '/A' in element.node:
        del element.node['/A']  # says how a list is numbered
    for item in element.children:
        if item.kind != 'LI':
            if item.kind in ('Lbl', 'LBody', 'Caption'):
                become(item, 'P')
            continue
        # A paragraph can't hold other blocks, so then every part gets its own place.
        simple = not any(below.kind in BLOCKS - {'NonStruct'} for below in item.descend() if below is not item)
        become(item, 'P' if simple else 'Div')
        for part in item.children:
            if part.kind == 'Lbl':
                become(part, 'Span' if simple else 'P')
            elif part.kind == 'LBody':
                become(part, 'Span' if simple else 'Div' if any(child.kind in BLOCKS for child in part.children) else 'P')


def undo_table(table):
    """Turns a table into ordinary paragraphs, cell by cell. That suits tables that only arrange the page."""
    retag(table.node, 'Div')
    for part in table.descend():
        if part is table or any(up.kind == 'Table' and up is not table for up in ancestors(part, table)):
            continue
        if part.kind in ('THead', 'TBody', 'TFoot', 'TR'):
            retag(part.node, 'Div')
        elif part.kind == 'Caption':
            retag(part.node, 'P')
        elif part.kind in ('TH', 'TD'):
            simple = part.content and not any(below.kind in BLOCKS for below in part.descend() if below is not part)
            retag(part.node, 'P' if simple else 'Div')
            if '/A' in part.node:
                del part.node['/A']  # says which cells a header belongs to


def make_picture(element, layout):
    """Turns a text into an image, which also needs to say how much room it takes."""
    retag(element.node, 'Figure')
    element.kind = 'Figure'
    page, box, _ = layout.find(element.refs())
    if box:
        place = Dictionary(O=Name.Layout, Placement=Name.Block, BBox=Array([round(v, 2) for v in box]))
        old = element.node.get('/A')
        element.node.A = place if old is None else Array([*(old if isinstance(old, Array) else [old]), place])


def rehome(pdf, element, parent):
    """Gives a tag another parent. Its page may have come from the old one."""
    element.parent = parent
    element.node.P = parent.node if parent else pdf.Root.StructTreeRoot
    if '/Pg' not in element.node and element.page is not None:
        element.node.Pg = pdf.pages[element.page].obj


def move_tags(pdf, elements, groups, moves, joined):
    """Moves tags in the reading order, one after the other: [what, 'before' or 'after', which other tag]."""
    left = []
    for move in moves:
        what, side, other = move if isinstance(move, list) and len(move) == 3 else (None, None, None)
        if (type(what) is not int or type(other) is not int or not (0 <= what < len(elements) and 0 <= other < len(elements)) or what == other
                or side not in ('before', 'after') or groups[what] is None or groups[what] != groups[other] or what in joined or other in joined):
            raise RepairError('One of the items can’t be moved there. Reload the page and try again.')
        element, target = elements[what], elements[other]
        for up, change in ((element.parent, 'out'), (target.parent, 'in')):
            above = up.node if up else pdf.Root.StructTreeRoot
            items = [kid for kid in kids(above) if not same(kid, element.node)]
            if change == 'in':
                items.insert(next(i for i, kid in enumerate(items) if same(kid, target.node)) + (side == 'after'), element.node)
            replace_kids(above, items)
        left.append(element.parent)
        rehome(pdf, element, target.parent)
    # Tags that only grouped what was moved away have no use anymore.
    for group in left:
        while group and group.parent and not kids(group.node):
            above = group.parent.node
            replace_kids(above, [kid for kid in kids(above) if not same(kid, group.node)])
            group = group.parent


def join_texts(pdf, elements, joined, edited):
    """Moves each text into the one before it. `joined` leads from an element's number to that of the text before it."""
    for n in sorted(joined):
        first = joined[n]
        while first in joined and joined[first] < first:
            first = joined[first]
        target, element = elements[first] if first < n else None, elements[n]
        between = [e for e in elements[first:n + 1] if e.parent is element.parent and e is not target] if target else []
        if (not target or target.parent is not element.parent or not target.parent or not target.node.is_indirect or edited.get(first) == 'Artifact'
                or any(not is_text(e) or not e.node.is_indirect for e in (target, *between))):
            raise RepairError('One of the texts can’t be joined to the text before it.')
        above = target.parent.node
        moving = [e for e in between if any(same(kid, e.node) for kid in kids(above))]
        replace_kids(above, [kid for kid in kids(above) if not any(same(kid, e.node) for e in moving)])
        for e in moving:
            retag(e.node, 'Span')
            rehome(pdf, e, target)
        replace_kids(target.node, [*kids(target.node), *(e.node for e in moving)])


def make_lists(pdf, elements, chosen):
    """Turns paragraphs into list items. Those that follow each other, or an existing list, make one list."""
    kinds = {e.node.objgen: e.kind for e in elements if e.node.is_indirect}
    parents = {id(e.parent): e.parent for e in chosen}
    for parent in parents.values():
        above, items = parent.node if parent else pdf.Root.StructTreeRoot, []
        wanted = [e for e in chosen if e.parent is parent]
        for kid in kids(above):
            element = next((e for e in wanted if same(kid, e.node)), None)
            if element is None:
                items.append(kid)
                continue
            last = items[-1] if items and isinstance(items[-1], Dictionary) else None
            if last is None or not last.is_indirect or kinds.get(last.objgen, str(last.get('/S'))[1:]) != 'L':
                last = pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name.L, P=element.node.P, K=Array([])))
                items.append(last)
            body = element.node
            item = pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name.LI, P=last, K=Array([body])))
            retag(body, 'LBody')
            body.P = item
            replace_kids(last, [*kids(last), item])
        replace_kids(above, items)


def can_hide(element):
    """Decoration may not contain links or fields, and content that is reused elsewhere can't be marked per place."""
    return bool(element.refs()) and all(mcid is not None for _, mcid in element.refs()) and not any(e.objects for e in element.descend())


def own_content(pdf, number, owners):
    """Registers new content numbers of a page, so that programs can find the tag from the content."""
    root = pdf.Root.StructTreeRoot
    if '/ParentTree' not in root:
        root.ParentTree = pikepdf.NumberTree.new(pdf).obj
    tree = pikepdf.NumberTree(root.ParentTree)
    page = pdf.pages[number].obj
    if '/StructParents' not in page:
        page.StructParents = max([int(root.get('/ParentTreeNextKey', 0)) - 1, *tree.keys()], default=-1) + 1
        root.ParentTreeNextKey = int(page.StructParents) + 1
    key = int(page.StructParents)
    entries = list(tree[key]) if key in tree and isinstance(tree[key], Array) else []
    entries += [None] * (max(owners) + 1 - len(entries))
    for mcid, owner in owners.items():
        entries[mcid] = owner
    tree[key] = pdf.make_indirect(Array(entries))


def insert_tags(pdf, elements, tags, number, slot, nodes):
    """Puts new tags in the reading order. `tags` are the existing ones per page."""
    here = tags.get(number, [])
    if here:
        beside, after = (here[slot - 1], True) if slot else (here[0], False)
    else:
        before = [p for p in tags if p is not None and p < number]
        later = [p for p in tags if p is not None and p > number]
        beside, after = (tags[max(before)][-1], True) if before else (tags[min(later)][0], False) if later else (None, True)
    # A text that was joined to another is now inside it.
    while beside and beside.parent and (not beside.parent.node.is_indirect or beside.parent.kind not in CONTAINERS):
        beside = beside.parent
    if beside:
        parent = beside.parent.node if beside.parent else pdf.Root.StructTreeRoot
        items = kids(parent)
        at = next(i for i, item in enumerate(items) if same(item, beside.node)) + after
    else:
        parent = elements[0].node if elements and elements[0].node.is_indirect else pdf.Root.StructTreeRoot
        items = kids(parent)
        at = len(items)
    for node in nodes:
        node.P = parent
    items[at:at] = nodes
    replace_kids(parent, items)


def read_choices(chosen, pages):
    """Checks what a person chose for untagged content: a list of choices per page, in reading order."""
    choices = {}
    for choice in chosen:
        number, kind = int(choice['page']) - 1, str(choice.get('as'))
        if not 0 <= number < pages or not re.fullmatch(r'Artifact|P|H[1-6]|LI|Figure', kind):
            raise RepairError('Unknown choice for untagged content.')
        choices.setdefault(number, []).append((kind, [int(part) for part in choice['parts']], int(choice.get('slot') or 0), str(choice.get('alt') or '').strip()[:2000]))
    return choices


def tag_untagged(pdf, source, elements, tags, choices, hide):
    """Tags untagged content or marks it as decoration. Returns how many pieces were tagged and on how many pages content was marked."""
    layout, kinds = stamp(source, set(choices)) if choices else (None, {})
    tagged = decorated = 0
    if choices and not elements:  # what is left of tags that were deleted would clash with the new ones
        for page in pdf.pages:
            content = Content(page, bare=True)
            if content.changed:
                content.rewrite(pdf, [])
    if any(kind != 'Artifact' for page in choices.values() for kind, *_ in page) and not elements:
        root = pdf.make_indirect(Dictionary(Type=Name.StructTreeRoot))
        root.K = Array([pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name.Document, P=root))])
        pdf.Root.StructTreeRoot = root
        pdf.Root.MarkInfo = Dictionary(Marked=True)
        elements = structure(pdf)
    # From the last page to the first: pages without tags share the place after an earlier page.
    for number in sorted(set(choices) | set(hide), reverse=True):
        page = pdf.pages[number]
        content = Content(page)
        parts = [part for group in loose_groups(layout, number, kinds.get(number, [])) for part in group] if number in choices else []
        used = [part for _, chosen, _, _ in choices.get(number, []) for part in chosen]
        slots = len(tags.get(number, []))
        if len(set(used)) != len(used) or any(not 0 <= part < len(parts) for part in used) or any(not 0 <= slot <= slots for _, _, slot, _ in choices.get(number, [])):
            raise RepairError('These corrections don’t belong to this version. Reload the page and try again.')
        known = [mcid for _, mcid in (ref for e in elements for ref in e.content if ref[0] == number) if mcid is not None]
        free = max([*known, *content.marks.values()], default=-1) + 1
        wrap, owners, places, pieces = [], {}, {}, []
        for kind, chosen, slot, alt in choices.get(number, []):
            found = [piece for part in chosen for piece in parts[part]['pieces']]
            if kind == 'Artifact':
                pieces += found
                continue
            runs = content.runs(found)
            if not runs:
                continue
            if any(parts[part]['kind'] == 'mixed' for part in chosen):
                raise RepairError('One of the blocks contains decoration, so it can only be marked as decoration as a whole.')
            numbers = list(range(free, free + len(runs)))
            free += len(runs)
            wrap += [(first, last, content_mark(mcid)) for (first, last), mcid in zip(runs, numbers)]
            node = pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name('/' + ('LBody' if kind == 'LI' else kind)), Pg=page.obj, K=Array(numbers)))
            owners.update(dict.fromkeys(numbers, node))
            if kind == 'Figure':
                box = None
                for part in chosen:
                    box = union(box, parts[part]['box']) if parts[part]['box'] else box
                if box:
                    node.A = Dictionary(O=Name.Layout, Placement=Name.Block, BBox=Array([round(v, 2) for v in box]))
                if alt:
                    node.Alt = String(alt)
            nodes = places.setdefault(slot, [])
            if kind == 'LI':
                item = pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name.LI, K=Array([node])))
                node.P = item
                # List items that follow each other make one list.
                if not nodes or nodes[-1].S != Name.L:
                    nodes.append(pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name.L, K=Array([]))))
                item.P = nodes[-1]
                nodes[-1].K.append(item)
            else:
                nodes.append(node)
            tagged += 1
        wrap += [(first, last, DECORATION) for first, last in content.runs(pieces)]
        decorated += bool(pieces)
        content.rewrite(pdf, wrap, hide.get(number, ()))
        for slot, nodes in places.items():
            insert_tags(pdf, elements, tags, number, slot, nodes)
        if owners:
            own_content(pdf, number, owners)
    return tagged, decorated


def outline_entries(layout, elements):
    entries = []
    for element in elements:
        if HEADING.fullmatch(element.kind):
            page, box, text = layout.find(element.refs())
            if text and page is not None:
                entries.append((int(element.kind[1:] or 1), text[:200], page, box, element.node))
    return entries


def make_outline(pdf, entries):
    """Bookmarks from the headings, nested by level."""
    to_tags = float(pdf_version(pdf)) >= 2  # PDF/UA-2 wants bookmarks to lead to the heading's tag, which older PDFs don't know
    with pdf.open_outline() as outline:
        outline.root.clear()
        above = []
        for level, text, page, box, node in entries:
            if to_tags and node.is_indirect:
                place = [Name.XYZ, None, box[3] if box else None, None]
                item = pikepdf.OutlineItem(text, action=Dictionary(S=Name.GoTo, D=Array([pdf.pages[page].obj, *place]), SD=Array([node, *place])))
            else:
                item = pikepdf.OutlineItem(text, page, 'XYZ', top=box[3] if box else None)
            while above and above[-1][0] >= level:
                above.pop()
            (above[-1][1].children if above else outline.root).append(item)
            above.append((level, item))
    return f'Outline (bookmarks) made from {plural(len(entries), "heading", "headings")}'


def set_scope(cell, scope):
    retag(cell.node, 'TH')
    attributes = table_attributes(cell.node)
    if attributes is None:
        attributes = Dictionary(O=Name.Table)
        old = cell.node.get('/A')
        cell.node.A = attributes if old is None else Array([*(old if isinstance(old, Array) else [old]), attributes])
        attributes = table_attributes(cell.node)
    attributes.Scope = Name('/' + scope)


def set_cells(rows, cells):
    """Makes single cells a header or an ordinary cell. The keys are row,column."""
    for key, scope in cells.items():
        r, c = map(int, key.split(',')) if re.fullmatch(r'\d+,\d+', key) else (-1, -1)
        if not (0 <= r < len(rows) and 0 <= c < len(rows[r])) or scope not in ('Column', 'Row', 'Both', ''):
            raise RepairError('Unknown choice for table headers.')
        cell = rows[r][c]
        if scope:
            set_scope(cell, scope)
        else:
            retag(cell.node, 'TD')
            attributes = table_attributes(cell.node)
            if attributes is not None and '/Scope' in attributes:
                del attributes['/Scope']


def plural(n, one, many):
    return f'{n} {one if n == 1 else many}'


def apply(pdf, source, edits):
    """Applies the corrections. Returns what changed and the pages whose content was rewritten."""
    elements = structure(pdf)
    changes = []
    # What the person saw, so before anything changes.
    tags, groups = anchors_per_page(elements), [move_group(element) for element in elements]

    def pick(key, *wanted):
        element = elements[int(key)] if str(key).isdigit() and int(key) < len(elements) else None
        if element is None or not any(re.fullmatch(kind, element.kind) for kind in wanted):
            raise RepairError('These corrections don’t belong to this version. Reload the page and try again.')
        return element

    chosen = edits.get('headings', {})
    pictures = [pick(key, '.*') for key, level in chosen.items() if level == 'Figure']
    if not all(is_text(element) for element in pictures):
        raise RepairError('One of the items can’t become an image.')
    layout = Layout(pdfium.PdfDocument(source)) if pictures else None
    for element in pictures:
        make_picture(element, layout)
    hide, described, hidden = {}, 0, []
    for key, edit in edits.get('images', {}).items():
        element = pick(key, 'Figure', 'Formula')
        if edit.get('decoration'):
            if not can_hide(element):
                raise RepairError('One of the images can’t be marked as decoration, because it contains a link or is used in several places.')
            for page, mcid in element.refs():
                hide.setdefault(page, set()).add(mcid)
            hidden.append(element)
        elif str(edit.get('alt', '')).strip():
            element.node.Alt = String(str(edit['alt']).strip()[:2000])
            described += 1
    for key, lang in edits.get('langs', {}).items():
        element = pick(key, '.*')
        if not re.fullmatch(r'([a-z]{2,3}(-[a-z\d]{2,8})*)?', str(lang), re.I):
            raise RepairError('Choose a language.')
        if lang:
            element.node.Lang = String(lang)
        elif '/Lang' in element.node:
            del element.node['/Lang']
    listed, dropped, joined = [], [], {}
    for key, level in chosen.items():
        element = pick(key, '.*')
        if level == 'Figure':
            continue
        picture = element.kind in PICTURES
        if not is_text(element) and not picture:
            raise RepairError('These corrections don’t belong to this version. Reload the page and try again.')
        if re.fullmatch(r'join:\d+', str(level)):
            joined[int(key)] = int(level[5:])
            continue
        if not re.fullmatch(r'P|H[1-6]|LI|Artifact', str(level)):
            raise RepairError('Unknown heading level.')
        if level == 'LI':
            if not element.node.is_indirect:
                raise RepairError('One of the paragraphs can’t become a list item, because of the way this PDF is built.')
            listed.append(element)
        elif level == 'Artifact':
            if not can_hide(element):
                raise RepairError('One of the texts can’t be marked as decoration, because it contains a link or is used in several places.')
            for page, mcid in element.refs():
                hide.setdefault(page, set()).add(mcid)
            dropped.append(element)
        else:
            if picture and element.within(TEXTS):
                if level != 'P':
                    raise RepairError('One of the images is part of a text, so it can only become ordinary text.')
                level = 'Span'
            retag(element.node, level)
            element.kind = level
        if picture and level != 'Artifact' and '/Alt' in element.node:
            del element.node['/Alt']  # a screen reader would read it instead of the text
    for key, mode in edits.get('lists', {}).items():
        if mode != 'paragraphs':
            raise RepairError('Unknown choice for a list.')
        undo_list(pick(key, 'L'))
    for key, mode in edits.get('tables', {}).items():
        table = pick(key, 'Table')
        if mode == 'none':
            undo_table(table)
            continue
        rows = [row for row in table_rows(table) if row]
        if isinstance(mode, dict) and isinstance(mode.get('cells'), dict):
            set_cells(rows, mode['cells'])
            continue
        if mode not in ('row', 'column', 'both') or not rows:
            raise RepairError('Unknown choice for table headers.')
        for r, row in enumerate(rows):
            for c, cell in enumerate(row):
                top, side = r == 0 and mode != 'column', c == 0 and mode != 'row'
                if top or side:
                    set_scope(cell, 'Both' if top and side else 'Column' if top else 'Row')
                elif cell.kind == 'TH' and not is_header(cell):
                    set_scope(cell, 'Row' if c == 0 else 'Column')

    choices = read_choices(edits.get('untagged', []), len(pdf.pages))
    join_texts(pdf, elements, joined, {int(key): level for key, level in chosen.items()})
    moves = edits.get('moves', [])
    move_tags(pdf, elements, groups, moves, joined)
    tagged, decorated = tag_untagged(pdf, source, elements, tags, choices, hide)
    make_lists(pdf, elements, listed)
    for element in hidden + dropped:
        for page, mcid in element.refs():
            set_owner(pdf, page, mcid, None)
        above = element.parent.node if element.parent else pdf.Root.StructTreeRoot
        replace_kids(above, [kid for kid in kids(above) if not same(kid, element.node)])

    for n, one, many in (
        (described, 'image was given a description', 'images were given a description'),
        (len(hidden), 'image was marked as decoration', 'images were marked as decoration'),
        (len(edits.get('langs', {})), 'text had its language changed', 'texts had their language changed'),
        (len(chosen), 'item got another tag', 'items got another tag'),
        (len(edits.get('lists', {})), 'list was turned into paragraphs', 'lists were turned into paragraphs'),
        (sum(mode == 'none' for mode in edits.get('tables', {}).values()), 'table was turned into paragraphs', 'tables were turned into paragraphs'),
        (sum(mode != 'none' for mode in edits.get('tables', {}).values()), 'table had its header cells corrected', 'tables had their header cells corrected'),
        (len({move[0] for move in moves}), 'item was moved in the reading order', 'items were moved in the reading order'),
        (tagged, 'piece of untagged content was tagged', 'pieces of untagged content were tagged'),
        (decorated, 'page had untagged content marked as decoration', 'pages had untagged content marked as decoration'),
    ):
        if n:
            changes.append(plural(n, one, many))
    if edits.get('outline'):
        copy = io.BytesIO()
        pdf.save(copy)  # so that new headings can be read too
        changes.append(make_outline(pdf, outline_entries(Layout(pdfium.PdfDocument(copy)), structure(pdf))))
    return changes, sorted(set(hide) | set(choices))
