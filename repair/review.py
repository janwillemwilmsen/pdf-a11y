"""The review screen's side of the PDF: list what a person can correct, and apply the corrections.

An element's id is its position in document order. That works because a stored PDF never changes:
corrections always make a new file.
"""
import ctypes
import re

import pikepdf
import pypdfium2 as pdfium
import pypdfium2.raw as raw
from pikepdf import Array, Dictionary, Name, Operator, String

HEADING = re.compile(r'H[1-6]?')
STANDARD = {'P', 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'Figure', 'Formula', 'Table', 'TR', 'TH', 'TD', 'L', 'LI', 'Lbl', 'LBody', 'TOC', 'Link'}
SHAPES = {'f', 'F', 'f*', 'S', 's', 'B', 'B*', 'b', 'b*', 'sh'}
PATH = {'m', 'l', 'c', 'v', 'y', 'h', 're', 'W', 'W*'}
TEXT = {'Tj', 'TJ', "'", '"'}


class RepairError(Exception):
    """A problem that can be shown to the user."""


# ---- Structure ----

class Element:
    def __init__(self, node, parent, page, kind):
        self.node, self.parent, self.page, self.kind = node, parent, page, kind
        self.children, self.content, self.objects = [], [], 0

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
        return [ref for element in self.descend() for ref in element.content]


def kids(node):
    k = node.get('/K')
    return list(k) if isinstance(k, Array) else [] if k is None else [k]


def structure(pdf):
    """All structure elements in document order."""
    root = pdf.Root.get('/StructTreeRoot')
    if not isinstance(root, Dictionary):
        return []
    roles = root.get('/RoleMap')
    pages = {page.obj.objgen: i for i, page in enumerate(pdf.pages)}

    def kind_of(tag):
        for _ in range(10):
            if tag[1:] in STANDARD or not isinstance(roles, Dictionary) or tag not in roles:
                break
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
        elif isinstance(node, Dictionary):
            page = page_of(node, page)
            if '/S' not in node:
                if parent and node.get('/Type') == Name.OBJR:
                    parent.objects += 1
                elif parent and '/MCID' in node and page is not None:
                    parent.content.append((page, None if '/Stm' in node else int(node.MCID)))
                continue
            if node.is_indirect:
                if node.objgen in seen:
                    continue
                seen.add(node.objgen)
            element = Element(node, parent, page, kind_of(str(node.S)))
            if parent:
                parent.children.append(element)
            found.append(element)
            stack.extend((kid, element, page) for kid in reversed(kids(node)))
    return found


def description(node):
    return (str(node.get('/Alt', '')).strip() or str(node.get('/ActualText', '')).strip())


def images_without_description(elements):
    return sum(1 for e in elements if e.kind in ('Figure', 'Formula') and not description(e.node))


# ---- Positions and text ----

def is_marked(obj):
    if raw.FPDFPageObj_GetMarkedContentID(obj.raw) >= 0:
        return True
    for i in range(max(raw.FPDFPageObj_CountMarks(obj.raw), 0)):
        size = ctypes.c_ulong()
        buffer = ctypes.create_string_buffer(64)
        mark = raw.FPDFPageObj_GetMark(obj.raw, i)
        raw.FPDFPageObjMark_GetName(mark, ctypes.cast(buffer, ctypes.POINTER(raw.FPDF_WCHAR)), 64, size)
        if buffer.raw[:size.value].decode('utf-16-le', 'ignore').rstrip('\0') == 'Artifact':
            return True
    return False


def object_text(obj, textpage):
    size = raw.FPDFTextObj_GetText(obj.raw, textpage.raw, None, 0)
    buffer = ctypes.create_string_buffer(size + 2)
    raw.FPDFTextObj_GetText(obj.raw, textpage.raw, ctypes.cast(buffer, ctypes.POINTER(raw.FPDF_WCHAR)), size)
    return buffer.raw[:size].decode('utf-16-le', 'ignore').rstrip('\0')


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


class Layout:
    """Where tagged content is on the pages, and what it says. Boxes are left, bottom, right, top."""

    def __init__(self, doc):
        self.doc, self.cache = doc, {}

    def page(self, index):
        if index not in self.cache:
            page = self.doc[index]
            textpage = page.get_textpage()
            marked, loose, starts = {}, [], objects_after_space(textpage)
            for obj in page.get_objects(max_depth=1):
                box = obj.get_bounds()
                text = object_text(obj, textpage) if obj.type == raw.FPDF_PAGEOBJ_TEXT else ''
                if text and address(obj.raw) in starts:
                    text = ' ' + text
                mcid = raw.FPDFPageObj_GetMarkedContentID(obj.raw)
                if mcid >= 0:
                    marked.setdefault(mcid, []).append((box, text))
                elif not is_marked(obj):
                    kind = {raw.FPDF_PAGEOBJ_TEXT: 'text', raw.FPDF_PAGEOBJ_PATH: 'shapes', raw.FPDF_PAGEOBJ_SHADING: 'shapes'}.get(obj.type, 'graphics')
                    loose.append((kind, box, text))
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

    def relative(self, index, box):
        """The box as x, y, width and height in fractions of the page as shown, so rotation and cropping are included."""
        if box is None:
            return None
        page, points = self.page(index)[0], []
        for x, y in ((box[0], box[1]), (box[2], box[3])):
            px, py = ctypes.c_int(), ctypes.c_int()
            raw.FPDF_PageToDevice(page.raw, 0, 0, 10000, 10000, 0, x, y, px, py)
            points.append([min(max(v.value / 10000, 0), 1) for v in (px, py)])
        (x1, y1), (x2, y2) = points
        return [round(v, 4) for v in (min(x1, x2), min(y1, y2), abs(x2 - x1), abs(y2 - y1))]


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


def link_annotations(pdf, layout):
    for number, page in enumerate(pdf.pages):
        annots = page.get('/Annots')
        for i, annot in enumerate(annots if isinstance(annots, Array) else []):
            if isinstance(annot, Dictionary) and annot.get('/Subtype') == Name.Link:
                yield f'{number}-{i}', number, annot


def untagged(pdf, layout):
    groups = []
    for number, page in enumerate(pdf.pages):
        kinds = {}
        mark_untagged(pdf, page, set(), set(), kinds)
        for kind in ('shapes', 'graphics', 'text'):
            if kinds.get(kind):
                parts = [(box, text) for k, box, text in layout.page(number)[2] if k == kind]
                text = clean(' '.join(text for _, text in parts))
                groups.append({'page': number + 1, 'kind': kind, 'count': kinds[kind], 'text': text[:300],
                               'boxes': [layout.relative(number, box) for box, _ in parts[:300]]})
    return groups


def inspect(source):
    layout = Layout(pdfium.PdfDocument(source))
    with pikepdf.open(source) as pdf:
        elements = structure(pdf)
        images, blocks, tables, links = [], [], [], []

        def place(element):
            page, box, text = layout.find(element.refs())
            if page is None:
                page = element.page
            return {'page': None if page is None else page + 1, 'box': None if page is None else layout.relative(page, box)}, text

        for i, element in enumerate(elements):
            if element.kind in ('Figure', 'Formula'):
                where, text = place(element)
                images.append({'id': i, **where, 'kind': element.kind, 'alt': description(element.node), 'text': text[:200],
                               'canHide': can_hide(element)})
            elif HEADING.fullmatch(element.kind) or (element.kind == 'P' and not element.within({'Table', 'L', 'TOC', 'P'})):
                where, text = place(element)
                if text:
                    blocks.append({'id': i, **where, 'level': element.kind, 'text': text[:300]})
            elif element.kind == 'Table':
                rows = [row for row in table_rows(element) if row]
                if not rows:
                    continue
                where, _ = place(element)
                tables.append({
                    'id': i, **where, 'rows': len(rows), 'columns': max(map(len, rows)),
                    'preview': [[place(cell)[1][:60] for cell in row[:6]] for row in rows[:4]],
                    'headerRow': all(map(is_header, rows[0])), 'headerColumn': all(is_header(row[0]) for row in rows),
                })
        for key, number, annot in link_annotations(pdf, layout):
            box = None
            text = ''
            try:
                x1, y1, x2, y2 = (float(v) for v in annot.Rect)
                box = (min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2))
                text = ' '.join(layout.page(number)[0].get_textpage().get_text_bounded(*box).split())
            except (AttributeError, KeyError, TypeError, ValueError):
                pass  # no usable rectangle
            action = annot.get('/A')
            links.append({'id': key, 'page': number + 1, 'box': layout.relative(number, box), 'text': text[:200],
                          'description': str(annot.get('/Contents', '')).strip(),
                          'address': str(action.get('/URI', ''))[:500] if isinstance(action, Dictionary) else ''})
        with pdf.open_metadata() as meta:
            title = str(meta.get('dc:title') or '')
        return {'pages': len(pdf.pages), 'tagged': bool(elements), 'outline': has_outline(pdf), 'title': title, 'lang': str(pdf.Root.get('/Lang', '')),
                'images': images, 'blocks': blocks, 'tables': tables, 'links': links, 'untagged': untagged(pdf, layout)}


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


def can_hide(element):
    """Decoration may not contain links or fields, and content that is reused elsewhere can't be marked per place."""
    return bool(element.refs()) and all(mcid is not None for _, mcid in element.refs()) and not any(e.objects for e in element.descend())


def mark_untagged(pdf, page, hide, kinds, count=None):
    """Marks content as decoration: tagged content by number (`hide`) and untagged content by kind (`kinds`).
    With `count`, only counts the untagged content per kind."""
    resources = page.get('/Resources', Dictionary())
    properties = resources.get('/Properties', Dictionary())
    xobjects = resources.get('/XObject', Dictionary())
    artifact = pikepdf.ContentStreamInstruction([Name.Artifact], Operator('BMC'))
    end = pikepdf.ContentStreamInstruction([], Operator('EMC'))
    out, stack, path = [], [], None

    def loose(kind, start):
        if count is not None:
            count[kind] = count.get(kind, 0) + 1
        if kind in kinds:
            out.insert(start, artifact)
            return True
        return False

    for step in pikepdf.parse_content_stream(page):
        operator = str(step.operator)
        after = False
        if operator in ('BMC', 'BDC'):
            info = step.operands[1] if operator == 'BDC' else None
            if isinstance(info, Name):
                info = properties.get(str(info))
            mcid = int(info.MCID) if isinstance(info, Dictionary) and '/MCID' in info else None
            stack.append(mcid is not None or str(step.operands[0]) == '/Artifact')
            if mcid in hide and mcid is not None:
                step = artifact
        elif operator == 'EMC' and stack:
            stack.pop()
        elif operator in PATH:
            path = len(out) if path is None else path
        elif not any(stack):
            start = len(out) if path is None else path
            if operator in SHAPES:
                after = loose('shapes', start)
            elif operator in TEXT:
                after = loose('text', len(out))
            elif operator == 'INLINE IMAGE':
                after = loose('graphics', len(out))
            elif operator == 'Do':
                target = xobjects.get(str(step.operands[0]))
                # Content that has its own tags inside isn't untagged.
                if target is None or '/StructParents' not in target:
                    after = loose('graphics', len(out))
        if operator not in PATH:
            path = None
        out.append(step)
        if after:
            out.append(end)
    if count is None:
        page.obj.Contents = pdf.make_stream(pikepdf.unparse_content_stream(out))


def outline_entries(layout, elements):
    entries = []
    for element in elements:
        if HEADING.fullmatch(element.kind):
            page, box, text = layout.find(element.refs())
            if text and page is not None:
                entries.append((int(element.kind[1:] or 1), text[:200], page, box))
    return entries


def make_outline(pdf, entries):
    """Bookmarks from the headings, nested by level."""
    with pdf.open_outline() as outline:
        outline.root.clear()
        above = []
        for level, text, page, box in entries:
            item = pikepdf.OutlineItem(text, page, 'XYZ', top=box[3] if box else None)
            while above and above[-1][0] >= level:
                above.pop()
            (above[-1][1].children if above else outline.root).append(item)
            above.append((level, item))
    return f'Outline (bookmarks) made from {plural(len(entries), "heading", "headings")}'


def set_scope(cell, scope):
    cell.node.S = Name.TH
    attributes = table_attributes(cell.node)
    if attributes is None:
        attributes = Dictionary(O=Name.Table)
        old = cell.node.get('/A')
        cell.node.A = attributes if old is None else Array([*(old if isinstance(old, Array) else [old]), attributes])
        attributes = table_attributes(cell.node)
    attributes.Scope = Name('/' + scope)


def plural(n, one, many):
    return f'{n} {one if n == 1 else many}'


def apply(pdf, layout, edits):
    """Applies the corrections. Returns what changed and the pages whose content was rewritten."""
    elements = structure(pdf)
    changes = []

    def pick(key, *wanted):
        element = elements[int(key)] if str(key).isdigit() and int(key) < len(elements) else None
        if element is None or not any(re.fullmatch(kind, element.kind) for kind in wanted):
            raise RepairError('These corrections don’t belong to this version. Reload the page and try again.')
        return element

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
    links = {key: annot for key, _, annot in link_annotations(pdf, layout)}
    renamed = 0
    for key, text in edits.get('links', {}).items():
        if key not in links or not str(text).strip():
            raise RepairError('Every link needs a description.')
        links[key].Contents = String(str(text).strip()[:500])
        renamed += 1
    for key, level in edits.get('headings', {}).items():
        element = pick(key, HEADING.pattern, 'P')
        if not re.fullmatch(r'P|H[1-6]', str(level)):
            raise RepairError('Unknown heading level.')
        element.node.S, element.kind = Name('/' + level), level
    for key, mode in edits.get('tables', {}).items():
        rows = [row for row in table_rows(pick(key, 'Table')) if row]
        if mode not in ('row', 'column', 'both') or not rows:
            raise RepairError('Unknown choice for table headers.')
        for r, row in enumerate(rows):
            for c, cell in enumerate(row):
                top, side = r == 0 and mode != 'column', c == 0 and mode != 'row'
                if top or side:
                    set_scope(cell, 'Both' if top and side else 'Column' if top else 'Row')
                elif cell.kind == 'TH' and not is_header(cell):
                    set_scope(cell, 'Row' if c == 0 else 'Column')

    loose = {}
    for group in edits.get('untagged', []):
        number, kind = int(group['page']) - 1, group['kind']
        if not 0 <= number < len(pdf.pages) or kind not in ('shapes', 'graphics', 'text'):
            raise RepairError('Unknown group of untagged content.')
        loose.setdefault(number, set()).add(kind)
    rewritten = sorted(set(hide) | set(loose))
    for number in rewritten:
        mark_untagged(pdf, pdf.pages[number], hide.get(number, set()), loose.get(number, set()))
    for element in hidden:
        for page, mcid in element.refs():
            set_owner(pdf, page, mcid, None)
        above = element.parent.node if element.parent else pdf.Root.StructTreeRoot
        replace_kids(above, [kid for kid in kids(above) if not same(kid, element.node)])

    for n, one, many in (
        (described, 'image was given a description', 'images were given a description'),
        (len(hidden), 'image was marked as decoration', 'images were marked as decoration'),
        (renamed, 'link description was changed', 'link descriptions were changed'),
        (len(edits.get('headings', {})), 'heading or paragraph was changed', 'headings or paragraphs were changed'),
        (len(edits.get('tables', {})), 'table was given header cells', 'tables were given header cells'),
        (len(loose), 'page had untagged content marked as decoration', 'pages had untagged content marked as decoration'),
    ):
        if n:
            changes.append(plural(n, one, many))
    if edits.get('outline'):
        changes.append(make_outline(pdf, outline_entries(layout, elements)))
    return changes, rewritten
