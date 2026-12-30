"""Links, and words in another language: things that concern a few words instead of a whole tag.

Words are pointed at by page and by position in the text of that page. See colours.py for how text steps are numbered.
"""
import io
import re
import urllib.parse

import pikepdf
import pypdfium2 as pdfium
import pypdfium2.raw as raw
from pikepdf import Array, ContentStreamInstruction, Dictionary, Name, Operator, String

from colours import numbered
from review import (PATH, SETTINGS, SHAPES, TEXT, RepairError, clean, content_mark, kids, own_content,
                    pdf_version, plural, relative, replace_kids, retag, same, structure)

LANGUAGE = re.compile(r'[a-z]{2,3}(-[a-z\d]{2,8})*', re.I)
OUTDATED = 'These corrections don’t belong to this version. Reload the page and try again.'


# ---- Existing links ----

def link_annotations(pdf):
    for number, page in enumerate(pdf.pages):
        annots = page.get('/Annots')
        for i, annot in enumerate(annots if isinstance(annots, Array) else []):
            if isinstance(annot, Dictionary) and annot.get('/Subtype') == Name.Link:
                yield f'{number}-{i}', number, annot


def rectangle(annot):
    try:
        x1, y1, x2, y2 = (float(v) for v in annot.Rect)
        return min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)
    except (AttributeError, KeyError, TypeError, ValueError):
        return None


def destination(pdf, target):
    """The page number that a destination leads to, or None if it leads nowhere."""
    if isinstance(target, (Name, String)):
        name, found = str(target), None
        names = pdf.Root.get('/Names', Dictionary()).get('/Dests')
        if isinstance(target, Name):
            found = pdf.Root.get('/Dests', Dictionary()).get(name)
        elif names is not None:
            tree = pikepdf.NameTree(names)
            found = tree[name] if name in tree else None
        target = found.get('/D') if isinstance(found, Dictionary) else found
    if not isinstance(target, Array) or not len(target):
        return None
    if isinstance(target[0], int):
        return target[0] + 1 if 0 <= target[0] < len(pdf.pages) else None
    return next((i + 1 for i, page in enumerate(pdf.pages) if isinstance(target[0], Dictionary) and page.obj.objgen == target[0].objgen), None)


def target_of(pdf, annot):
    """Where a link goes: a web address, a page, another action, or nowhere."""
    action = annot.get('/A')
    kind = str(action.get('/S')) if isinstance(action, Dictionary) else ''
    if kind == '/URI':
        address = str(action.get('/URI', '')).strip()
        return {'goes': 'address' if address else 'nowhere', 'address': address[:2000]}
    if kind and kind != '/GoTo':
        return {'goes': 'other'}
    page = destination(pdf, action.get('/D') if kind else annot.get('/Dest'))
    return {'goes': 'page', 'toPage': page} if page else {'goes': 'nowhere'}


def listed(source):
    doc, found = pdfium.PdfDocument(source), []
    texts = {}
    with pikepdf.open(source) as pdf:
        for key, number, annot in link_annotations(pdf):
            box, text = rectangle(annot), ''
            if box:
                texts[number] = texts.get(number) or doc[number].get_textpage()
                text = clean(texts[number].get_text_bounded(*box))
            found.append({'id': key, 'page': number + 1, 'box': relative(doc[number], box) if box else None, 'text': text[:200],
                          'description': str(annot.get('/Contents', '')).strip(), 'address': '', **target_of(pdf, annot)})
    return found


def web_address(value):
    value = str(value or '').strip()
    if len(value) > 2000 or not re.fullmatch(r'(https?://[^\s/]|mailto:[^\s@]+@|tel:[+\d])\S*', value, re.I):
        raise RepairError('Enter a complete web address, such as https://example.com. An email address starts with mailto:, a phone number with tel:.')
    return urllib.parse.quote(value, safe="%/:=&?~#+!$,;'@()*[]")


def set_target(pdf, annot, address=None, page=None):
    for key in ('/A', '/Dest'):
        if key in annot:
            del annot[key]
    if address is not None:
        annot.A = Dictionary(S=Name.URI, URI=String(web_address(address)))
        return
    if type(page) is not int or not 1 <= page <= len(pdf.pages):
        raise RepairError('A link leads to a page that doesn’t exist.')
    annot.A = Dictionary(S=Name.GoTo, D=Array([pdf.pages[page - 1].obj, Name.Fit]))
    if float(pdf_version(pdf)) >= 2:  # PDF/UA-2 wants links inside the document to lead to a tag
        first = next((e.node for e in structure(pdf) if e.page == page - 1 and e.node.is_indirect and e.content), None)
        if first is not None:
            annot.A.SD = Array([first, Name.Fit])


def remove_link(pdf, number, annot):
    """Takes a link away. Its text stays, as ordinary text."""
    page = pdf.pages[number].obj
    page.Annots = Array([other for other in page.Annots if not same(other, annot)])
    root = pdf.Root.get('/StructTreeRoot')
    if not isinstance(root, Dictionary):
        return
    for element in structure(pdf):
        items = kids(element.node)
        left = [kid for kid in items if not (isinstance(kid, Dictionary) and kid.get('/Type') == Name.OBJR and same(kid.get('/Obj'), annot))]
        if len(left) == len(items):
            continue
        replace_kids(element.node, left)
        if element.kind == 'Link' and not any(isinstance(kid, Dictionary) and kid.get('/Type') == Name.OBJR for kid in left):
            if left:
                retag(element.node, 'Span')
                for key in ('/Alt', '/A'):
                    if key in element.node:
                        del element.node[key]
            else:
                above = element.parent.node if element.parent else root
                replace_kids(above, [kid for kid in kids(above) if not same(kid, element.node)])
    if '/StructParent' in annot and '/ParentTree' in root:
        tree = pikepdf.NumberTree(root.ParentTree)
        if int(annot.StructParent) in tree:
            del tree[int(annot.StructParent)]


def correct_links(pdf, edits):
    """Changes and removes existing links. Returns what changed."""
    known = {key: (number, annot) for key, number, annot in link_annotations(pdf)}
    renamed = moved = 0
    removed = []
    for key, edit in edits.items():
        if key not in known or not isinstance(edit, dict):
            raise RepairError(OUTDATED)
        number, annot = known[key]
        if edit.get('remove'):
            removed.append((number, annot))
            continue
        if 'description' in edit:
            text = str(edit['description']).strip()
            if not text:
                raise RepairError('Every link needs a description.')
            annot.Contents = String(text[:500])
            renamed += 1
        if 'address' in edit or 'page' in edit:
            set_target(pdf, annot, edit.get('address'), edit.get('page'))
            moved += 1
    for number, annot in removed:
        remove_link(pdf, number, annot)
    return [plural(n, one, many) for n, one, many in (
        (renamed, 'link description was changed', 'link descriptions were changed'),
        (moved, 'link was given another address', 'links were given another address'),
        (len(removed), 'link was removed', 'links were removed')) if n]


# ---- Finding words ----

class Words:
    """The text of some pages, and the tag that each piece of it belongs to."""

    def __init__(self, pdf, source, pages):
        self.pdf, self.elements = pdf, structure(pdf)
        self.doc, self.addresses = numbered(source, pages)
        self.owners, self.cache, self.cutting = {}, {}, {}
        for element in self.elements:
            for kid in kids(element.node):
                if isinstance(kid, int):
                    stream, mcid = f'p{element.page}', kid
                elif isinstance(kid, Dictionary) and '/MCID' in kid:
                    where = next((i for i, page in enumerate(pdf.pages) if same(page.obj, kid.get('/Pg'))), element.page)
                    stream, mcid = f'o{kid.Stm.objgen[0]}' if '/Stm' in kid else f'p{where}', int(kid.MCID)
                else:
                    continue
                self.owners[stream, mcid] = element

    def page(self, number):
        if number not in self.cache:
            page = self.doc[number]
            textpage = page.get_textpage()
            letters = {}  # number of the text step -> positions of its letters
            for i in range(textpage.count_chars()):
                if raw.FPDFText_IsGenerated(textpage.raw, i) != 1:
                    letters.setdefault(raw.FPDFPageObj_GetMarkedContentID(raw.FPDFText_GetTextObject(textpage.raw, i)), []).append(i)
            self.cache[number] = page, textpage, letters, self.marks(number)
        return self.cache[number]

    def cuts(self, number):
        """The marked pieces of a page that can be cut, and which of its text steps are in them."""
        page = self.pdf.pages[number]
        steps = list(pikepdf.parse_content_stream(page))
        found = {first: end for first, end in sequences(steps, page.get('/Resources', Dictionary()).get('/Properties', Dictionary())).items()
                 if (f'p{number}', end[1]) in self.owners}
        texts = [i for i, step in enumerate(steps) if str(step.operator) in TEXT]
        return steps, found, {n: i for n, i in enumerate(texts) if any(first < i < last for first, (last, _) in found.items())}

    def marks(self, number):
        """For each stream of a page: the innermost mark around every text step, and where the stream is used."""
        found, above = {}, {}
        todo = [(f'p{number}', self.pdf.pages[number], self.pdf.pages[number].get('/Resources', Dictionary()))]
        while todo:
            key, stream, resources = todo.pop()
            blocks, stack, texts = resources.get('/XObject', Dictionary()), [], []
            properties = resources.get('/Properties', Dictionary())
            for step in pikepdf.parse_content_stream(stream):
                operator = str(step.operator)
                if operator in ('BMC', 'BDC'):
                    info = step.operands[1] if operator == 'BDC' else None
                    info = properties.get(str(info)) if isinstance(info, Name) else info
                    mcid = int(info.MCID) if isinstance(info, Dictionary) and '/MCID' in info else None
                    stack.append(mcid if mcid is not None else 'decoration' if str(step.operands[0]) == '/Artifact' else stack[-1] if stack else None)
                elif operator == 'EMC' and stack:
                    stack.pop()
                elif operator in TEXT:
                    texts.append(stack[-1] if stack else None)
                elif operator == 'Do':
                    block = blocks.get(str(step.operands[0]))
                    if isinstance(block, pikepdf.Stream) and block.get('/Subtype') == Name.Form and f'o{block.objgen[0]}' not in above:
                        above[f'o{block.objgen[0]}'] = key, stack[-1] if stack else None
                        todo.append((f'o{block.objgen[0]}', block, block.get('/Resources', resources)))
            found[key] = texts
        return found, above

    def owner(self, number, step):
        """The tag that a text step belongs to, or None."""
        stream, n = self.addresses[step]
        found, above = self.page(number)[3]
        mark = found[stream][n]
        while mark is None and stream in above:
            stream, mark = above[stream]
        return self.owners.get((stream, mark))

    def steps(self, number, start, count):
        """The text steps that hold these letters, with the positions of the letters in the page's text."""
        return {step: part for step, letters in self.page(number)[2].items() if step >= 0 and (part := [i for i in letters if start <= i < start + count])}

    def describe(self, number, start, count):
        """`can`: what can be done with these words."""
        page, textpage, _, _ = self.page(number)
        steps = self.steps(number, start, count)
        owners = [self.owner(number, step) for step in steps]
        if not steps or None in owners or not all(owner.node.is_indirect for owner in owners):
            can = 'nothing'  # not tagged
        elif any(owner.kind == 'Link' or owner.within({'Link'}) for owner in owners):
            can = 'language'
        else:
            can = 'all'
        if can != 'nothing':
            if number not in self.cutting:
                self.cutting[number] = self.cuts(number)[2]
            if any(not self.addresses[step][0].startswith('p') or self.addresses[step][1] not in self.cutting[number] for step in steps):
                can = 'link' if can == 'all' else 'nothing'  # in a block that can't be cut
        return {'page': number + 1, 'start': start, 'count': count, 'can': can, 'text': clean(textpage.get_text_range(start, count))[:300],
                'boxes': [relative(page, box) for box in lines(textpage, start, count)]}


def lines(textpage, start, count):
    """One box per line of text."""
    return [textpage.get_rect(i) for i in range(textpage.count_rects(start, count))]


def find(source, options):
    """Looks for words on a page."""
    number, wanted = int(options['page']) - 1, clean(str(options.get('text', '')))
    with pikepdf.open(source) as pdf:
        if not 0 <= number < len(pdf.pages) or not wanted:
            raise RepairError('Enter the words as they are on the page.')
        words, found = Words(pdf, source, [number]), []
        search = words.page(number)[1].search(wanted[:500], match_case=False)
        while len(found) < 50 and (place := search.get_next()):
            found.append(words.describe(number, *place))
    return {'found': found}


def forgotten_links(doc):
    """Web and email addresses in the text that aren't links yet: (page, start, count, address)."""
    for number in range(len(doc)):
        textpage = doc[number].get_textpage()
        links = raw.FPDFLink_LoadWebLinks(textpage.raw)
        for i in range(raw.FPDFLink_CountWebLinks(links)):
            start, count = raw.c_int(), raw.c_int()
            if not raw.FPDFLink_GetTextRange(links, i, start, count):
                continue
            size = raw.FPDFLink_GetURL(links, i, None, 0)
            buffer = (raw.c_ushort * size)()
            raw.FPDFLink_GetURL(links, i, buffer, size)
            # Closing quotes, brackets and code after an address aren't part of it.
            text, found = textpage.get_text_range(start.value, count.value), bytes(buffer).decode('utf-16-le', 'ignore').rstrip('\0')
            kept = re.match(r'[^\s<>"“”„‘’«»]*', text)[0].rstrip('.,;:!?\'')
            found = found[:len(found) - len(text)] + kept if found.endswith(text) else found
            if kept and found.endswith(kept):
                yield number, start.value, len(kept), found
        raw.FPDFLink_CloseWebLinks(links)


def suggest_links(source):
    found = list(forgotten_links(pdfium.PdfDocument(source)))
    if not found:
        return []
    with pikepdf.open(source) as pdf:
        boxes = {}
        for _, number, annot in link_annotations(pdf):
            boxes.setdefault(number, []).append(rectangle(annot))
        words = Words(pdf, source, sorted({number for number, *_ in found}))
        answer = []
        # Searched again, because positions count in the numbered copy.
        for number, start, count, address in forgotten_links(words.doc):
            places = lines(words.page(number)[1], start, count) if number in {n for n, *_ in found} else []
            middles = [((x1 + x2) / 2, (y1 + y2) / 2) for x1, y1, x2, y2 in places]
            if places and not any(b and b[0] <= x <= b[2] and b[1] <= y <= b[3] for b in boxes.get(number, []) for x, y in middles):
                answer.append({**words.describe(number, start, count), 'address': address})
    return answer


# ---- Giving words a tag of their own ----

def split_step(step, pieces):
    """Cuts one text step into several. `pieces` are (label, number of letters). Returns (step, label) pairs; the label is None for settings."""
    operator, operands = str(step.operator), list(step.operands)
    before = []
    if operator in ("'", '"'):
        if operator == '"':
            before += [ContentStreamInstruction([operands[0]], Operator('Tw')), ContentStreamInstruction([operands[1]], Operator('Tc'))]
        before.append(ContentStreamInstruction([], Operator('T*')))
        operands = operands[-1:]
    items = list(operands[0]) if operator == 'TJ' else [operands[0]]
    size, letters = sum(len(bytes(item)) for item in items if isinstance(item, String)), sum(count for _, count in pieces)
    width = size // letters if letters and size in (letters, 2 * letters) else 0
    if len(pieces) == 1 or not width:  # letters and codes don't match, so it stays in one piece
        label = next((label for label, _ in pieces if label is not None), None)
        return [*((s, None) for s in before), (ContentStreamInstruction([Array(items)], Operator('TJ')) if before else step, -1 if label is None else label)]
    out, current = [], []
    todo = [[-1 if label is None else label, count * width] for label, count in pieces]
    for item in items:
        if not isinstance(item, String):
            current.append(item)
            continue
        data = bytes(item)
        while data:
            label, room = todo[0]
            part, data = data[:room], data[room:]
            current.append(String(part))
            todo[0][1] -= len(part)
            if not todo[0][1]:
                out.append((ContentStreamInstruction([Array(current)], Operator('TJ')), label))
                todo.pop(0)
                current = []
    if current:  # movement after the last letter still counts for what follows
        out[-1] = (ContentStreamInstruction([Array([*out[-1][0].operands[0], *current])], Operator('TJ')), out[-1][1])
    return [*((s, None) for s in before), *out]


def sequences(steps, properties):
    """The marked pieces of a page that can be cut: {first step: (last step, mcid)}. Those with other marks inside, or extra information, can't."""
    found, stack = {}, []
    for i, step in enumerate(steps):
        operator = str(step.operator)
        if operator in ('BMC', 'BDC'):
            info = step.operands[1] if operator == 'BDC' else None
            info = properties.get(str(info)) if isinstance(info, Name) else info
            for above in stack:
                above[1] = None
            stack.append([i, int(info.MCID) if isinstance(info, Dictionary) and set(info.keys()) == {'/MCID'} else None])
        elif operator == 'EMC' and stack:
            first, mcid = stack.pop()
            if mcid is not None:
                found[first] = i, mcid
    return found


def runs_of(items):
    """Joins drawing steps with the same label that follow each other: [first, last, label]. `items` are (step, label or None) pairs."""
    found, path, clear = [], None, False
    for i, (step, label) in enumerate(items):
        operator = str(step.operator)
        if operator in PATH:
            path = i if path is None else path
            continue
        drawn = label if label is not None else -1 if operator in SHAPES or operator in ('Do', 'INLINE IMAGE') else None
        if drawn is not None:
            if found and clear and path is None and found[-1][2] == drawn:
                found[-1][1] = i
            else:
                found.append([i if path is None else path, i, drawn])
            clear = True
        elif operator not in SETTINGS:
            clear = False
        path = None
    return found


def wrap(pdf, source, jobs):
    """Gives words their own tag. Every job has page, start, count and text, and `make(owner)`, which returns the new tag for its part of the words."""
    words = Words(pdf, source, sorted({job['page'] for job in jobs}))
    for number in sorted({job['page'] for job in jobs}):
        here = [job for job in jobs if job['page'] == number]
        page, textpage, letters, _ = words.page(number)
        label_of, per_step = {}, {}
        for n, job in enumerate(here):
            seen = words.describe(number, job['start'], job['count'])
            if job['start'] < 0 or job['count'] < 1 or seen['text'] != job['text']:
                raise RepairError(OUTDATED)
            if seen['can'] not in ('all', job['needs']):
                raise RepairError(f'“{job["text"][:60]}” isn’t tagged as ordinary text, so this can’t be done there.')
            for step, part in words.steps(number, job['start'], job['count']).items():
                per_step.setdefault(step, []).append(n)
                for i in part:
                    if i in label_of:
                        raise RepairError(f'“{job["text"][:60]}” was chosen twice.')
                    label_of[i] = n

        obj = pdf.pages[number]
        steps, cut, texts = words.cuts(number)
        at = {texts[n]: step for step in per_step for stream, n in [words.addresses[step]] if stream == f'p{number}' and n in texts}
        cut = {first: found for first, found in cut.items() if any(first < i < found[0] for i in at)}
        free = max([mcid for stream, mcid in words.owners if stream == f'p{number}'], default=-1)
        for step in steps:
            if str(step.operator) == 'BDC' and isinstance(step.operands[1], Dictionary) and '/MCID' in step.operands[1]:
                free = max(free, int(step.operands[1].MCID))
        made, new_owners, out, i = {}, {}, [], 0

        def node_for(n, owner):
            if (n, id(owner)) not in made:
                mine = [i for step in words.steps(number, here[n]['start'], here[n]['count']) if words.owner(number, step) is owner for i in letters[step] if label_of.get(i) == n]
                node = here[n]['make'](owner, lines(textpage, min(mine), max(mine) - min(mine) + 1))
                node.P, node.Pg = owner.node, obj.obj
                made[n, id(owner)] = node
                return node, True
            return made[n, id(owner)], False

        done = set()
        while i < len(steps):
            if i not in cut:
                out.append(steps[i])
                i += 1
                continue
            last, mcid = cut[i]
            owner, items = words.owners[f'p{number}', mcid], []
            for k in range(i + 1, last):
                if k in at:
                    pieces = []
                    for letter in letters[at[k]]:
                        label = label_of.get(letter)
                        if pieces and pieces[-1][0] == label:
                            pieces[-1][1] += 1
                        else:
                            pieces.append([label, 1])
                    items += split_step(steps[k], pieces)
                    done.add(at[k])
                else:
                    items.append((steps[k], -1 if str(steps[k].operator) in TEXT else None))
            runs, inner, order = runs_of(items), [], []
            begin, end = {first: n for n, (first, _, _) in enumerate(runs)}, {stop for _, stop, _ in runs}
            for k, (step, _) in enumerate(items):
                if k in begin:
                    if begin[k]:
                        free += 1
                    number_of = free if begin[k] else mcid
                    label = runs[begin[k]][2]
                    inner.append(content_mark(number_of))
                    if label < 0:
                        order.append(Dictionary(Type=Name.MCR, Pg=obj.obj, MCID=number_of))
                        new_owners[number_of] = owner.node
                    else:
                        node, fresh = node_for(label, owner)
                        replace_kids(node, [*(kid for kid in kids(node) if isinstance(kid, int)), number_of, *(kid for kid in kids(node) if not isinstance(kid, int))])
                        new_owners[number_of] = node
                        if fresh:
                            order.append(node)
                inner.append(step)
                if k in end:
                    inner.append(ContentStreamInstruction([], Operator('EMC')))
            out += inner
            place = [kid == mcid and owner.page == number if isinstance(kid, int) else isinstance(kid, Dictionary) and kid.get('/MCID') == mcid and '/Stm' not in kid
                     and ('/Pg' not in kid and owner.page == number or same(kid.get('/Pg'), obj.obj)) for kid in kids(owner.node)].index(True)
            items = kids(owner.node)
            replace_kids(owner.node, [*items[:place], *order, *items[place + 1:]])
            i = last + 1
        # Text in blocks that can't be cut: a link then comes right after it, without text of its own but with its description.
        for step in per_step:
            if step in done:
                continue
            owner = words.owner(number, step)
            for n in per_step[step]:
                if here[n]['needs'] != 'link':
                    raise RepairError(f'“{here[n]["text"][:60]}” is part of a block, so its language can only be set for the whole block.')
                node, fresh = node_for(n, owner)
                if fresh:
                    replace_kids(owner.node, [*kids(owner.node), node])
        if new_owners:
            obj.obj.Contents = pdf.make_stream(pikepdf.unparse_content_stream(out))
            own_content(pdf, number, new_owners)


def new_link(pdf, job):
    def make(owner, boxes):
        page = pdf.pages[job['page']].obj
        x1, y1, x2, y2 = (pick(box[side] for box in boxes) for side, pick in enumerate((min, min, max, max)))
        root = pdf.Root.StructTreeRoot
        if '/ParentTree' not in root:
            root.ParentTree = pikepdf.NumberTree.new(pdf).obj
        tree = pikepdf.NumberTree(root.ParentTree)
        key = max([int(root.get('/ParentTreeNextKey', 0)) - 1, *tree.keys(), *(int(p.obj.get('/StructParents', -1)) for p in pdf.pages)]) + 1
        annot = pdf.make_indirect(Dictionary(
            Type=Name.Annot, Subtype=Name.Link, Rect=Array([round(v, 2) for v in (x1 - 1, y1 - 1, x2 + 1, y2 + 1)]), Border=Array([0, 0, 0]), F=4, P=page,
            QuadPoints=Array([round(v, 2) for b in boxes for v in (b[0], b[3], b[2], b[3], b[0], b[1], b[2], b[1])]),
            Contents=String(job['description']), StructParent=key))
        set_target(pdf, annot, job.get('address'), job.get('to'))
        if not isinstance(page.get('/Annots'), Array):
            page.Annots = Array([])
        page.Annots.append(annot)
        page.Tabs = Name.S
        node = pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name.Link, K=Array([Dictionary(Type=Name.OBJR, Obj=annot, Pg=page)])))
        tree[key] = node
        root.ParentTreeNextKey = key + 1
        return node
    return make


def add(path, links, phrases):
    """Adds links and marks words in another language, in the file itself. Returns what changed and on which pages."""
    if not links and not phrases:
        return [], []
    jobs = []
    with pikepdf.open(path, allow_overwriting_input=True) as pdf:
        for item in [*links, *phrases]:
            try:
                job = {'page': int(item['page']) - 1, 'start': int(item['start']), 'count': int(item['count']), 'text': str(item['text'])}
            except (KeyError, TypeError, ValueError):
                raise RepairError(OUTDATED)
            if not 0 <= job['page'] < len(pdf.pages):
                raise RepairError(OUTDATED)
            if any(item is link for link in links):
                job |= {'needs': 'link', 'description': str(item.get('description') or job['text']).strip()[:500], 'address': item.get('address'), 'to': item.get('to')}
                job['make'] = new_link(pdf, job)
            else:
                if not LANGUAGE.fullmatch(str(item.get('lang'))):
                    raise RepairError('Choose a language.')
                job |= {'needs': 'language', 'make': lambda owner, boxes, lang=str(item['lang']):
                        pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name.Span, Lang=String(lang)))}
            jobs.append(job)
        wrap(pdf, path, jobs)
        pdf.save(path)
    changes = [plural(n, one, many) for n, one, many in (
        (len(links), 'link was added', 'links were added'),
        (len(phrases), 'piece of text was marked as another language', 'pieces of text were marked as another language')) if n]
    return changes, sorted({job['page'] for job in jobs})
