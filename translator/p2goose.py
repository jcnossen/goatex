#!/usr/bin/env python3
"""p2goose: translate TeX's tangled Pascal (tex.p) into Goose.

Usage: python3 p2goose.py tex.p > tex_gen.goose

Handles the Pascal-H subset that TANGLE emits for tex.web: one level of
procedures, subranges, arrays, records (memory_word & friends become the MW
struct), files, goto/labels (structured into block/loop/dispatch constructs,
since Goose has no goto), and TeX's handful of I/O primitives (mapped onto
the runtime in gtrt.goose).

Python 3.8 compatible (the VPS has 3.8).
"""
import re
import sys

# --------------------------------------------------------------------------
# Lexer

TOKRE = re.compile(r"""
 (?P<ws>\s+)|(?P<com>\{[^}]*\})|
 (?P<real>\d+\.\d+(?:[eE][+-]?\d+)?)|
 (?P<int>\d+)|
 (?P<id>[A-Za-z][A-Za-z0-9]*)|
 (?P<str>'(?:[^']|'')*')|
 (?P<sym>:=|<>|<=|>=|\.\.|[-+*/=<>()\[\],;:.^])
""", re.X)


def lex(src):
    toks = []
    pos = 0
    while pos < len(src):
        m = TOKRE.match(src, pos)
        if not m:
            raise SyntaxError('lex error at %r' % src[pos:pos + 40])
        pos = m.end()
        k = m.lastgroup
        if k in ('ws', 'com'):
            continue
        v = m.group(k)
        if k == 'id':
            v = v.lower()
        elif k == 'int':
            v = int(v)
        elif k == 'real':
            v = float(v)
        elif k == 'str':
            v = v[1:-1].replace("''", "'")
        toks.append((k, v))
    toks.append(('eof', None))
    return toks


# --------------------------------------------------------------------------
# AST

class N(object):
    """Generic AST node; kind plus attributes."""
    _ids = [0]

    def __init__(self, kind, **kw):
        self.kind = kind
        self.label = None
        self.__dict__.update(kw)
        N._ids[0] += 1
        self.uid = N._ids[0]

    def __repr__(self):
        return '<%s %s>' % (self.kind, self.uid)


INT = ('int', -2147483648, 2147483647)
BOOL = ('bool',)
REAL = ('real',)
CHAR = ('char',)
MW = ('mw',)


class Proc(object):
    def __init__(self, name, params, ret):
        self.name = name
        self.params = params      # list of (name, type, isvar)
        self.ret = ret            # type or None
        self.locals = {}          # name -> type
        self.labels = []
        self.body = None
        self.forward = False


# --------------------------------------------------------------------------
# Parser

class Parser(object):
    def __init__(self, toks):
        self.t = toks
        self.i = 0
        self.consts = {}
        self.types = {'integer': INT, 'boolean': BOOL, 'real': REAL,
                      'char': CHAR}
        self.globals = {}
        self.procs = {}
        self.order = []
        self.main = None

    # token helpers
    def peek(self, k=0):
        return self.t[self.i + k]

    def next(self):
        tok = self.t[self.i]
        self.i += 1
        return tok

    def isym(self, v, k=0):
        tok = self.t[self.i + k]
        return tok[0] == 'sym' and tok[1] == v

    def iskw(self, v, k=0):
        tok = self.t[self.i + k]
        return tok[0] == 'id' and tok[1] == v

    def expect(self, v):
        tok = self.next()
        if tok[1] != v:
            raise SyntaxError('expected %r got %r near token %d: %r' %
                              (v, tok, self.i, self.t[self.i - 5:self.i + 5]))
        return tok

    def ident(self):
        tok = self.next()
        if tok[0] != 'id':
            raise SyntaxError('expected identifier, got %r' % (tok,))
        return tok[1]

    # constants
    def constval(self):
        neg = False
        if self.isym('-'):
            self.next()
            neg = True
        tok = self.next()
        if tok[0] == 'int':
            v = tok[1]
        elif tok[0] == 'id':
            v = self.consts[tok[1]]
        elif tok[0] == 'str':
            v = ord(tok[1]) if len(tok[1]) == 1 else tok[1]
        else:
            raise SyntaxError('bad const %r' % (tok,))
        return -v if neg else v

    # types
    def typedef(self):
        if self.iskw('packed'):
            self.next()
        if self.iskw('array'):
            self.next()
            self.expect('[')
            lo, hi = self.indextype()
            self.expect(']')
            self.expect('of')
            el = self.typedef()
            return ('array', lo, hi, el)
        if self.iskw('record'):
            return self.recordtype()
        if self.iskw('file'):
            self.next()
            self.expect('of')
            el = self.typedef()
            return ('file', el)
        tok = self.peek()
        if tok[0] == 'id' and tok[1] in self.types and not self.isym('..', 1):
            self.next()
            return self.types[tok[1]]
        lo = self.constval()
        self.expect('..')
        hi = self.constval()
        return ('int', lo, hi)

    def indextype(self):
        tok = self.peek()
        if tok[0] == 'id' and tok[1] in self.types and not self.isym('..', 1):
            self.next()
            t = self.types[tok[1]]
            if t == CHAR:
                return 0, 255
            assert t[0] == 'int', t
            return t[1], t[2]
        lo = self.constval()
        self.expect('..')
        hi = self.constval()
        return lo, hi

    def recordtype(self):
        self.expect('record')
        fields = []
        while not self.iskw('end') and not self.iskw('case'):
            names = [self.ident()]
            while self.isym(','):
                self.next()
                names.append(self.ident())
            self.expect(':')
            t = self.typedef()
            for n in names:
                fields.append((n, t))
            if self.isym(';'):
                self.next()
        if self.iskw('case'):
            # variant part: case tagtype of k:(fields); ...
            self.next()
            self.ident()
            self.expect('of')
            while not self.iskw('end'):
                self.constval()
                self.expect(':')
                self.expect('(')
                while not self.isym(')'):
                    names = [self.ident()]
                    while self.isym(','):
                        self.next()
                        names.append(self.ident())
                    self.expect(':')
                    t = self.typedef()
                    for n in names:
                        fields.append((n, t))
                    if self.isym(';'):
                        self.next()
                self.expect(')')
                if self.isym(';'):
                    self.next()
        self.expect('end')
        return ('rec', None, fields)

    # declarations
    def program(self):
        self.expect('program')
        self.ident()
        self.expect(';')
        main = Proc('main', [], None)
        self.block(main, toplevel=True)
        self.expect('.')
        self.main = main

    def block(self, proc, toplevel=False):
        while True:
            if self.iskw('label'):
                self.next()
                while True:
                    proc.labels.append(self.next()[1])
                    if self.isym(','):
                        self.next()
                        continue
                    break
                self.expect(';')
            elif self.iskw('const'):
                self.next()
                while self.peek()[0] == 'id' and self.isym('=', 1):
                    n = self.ident()
                    self.expect('=')
                    self.consts[n] = self.constval()
                    self.expect(';')
            elif self.iskw('type'):
                self.next()
                while self.peek()[0] == 'id' and self.isym('=', 1):
                    n = self.ident()
                    self.expect('=')
                    t = self.typedef()
                    if t[0] == 'rec':
                        t = ('rec', n, t[2])
                    if n in ('memoryword', 'twohalves', 'fourquarters'):
                        t = MW
                    self.types[n] = t
                    self.expect(';')
            elif self.iskw('var'):
                self.next()
                while self.peek()[0] == 'id' and not self.iskw('procedure') \
                        and not self.iskw('function') and not self.iskw('begin'):
                    names = [self.ident()]
                    while self.isym(','):
                        self.next()
                        names.append(self.ident())
                    self.expect(':')
                    t = self.typedef()
                    self.expect(';')
                    for n in names:
                        if toplevel:
                            self.globals[n] = t
                        else:
                            proc.locals[n] = t
            elif self.iskw('procedure') or self.iskw('function'):
                assert toplevel, 'nested procedures not supported'
                self.procdecl()
            else:
                break
        proc.body = self.compound()

    def procdecl(self):
        isfn = self.next()[1] == 'function'
        name = self.ident()
        params = []
        if self.isym('('):
            self.next()
            while True:
                isvar = False
                if self.iskw('var'):
                    self.next()
                    isvar = True
                names = [self.ident()]
                while self.isym(','):
                    self.next()
                    names.append(self.ident())
                self.expect(':')
                t = self.typedef()
                for n in names:
                    params.append((n, t, isvar))
                if self.isym(';'):
                    self.next()
                    continue
                break
            self.expect(')')
        ret = None
        if isfn:
            self.expect(':')
            ret = self.typedef()
        self.expect(';')
        if self.iskw('forward'):
            self.next()
            self.expect(';')
            p = Proc(name, params, ret)
            p.forward = True
            self.procs.setdefault(name, p)
            return
        p = Proc(name, params, ret)
        old = self.procs.get(name)
        if old is not None and old.forward and not params:
            p.params = old.params
            p.ret = old.ret
        self.procs[name] = p
        self.order.append(name)
        self.block(p)
        self.expect(';')

    # statements
    def compound(self):
        self.expect('begin')
        stmts = self.stmtlist(('end',))
        self.expect('end')
        return N('comp', stmts=stmts)

    def stmtlist(self, enders):
        stmts = [self.statement()]
        while self.isym(';'):
            self.next()
            stmts.append(self.statement())
        tok = self.peek()
        if tok[1] not in enders:
            raise SyntaxError('statement list ended by %r, tokens %r' %
                              (tok, self.t[self.i - 8:self.i + 4]))
        return [s for s in stmts if s.kind != 'empty' or s.label is not None]

    def statement(self):
        label = None
        if self.peek()[0] == 'int' and self.isym(':', 1):
            label = self.next()[1]
            self.next()
        s = self.unlabeled()
        if label is not None:
            if s.label is not None:
                s = N('comp', stmts=[s])
            s.label = label
        return s

    def unlabeled(self):
        tok = self.peek()
        if tok[0] == 'id':
            k = tok[1]
            if k == 'begin':
                return self.compound()
            if k == 'if':
                self.next()
                c = self.expr()
                self.expect('then')
                t = self.statement()
                e = None
                if self.iskw('else'):
                    self.next()
                    e = self.statement()
                return N('if', cond=c, then=t, els=e)
            if k == 'case':
                return self.casestmt()
            if k == 'while':
                self.next()
                c = self.expr()
                self.expect('do')
                return N('while', cond=c, body=self.statement())
            if k == 'repeat':
                self.next()
                stmts = self.stmtlist(('until',))
                self.expect('until')
                return N('repeat', stmts=stmts, cond=self.expr())
            if k == 'for':
                self.next()
                v = self.ident()
                self.expect(':=')
                a = self.expr()
                d = self.next()[1]
                assert d in ('to', 'downto')
                b = self.expr()
                self.expect('do')
                return N('for', var=v, lo=a, hi=b, down=(d == 'downto'),
                         body=self.statement())
            if k == 'goto':
                self.next()
                return N('goto', target=self.next()[1])
            if k in ('end', 'until', 'else'):
                return N('empty')
            # assignment or call
            d = self.designator()
            if self.isym(':='):
                self.next()
                return N('assign', lhs=d, rhs=self.expr())
            if d[0] == 'call':
                return N('call', name=d[1], args=d[2])
            if d[0] == 'id':
                return N('call', name=d[1], args=[])
            raise SyntaxError('bad statement %r' % (d,))
        if tok[0] == 'sym' and tok[1] == ';':
            return N('empty')
        raise SyntaxError('bad statement start %r' % (tok,))

    def casestmt(self):
        self.expect('case')
        e = self.expr()
        self.expect('of')
        arms = []
        other = None
        while not self.iskw('end'):
            if self.iskw('others'):
                self.next()
                self.expect(':')
                other = self.statement()
                if self.isym(';'):
                    self.next()
                continue
            labels = [self.constval()]
            while self.isym(','):
                self.next()
                labels.append(self.constval())
            self.expect(':')
            st = self.statement()
            arms.append((labels, st))
            if self.isym(';'):
                self.next()
        self.expect('end')
        return N('case', expr=e, arms=arms, other=other)

    # expressions
    def designator(self):
        name = self.ident()
        d = ('id', name)
        if self.isym('('):
            self.next()
            args = [self.writearg()]
            while self.isym(','):
                self.next()
                args.append(self.writearg())
            self.expect(')')
            d = ('call', name, args)
        while True:
            if self.isym('['):
                self.next()
                ix = self.expr()
                self.expect(']')
                d = ('idx', d, ix)
            elif self.isym('.') and self.peek(1)[0] == 'id':
                self.next()
                d = ('fld', d, self.ident())
            elif self.isym('^'):
                self.next()
                d = ('deref', d)
            else:
                return d

    def writearg(self):
        e = self.expr()
        if self.isym(':'):          # write(f, x:w) field width; ignored
            self.next()
            self.expr()
        return e

    def expr(self):
        a = self.simple()
        tok = self.peek()
        if tok[0] == 'sym' and tok[1] in ('=', '<>', '<', '<=', '>', '>='):
            self.next()
            b = self.simple()
            return ('bin', tok[1], a, b)
        return a

    def simple(self):
        neg = False
        if self.isym('-'):
            self.next()
            neg = True
        elif self.isym('+'):
            self.next()
        a = self.term()
        if neg:
            a = ('un', '-', a)
        while True:
            tok = self.peek()
            if (tok[0] == 'sym' and tok[1] in ('+', '-')) or \
                    (tok[0] == 'id' and tok[1] == 'or'):
                self.next()
                a = ('bin', tok[1], a, self.term())
            else:
                return a

    def term(self):
        a = self.factor()
        while True:
            tok = self.peek()
            if (tok[0] == 'sym' and tok[1] in ('*', '/')) or \
                    (tok[0] == 'id' and tok[1] in ('div', 'mod', 'and')):
                self.next()
                a = ('bin', tok[1], a, self.factor())
            else:
                return a

    def factor(self):
        tok = self.peek()
        if tok[0] == 'int':
            self.next()
            return ('num', tok[1])
        if tok[0] == 'real':
            self.next()
            return ('real', tok[1])
        if tok[0] == 'str':
            self.next()
            if len(tok[1]) == 1:
                return ('chr', ord(tok[1]))
            return ('str', tok[1])
        if tok[0] == 'sym' and tok[1] == '(':
            self.next()
            e = self.expr()
            self.expect(')')
            return e
        if tok[0] == 'id' and tok[1] == 'not':
            self.next()
            return ('un', 'not', self.factor())
        if tok[0] == 'id':
            return self.designator()
        raise SyntaxError('bad factor %r' % (tok,))


# --------------------------------------------------------------------------
# Goto structuring

BREAKABLE = ('while', 'repeat', 'for', 'block', 'gloop', 'disp')


def child_lists(n):
    """Yield the statement lists directly owned by node n."""
    if n.kind in ('comp', 'repeat', 'block', 'gloop'):
        yield n.stmts
    elif n.kind == 'disp':
        for s in n.segs:
            yield s


def child_stmts(n):
    """Yield the direct child statements of n (in any position)."""
    for L in child_lists(n):
        for s in L:
            yield s
    if n.kind == 'if':
        yield n.then
        if n.els is not None:
            yield n.els
    elif n.kind in ('while', 'for'):
        yield n.body
    elif n.kind == 'case':
        for _, s in n.arms:
            yield s
        if n.other is not None:
            yield n.other


def normalize(n):
    """Wrap labeled statements that are not directly in a list."""
    def fix(s):
        if s is not None and s.label is not None:
            w = N('comp', stmts=[s])
            return w
        return s
    if n.kind == 'if':
        n.then = fix(n.then)
        n.els = fix(n.els)
    elif n.kind in ('while', 'for'):
        n.body = fix(n.body)
    elif n.kind == 'case':
        n.arms = [(l, fix(s)) for l, s in n.arms]
        n.other = fix(n.other)
    for c in list(child_stmts(n)):
        normalize(c)


class Structurer(object):
    def __init__(self, proc):
        self.proc = proc
        self.nextid = 0
        self.nstate = 0

    def newid(self):
        self.nextid += 1
        return self.nextid

    def run(self):
        body = self.proc.body
        normalize(body)
        # locate labels: label -> (list, index)
        where = {}
        lists = []

        def scan_lists(n):
            for L in child_lists(n):
                lists.append(L)
                for k, s in enumerate(L):
                    if s.label is not None:
                        where[s.label] = (L, k)
            for c in child_stmts(n):
                scan_lists(c)
        scan_lists(body)
        # find gotos with the index of their ancestor in the target list
        gotos = []   # (gotonode, label, j)

        def scan_gotos(n, path):
            # path: list of (list_obj, index) from the root down
            if n.kind == 'goto':
                gotos.append((n, path))
            for L in child_lists(n):
                for k, s in enumerate(L):
                    scan_gotos(s, path + [(id(L), k)])
            if n.kind == 'if':
                scan_gotos(n.then, path)
                if n.els is not None:
                    scan_gotos(n.els, path)
            elif n.kind in ('while', 'for'):
                scan_gotos(n.body, path)
            elif n.kind == 'case':
                for _, s in n.arms:
                    scan_gotos(s, path)
                if n.other is not None:
                    scan_gotos(n.other, path)
        scan_gotos(body, [])
        top = body.stmts
        per_list = {}   # id(list) -> {label: [(gotonode, j)]}
        for g, path in gotos:
            lab = g.target
            if lab not in where:
                g.kind = 'nonlocal'
                continue
            L, i = where[lab]
            if L is top and all(s.kind == 'empty' for s in top[i:]):
                g.kind = 'return'
                continue
            j = None
            for lid, k in path:
                if lid == id(L):
                    j = k
            if j is None:
                raise SyntaxError('goto %s into structure in %s' %
                                  (lab, self.proc.name))
            per_list.setdefault(id(L), (L, {}))[1].setdefault(lab, []).append((g, j))
        for lid, (L, labs) in per_list.items():
            self.transform(L, labs, where)
        for s in body.stmts:
            pass
        # strip labels
        def strip(n):
            n.label = None
            for c in child_stmts(n):
                strip(c)
        strip(body)

    def transform(self, L, labs, where):
        idx = sorted(where[lab][1] for lab in labs)
        lab_at = dict((where[lab][1], lab) for lab in labs)
        jumps = [(g, j, where[lab][1]) for lab in labs for g, j in labs[lab]]
        if len(idx) == 1 and all(j < i for g, j, i in jumps):
            i = idx[0]
            a = min(j for g, j, _ in jumps)
            bid = self.newid()
            blk = N('block', stmts=L[a:i], bid=bid)
            for g, j, _ in jumps:
                g.kind = 'jump'
                g.tid = bid
                g.jkind = 'break'
                g.state = None
            L[a:i] = [blk]
            return
        if len(idx) == 1 and all(j >= i for g, j, i in jumps):
            i = idx[0]
            b = max(j for g, j, _ in jumps)
            bid = self.newid()
            lp = N('gloop', stmts=L[i:b + 1], bid=bid)
            lp.label = L[i].label
            for g, j, _ in jumps:
                g.kind = 'jump'
                g.tid = bid
                g.jkind = 'continue'
                g.state = None
            L[i:b + 1] = [lp]
            return
        a = min([j for g, j, _ in jumps] + idx)
        b = max([j for g, j, _ in jumps] + idx)
        bid = self.newid()
        self.nstate += 1
        sv = 'st%d' % self.nstate
        segs = [L[a:idx[0]]]
        state_of = {}
        for k, i in enumerate(idx):
            end = idx[k + 1] if k + 1 < len(idx) else b + 1
            segs.append(L[i:end])
            state_of[i] = k + 1
        d = N('disp', segs=segs, bid=bid, sv=sv)
        for g, j, i in jumps:
            g.kind = 'jump'
            g.tid = bid
            g.jkind = 'continue'
            g.state = state_of[i]
        L[a:b + 1] = [d]


def resolve_jumps(body):
    """Decide how each jump leaves the constructs between it and its target.

    Sets on each jump: .direct (bool). Sets on each crossed construct:
    .after = {target_id: kind} describing the flag checks emitted after it.
    Also sets .simple_break on jumps that can use a plain break thanks to
    fall-through to the end of the target block.
    """
    def walk(n, stack, tail):
        # stack: list of (node, tail_flag_of_node_within_parent_breakable)
        if n.kind == 'jump':
            pos = None
            for k in range(len(stack) - 1, -1, -1):
                if getattr(stack[k][0], 'bid', None) == n.tid:
                    pos = k
                    break
            assert pos is not None
            chain = stack[pos + 1:]
            if not chain:
                n.mode = 'direct'
            elif len(chain) == 1 and n.jkind == 'break' and chain[0][1]:
                n.mode = 'simple'
            else:
                n.mode = 'flag'
                tgt = stack[pos][0]
                for k, (c, _) in enumerate(chain):
                    parent = stack[pos + k][0]
                    c.after = getattr(c, 'after', {})
                    if parent is tgt:
                        c.after[n.tid] = n.jkind
                    else:
                        c.after.setdefault(n.tid, 'pass')
            return
        if n.kind in BREAKABLE:
            stack = stack + [(n, tail)]
            inner_tail = True
            if n.kind in ('while', 'repeat', 'for', 'disp'):
                inner_tail = False
            if n.kind == 'gloop':
                inner_tail = False
            for L in child_lists(n):
                for k, s in enumerate(L):
                    walk(s, stack, inner_tail and k == len(L) - 1)
            if n.kind in ('while', 'for'):
                walk(n.body, stack, False)
            return
        if n.kind == 'comp':
            for k, s in enumerate(n.stmts):
                walk(s, stack, tail and k == len(n.stmts) - 1)
            return
        for c in child_stmts(n):
            walk(c, stack, tail)
    walk(body, [], False)


# --------------------------------------------------------------------------
# Goose emitter

GOOSE_RESERVED = set('''import namespace struct enum type fn thread_fn export simd
recursive let var extern const pad reusable if else while for in loop
block guard defer match return break continue as true false null self bool
varint i8 i16 i32 i64 u8 u16 u32 u64 f32 f64 from upto inline checkfree
deprecated fields variants types has_default same
print str format assert abort exit copy default main len cap push pop
hardware_threads to_bytes from_bytes bytes_of embed_file src_file src_line
min max abs rem'''.split())


def gname(n):
    if n in GOOSE_RESERVED:
        return n + '_'
    return n


def storage(t):
    """Goose storage type for an array element / record field."""
    k = t[0]
    if k == 'int':
        lo, hi = t[1], t[2]
        if lo >= 0 and hi <= 255:
            return 'u8'
        if lo >= 0 and hi <= 65535:
            return 'u16'
        return 'i32'
    if k == 'char':
        return 'u8'
    if k == 'bool':
        return 'bool'
    if k == 'real':
        return 'f64'
    if k == 'mw':
        return 'MW'
    if k == 'rec':
        return recname(t)
    if k == 'file':
        return 'PFile'
    if k == 'array':
        lo, hi, el = t[1], t[2], t[3]
        return '%s[%d]' % (storage(el), arrsize(t))
    raise ValueError(t)


def scalar(t):
    """Goose type for a scalar variable / parameter."""
    k = t[0]
    if k in ('int', 'char'):
        return 'i32'
    return storage(t)


def arrsize(t):
    lo, hi = t[1], t[2]
    return hi + 1 if lo >= 0 else hi - lo + 1


def recname(t):
    return {'liststaterecord': 'ListState', 'instaterecord': 'InState'}.get(t[1], 'R_' + str(t[1]))


def filekind(t):
    el = t[1]
    if el == CHAR:
        return 'a'
    if el == MW:
        return 'w'
    return 'b'


def isnarrow(t):
    return storage(t) in ('u8', 'u16')


class Emitter(object):
    def __init__(self, p):
        self.p = p
        self.out = []
        self.ind = 0
        self.proc = None
        self.recursive = set()

    def w(self, s):
        self.out.append('    ' * self.ind + s)

    # --- symbol lookup
    def vartype(self, name):
        pr = self.proc
        if pr is not None:
            if name in pr.locals:
                return pr.locals[name]
            for pn, pt, pv in pr.params:
                if pn == name:
                    return pt
        if name in self.p.globals:
            return self.p.globals[name]
        return None

    def isvarparam(self, name):
        pr = self.proc
        if pr is None:
            return False
        for pn, pt, pv in pr.params:
            if pn == name:
                return pv
        return False

    # --- expressions: return (code, type)
    def ex(self, e):
        k = e[0]
        if k == 'num':
            return str(e[1]), INT
        if k == 'chr':
            return str(e[1]), CHARV
        if k == 'real':
            return repr(e[1]), REAL
        if k == 'str':
            return gstr(e[1]), ('str',)
        if k == 'id':
            n = e[1]
            if n in ('true', 'false'):
                return n, BOOL
            t = self.vartype(n)
            if t is not None:
                return gname(n), scal(t)
            if n in self.p.consts:
                v = self.p.consts[n]
                if isinstance(v, str):
                    return gname(n), ('str',)
                return gname(n), INT
            if n in self.p.procs:
                pr = self.p.procs[n]
                return '%s()' % gname(n), scal(pr.ret)
            raise NameError('unknown id %s in %s' % (n, self.proc.name))
        if k == 'call':
            return self.excall(e[1], e[2])
        if k == 'idx':
            base, bt = self.ex(e[1])
            assert bt[0] == 'array', (e, bt)
            ic, it = self.ex(e[2])
            lo = bt[1]
            if lo < 0:
                ic = '(%s) + %d' % (ic, -lo)
            et = bt[3]
            code = '%s[%s]' % (base, ic)
            return code, et
        if k == 'fld':
            base, bt = self.ex(e[1])
            f = e[2]
            if bt == MW:
                if f in ('hh', 'qqqq'):
                    return base, MW
                if f in ('int', 'sc', 'rh'):
                    return '%s.rh' % base, INT
                if f == 'lh':
                    return '%s.lh' % base, INT
                if f == 'b0':
                    return '(%s.lh & 65535)' % base, INT
                if f == 'b1':
                    return '((%s.lh >> 16) & 65535)' % base, INT
                if f == 'b2':
                    return '(%s.rh & 65535)' % base, INT
                if f == 'b3':
                    return '((%s.rh >> 16) & 65535)' % base, INT
                if f == 'gr':
                    return 'gr_get(%s)' % base, REAL
                raise NameError(f)
            if bt[0] == 'rec':
                for fn, ft in bt[2]:
                    if fn == f:
                        return '%s.%s' % (base, f), scal(ft)
            raise NameError('field %s of %r' % (f, bt))
        if k == 'deref':
            base, bt = self.ex(e[1])
            assert bt[0] == 'file'
            fk = filekind(bt)
            if fk == 'w':
                return '%s.buf' % base, MW
            return '%s.buf.rh' % base, INT
        if k == 'un':
            c, t = self.ex(e[2])
            if e[1] == 'not':
                return '!(%s)' % c, BOOL
            return '-(%s)' % self.rv(c, t), t if t == REAL else INT
        if k == 'bin':
            return self.exbin(e[1], e[2], e[3])
        raise ValueError(e)

    def rv(self, c, t):
        """Code for reading a value of type t as a scalar (widen narrow)."""
        if t[0] in ('int', 'char') and isnarrow(t):
            return '(%s as i32)' % c
        return c

    def val(self, e):
        # narrow values convert to i32 implicitly where needed; only
        # arithmetic (exbin/un) has to widen explicitly
        c, t = self.ex(e)
        return c, t

    def exbin(self, op, a, b):
        ac, at = self.ex(a)
        bc, bt = self.ex(b)
        if op in ('+', '-', '*', 'div', 'mod'):
            ac = self.rv(ac, at)
            bc = self.rv(bc, bt)
        isreal = at == REAL or bt == REAL
        if op in ('=', '<>', '<', '<=', '>', '>='):
            gop = {'=': '==', '<>': '!='}.get(op, op)
            return '(%s %s %s)' % (ac, gop, bc), BOOL
        if op == 'and':
            return '(%s && %s)' % (ac, bc), BOOL
        if op == 'or':
            return '(%s || %s)' % (ac, bc), BOOL
        if op == '/':
            return '((%s as f64) / (%s as f64))' % (ac, bc), REAL
        if op == 'div':
            return '(%s / %s)' % (ac, bc), INT
        if op == 'mod':
            return 'pmod(%s, %s)' % (ac, bc), INT
        if op in ('+', '-', '*'):
            return '(%s %s %s)' % (ac, op, bc), REAL if isreal else INT
        raise ValueError(op)

    def excall(self, name, args):
        if name == 'abs':
            c, t = self.val(args[0])
            if t == REAL:
                return 'fabs(%s)' % c, REAL
            return 'iabs(%s)' % c, INT
        if name == 'odd':
            c, t = self.val(args[0])
            return '((%s & 1) != 0)' % c, BOOL
        if name in ('chr', 'ord'):
            return self.val(args[0])
        if name == 'round':
            c, t = self.val(args[0])
            return 'pas_round(%s)' % c, INT
        if name == 'eof':
            c, t = self.ex(args[0])
            return '%s.eof' % c, BOOL
        if name == 'eoln':
            c, t = self.ex(args[0])
            return 'pas_eoln(%s)' % c, BOOL
        if name == 'erstat':
            c, t = self.ex(args[0])
            return '%s.err' % c, INT
        pr = self.p.procs.get(name)
        if pr is None:
            raise NameError('unknown function %s' % name)
        return '%s(%s)' % (gname(name), self.args(pr, args)), scal(pr.ret)

    def args(self, pr, args):
        out = []
        assert len(args) == len(pr.params), (pr.name, args)
        for (pn, pt, pv), a in zip(pr.params, args):
            if pv:
                c, t = self.ex(a)
                out.append(c)
            else:
                c, t = self.val(a)
                if pt[0] in ('int', 'char') and t == REAL:
                    raise TypeError('real to int param')
                out.append(c)
        return ', '.join(out)

    # --- lvalues / assignment
    def assign(self, lhs, rhs):
        # function result
        if lhs[0] == 'id' and self.proc.ret is not None and lhs[1] == self.proc.name:
            c, t = self.val(rhs)
            self.w('res_ = %s;' % c)
            return
        if lhs[0] == 'fld':
            base, bt = self.ex(lhs[1])
            f = lhs[2]
            if bt == MW and f in ('b0', 'b1', 'b2', 'b3', 'gr'):
                c, t = self.val(rhs)
                self.w('set_%s(%s, %s);' % (f, base, c))
                return
        lc, lt = self.ex(lhs)
        if lt[0] == 'array' and rhs[0] in ('str', 'id'):
            rc, rt = self.ex(rhs)
            if rt == ('str',):
                self.w('pas_setstr(%s, %s, %d);' % (lc, rc, lt[1]))
                return
        rc, rt = self.val(rhs)
        if lt[0] in ('int', 'char'):
            st = storage(lt) if lhs[0] == 'idx' else 'i32'
            if st in ('u8', 'u16') and not (rhs[0] in ('num', 'chr') and 0 <= rhs[1] <= 255):
                rc = '(%s) as! %s' % (rc, st)
        self.w('%s = %s;' % (lc, rc))

    # --- statements
    def stmt(self, s):
        k = s.kind
        if k == 'empty':
            pass
        elif k == 'assign':
            self.assign(s.lhs, s.rhs)
        elif k == 'call':
            self.callstmt(s.name, s.args)
        elif k == 'comp':
            for x in s.stmts:
                self.stmt(x)
        elif k == 'if':
            c, t = self.val(s.cond)
            self.w('if %s {' % strip_parens(c))
            self.block(s.then)
            if s.els is not None:
                if s.els.kind == 'if' and getattr(s.els, 'after', None) is None:
                    self.w('} else')
                    # emit else-if as nested block for simplicity
                    self.w('{')
                    self.block(s.els)
                    self.w('}')
                else:
                    self.w('} else {')
                    self.block(s.els)
                    self.w('}')
            else:
                self.w('}')
        elif k == 'case':
            c, t = self.val(s.expr)
            self.w('match %s {' % c)
            self.ind += 1
            for labels, st in s.arms:
                self.w('%s => {' % ', '.join(str(x) for x in labels))
                self.block(st)
                self.w('},')
            self.w('_ => {')
            if s.other is not None:
                self.block(s.other)
            self.w('},')
            self.ind -= 1
            self.w('}')
        elif k == 'while':
            c, t = self.val(s.cond)
            self.w('while %s {' % strip_parens(c))
            self.block(s.body)
            self.w('}')
        elif k == 'repeat':
            self.w('loop {')
            self.ind += 1
            for x in s.stmts:
                self.stmt(x)
            c, t = self.val(s.cond)
            self.w('if %s { break; }' % strip_parens(c))
            self.ind -= 1
            self.w('}')
        elif k == 'for':
            self.forstmt(s)
        elif k == 'block':
            self.w('block {')
            self.ind += 1
            for x in s.stmts:
                self.stmt(x)
            self.ind -= 1
            self.w('}')
        elif k == 'gloop':
            self.w('loop {')
            self.ind += 1
            for x in s.stmts:
                self.stmt(x)
            self.w('break;')
            self.ind -= 1
            self.w('}')
        elif k == 'disp':
            self.w('%s = 0;' % s.sv)
            self.w('loop {')
            self.ind += 1
            for n, seg in enumerate(s.segs):
                if not seg:
                    continue
                if n == 0:
                    self.w('if %s == 0 {' % s.sv)
                else:
                    self.w('if %s <= %d {' % (s.sv, n))
                self.ind += 1
                for x in seg:
                    self.stmt(x)
                self.ind -= 1
                self.w('}')
            self.w('break;')
            self.ind -= 1
            self.w('}')
        elif k == 'jump':
            pre = ''
            if s.state is not None:
                pre = '%s = %d; ' % (self.disp_sv[s.tid], s.state)
            if s.mode == 'direct':
                self.w('{ %s%s; }' % (pre, s.jkind))
            elif s.mode == 'simple':
                self.w('{ %sbreak; }' % pre)
            else:
                self.w('{ %sgj = %d; break; }' % (pre, s.tid))
        elif k == 'return':
            self.w('return%s;' % (' res_' if self.proc.ret is not None else ''))
        elif k == 'nonlocal':
            if s.target == 9998:
                self.w('closefilesandterminate();')
            self.w('pas_exit();')
        elif k == 'goto':
            raise SyntaxError('unresolved goto %s in %s' % (s.target, self.proc.name))
        else:
            raise ValueError(k)
        after = getattr(s, 'after', None)
        if after:
            kinds = set(after.values())
            resume = [(t, kd) for t, kd in after.items() if kd != 'pass']
            if not resume:
                self.w('if gj != 0 { break; }')
            elif len(resume) == len(after):
                kd = resume[0][1]
                self.w('if gj != 0 { gj = 0; %s; }' % kd)
            else:
                t, kd = resume[0]
                self.w('if gj != 0 { if gj == %d { gj = 0; %s; } break; }' % (t, kd))

    def block(self, s):
        self.ind += 1
        self.stmt(s)
        self.ind -= 1

    def forstmt(self, s):
        v = s.var
        lo, lt = self.val(s.lo)
        hi, ht = self.val(s.hi)
        local = self.proc.name != 'main' and v in self.proc.locals
        if not s.down and local:
            # A fresh binder, copied into the Pascal variable: a goto out of
            # the loop must leave the variable at its current value.
            self.w('for %s_i: i32 in %s..(%s) + 1 {' % (gname(v), lo, hi))
            self.ind += 1
            self.w('%s = %s_i;' % (gname(v), gname(v)))
            self.ind -= 1
            self.block(s.body)
            self.w('}')
            return
        self.forlim += 1
        lim = 'lim%d' % self.forlim
        self.w('%s = %s;' % (gname(v), lo))
        self.w('%s = %s;' % (lim, hi))
        cmp = '>=' if s.down else '<='
        step = '-' if s.down else '+'
        self.w('while %s %s %s {' % (gname(v), cmp, lim))
        self.block(s.body)
        self.ind += 1
        self.w('%s = %s %s 1;' % (gname(v), gname(v), step))
        self.ind -= 1
        self.w('}')

    def callstmt(self, name, args):
        if name in ('write', 'writeln'):
            f, ft = self.ex(args[0])
            rest = args[1:]
            if ft[0] != 'file':
                raise TypeError('write without file')
            for a in rest:
                c, t = self.ex(a)
                if t == ('str',):
                    self.w('gt_puts(%s.h, %s);' % (f, c))
                else:
                    if t in (CHAR, CHARV) or filekind(ft) == 'b':
                        self.w('gt_putc(%s.h, %s);' % (f, self.rv(c, t)))
                    else:
                        self.w('gt_puti(%s.h, %s);' % (f, self.rv(c, t)))
            if name == 'writeln':
                self.w('gt_putc(%s.h, 10);' % f)
            return
        if name in ('read', 'readln'):
            f, ft = self.ex(args[0])
            for a in args[1:]:
                lc, lt = self.ex(a)
                self.w('%s = %s.buf.rh; pas_get_a(%s);' % (lc, f, f))
            if name == 'readln':
                self.w('pas_readln(%s);' % f)
            return
        if name in ('reset', 'rewrite'):
            f, ft = self.ex(args[0])
            nc, nt = self.ex(args[1])
            if nt[0] == 'array':
                nc = '%s[1..]' % nc
            self.w('pas_%s_%s(%s, %s);' % (name, filekind(ft), f, nc))
            return
        if name in ('get', 'put'):
            f, ft = self.ex(args[0])
            self.w('pas_%s_%s(%s);' % (name, filekind(ft), f))
            return
        if name == 'close':
            f, ft = self.ex(args[0])
            self.w('pas_close(%s);' % f)
            return
        if name == 'break':
            f, ft = self.ex(args[0])
            self.w('gt_flush(%s.h);' % f)
            return
        if name == 'breakin':
            return
        pr = self.p.procs.get(name)
        if pr is None:
            raise NameError('unknown procedure %s' % name)
        self.w('%s(%s);' % (gname(name), self.args(pr, args)))

    # --- top level
    def emit(self):
        p = self.p
        self.w('// Generated by translator/p2goose.py from tex.p. Do not edit.')
        self.w('import gtrt;')
        self.w('')
        for n, v in p.consts.items():
            if isinstance(v, str):
                self.w('let %s = %s;' % (gname(n), gstr(v)))
            else:
                self.w('let %s = %d;' % (gname(n), v))
        self.w('')
        seen = set()
        for n, t in p.types.items():
            if t[0] == 'rec' and recname(t) not in seen:
                seen.add(recname(t))
                fs = ', '.join('%s: %s' % (fn, scalarfield(ft)) for fn, ft in t[2])
                self.w('struct %s { %s }' % (recname(t), fs))
        self.w('')
        for n, t in p.globals.items():
            if t[0] == 'array':
                self.w('var %s: %s;' % (gname(n), storage(t)))
            else:
                self.w('var %s: %s;' % (gname(n), scalarfield(t)))
        self.w('')
        self.callgraph()
        for name in p.order:
            self.emitproc(p.procs[name])
        self.emitproc(p.main)
        return '\n'.join(self.out) + '\n'

    def callgraph(self):
        p = self.p
        graph = {}

        def calls_in(n, acc):
            if isinstance(n, N):
                if n.kind == 'call':
                    acc.add(n.name)
                for v in n.__dict__.values():
                    calls_in(v, acc)
            elif isinstance(n, (list, tuple)):
                if len(n) >= 2 and n[0] == 'call' and isinstance(n[1], str):
                    acc.add(n[1])
                if len(n) >= 2 and n[0] == 'id' and isinstance(n[1], str):
                    acc.add(n[1])
                for v in n:
                    calls_in(v, acc)
        for name in p.order:
            acc = set()
            calls_in(p.procs[name].body, acc)
            graph[name] = set(x for x in acc if x in p.procs and x != 'main')
            # assigning the function result names the function: not a call
            if not self_calls(p.procs[name].body, name):
                graph[name].discard(name)
        # Tarjan
        index = {}
        low = {}
        onst = set()
        st = []
        cnt = [0]
        sccs = []
        sys.setrecursionlimit(100000)

        def strong(v):
            index[v] = low[v] = cnt[0]
            cnt[0] += 1
            st.append(v)
            onst.add(v)
            for w2 in graph.get(v, ()):
                if w2 not in index:
                    strong(w2)
                    low[v] = min(low[v], low[w2])
                elif w2 in onst:
                    low[v] = min(low[v], index[w2])
            if low[v] == index[v]:
                comp = []
                while True:
                    x = st.pop()
                    onst.discard(x)
                    comp.append(x)
                    if x == v:
                        break
                sccs.append(comp)
        for v in graph:
            if v not in index:
                strong(v)
        for comp in sccs:
            if len(comp) > 1 or comp[0] in graph.get(comp[0], ()):
                self.recursive.update(comp)
        self.sccs = [c for c in sccs if len(c) > 1 or c[0] in graph.get(c[0], ())]

    def emitproc(self, pr):
        self.proc = pr
        self.forlim = 0
        st = Structurer(pr)
        st.run()
        resolve_jumps(pr.body)
        self.disp_sv = {}

        def collect(n):
            if n.kind == 'disp':
                self.disp_sv[n.bid] = n.sv
            for c in child_stmts(n):
                collect(c)
        collect(pr.body)
        # count for-limits needed
        nlim = [0]

        def cntfor(n):
            if n.kind == 'for':
                local = pr.name != 'main' and n.var in pr.locals
                if n.down or not local:
                    nlim[0] += 1
            for c in child_stmts(n):
                cntfor(c)
        cntfor(pr.body)
        params = []
        for pn, pt, pv in pr.params:
            if pv:
                params.append('%s: %s&' % (gname(pn), scalarfield(pt)))
            else:
                params.append('var %s: %s' % (gname(pn), scalarfield(pt)))
        ret = ''
        if pr.ret is not None:
            ret = ' -> %s' % scalarfield(pr.ret)
        q = 'recursive ' if pr.name in self.recursive else ''
        if pr.name == 'main':
            self.w('fn main() {')
            self.w('    gt_init_args();')
        else:
            self.w('%sfn %s(%s)%s {' % (q, gname(pr.name), ', '.join(params), ret))
        self.ind += 1
        for n, t in pr.locals.items():
            self.w('var %s: %s = %s;' % (gname(n), scalarfield(t), zero(t)))
        if pr.ret is not None:
            self.w('var res_: %s = %s;' % (scalarfield(pr.ret), zero(pr.ret)))
        if any_kind(pr.body, 'jump', lambda n: n.mode == 'flag'):
            self.w('var gj: i32 = 0;')
        for sv in sorted(set(self.disp_sv.values())):
            self.w('var %s: i32 = 0;' % sv)
        for k in range(nlim[0]):
            self.w('var lim%d: i32 = 0;' % (k + 1))
        self.stmt(pr.body)
        if pr.ret is not None:
            self.w('return res_;')
        self.ind -= 1
        self.w('}')
        self.w('')


def self_calls(n, name):
    """True if the body really calls `name` (not just assigns its result)."""
    def ex(e):
        if isinstance(e, tuple):
            if len(e) >= 2 and e[0] in ('call', 'id') and e[1] == name:
                return True
            return any(ex(x) for x in e)
        if isinstance(e, list):
            return any(ex(x) for x in e)
        return False
    def st(s):
        if s is None:
            return False
        if s.kind == 'call' and s.name == name:
            return True
        if s.kind == 'assign':
            lhs = s.lhs
            if not (lhs[0] == 'id' and lhs[1] == name) and ex(lhs):
                return True
            if ex(s.rhs):
                return True
        for attr in ('cond', 'expr', 'lo', 'hi'):
            if ex(getattr(s, attr, None)):
                return True
        if s.kind == 'call' and ex(s.args):
            return True
        return any(st(c) for c in child_stmts(s))
    return st(n)


CHARV = ('charv',)


def scal(t):
    """Type of a scalar variable/field/result as it is held (i32 for ints)."""
    if t is None:
        return None
    if t[0] == 'int':
        return INT
    if t == CHAR:
        return CHARV
    return t


def any_kind(n, kind, pred):
    if n.kind == kind and pred(n):
        return True
    return any(any_kind(c, kind, pred) for c in child_stmts(n))


def scalarfield(t):
    if t[0] == 'array':
        return storage(t)
    return scalar(t)


def zero(t):
    k = t[0]
    if k in ('int', 'char'):
        return '0'
    if k == 'bool':
        return 'false'
    if k == 'real':
        return '0.0'
    if k == 'array':
        return '[%s; %d]' % (zero(t[3]) if t[3][0] not in ('int', 'char') else '0', arrsize(t))
    return 'default<%s>()' % scalarfield(t)


def gstr(s):
    return '"' + s.replace('\\', '\\\\').replace('"', '\\"') + '"'


def strip_parens(c):
    if c.startswith('(') and c.endswith(')'):
        depth = 0
        for k, ch in enumerate(c):
            if ch == '(':
                depth += 1
            elif ch == ')':
                depth -= 1
                if depth == 0 and k != len(c) - 1:
                    return c
        return c[1:-1]
    return c


def main():
    src = open(sys.argv[1]).read()
    p = Parser(lex(src))
    p.program()
    em = Emitter(p)
    out = em.emit()
    sys.stdout.write(out)
    sys.stderr.write('procs: %d, recursive: %d in %d cycles\n' %
                     (len(p.order), len(em.recursive), len(em.sccs)))
    for c in em.sccs:
        sys.stderr.write('  cycle(%d): %s\n' % (len(c), ' '.join(sorted(c)[:12])))


if __name__ == '__main__':
    main()
