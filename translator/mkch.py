#!/usr/bin/env python3
"""Write a TANGLE change file that sets tex.web's size constants.

usage: mkch.py tex.web {prod|trip} > out.ch

Each override replaces one `@!name=value;` (Pascal const, section 11) or
`@d name=value` / `@d name==value` (WEB macro) line, keeping the comment.
"""
import re
import sys

PROD = {
    # close to TeX Live's texmf.cnf defaults for tex (main_memory etc.)
    'mem_max': 4999999, 'mem_top': 4999999,
    'buf_size': 200000, 'error_line': 79, 'half_error_line': 50,
    'max_print_line': 79, 'stack_size': 5000, 'max_in_open': 15,
    'font_max': 255, 'font_mem_size': 8000000, 'param_size': 10000,
    'nest_size': 500, 'max_strings': 500000, 'string_vacancies': 90000,
    'pool_size': 6250000, 'save_size': 100000, 'trie_size': 1000000,
    'dvi_buf_size': 16384, 'hash_size': 15000, 'hash_prime': 8501,
    'max_halfword': '@"FFFFFFF',
}

TRIP = {
    # tripman.tex: the trip test's required settings
    'mem_min': 1, 'mem_bot': 1, 'mem_top': 3000, 'mem_max': 3000,
    'error_line': 64, 'half_error_line': 32, 'max_print_line': 72,
}


def main():
    web = open(sys.argv[1]).read().split('\n')
    over = {'prod': PROD, 'trip': TRIP}[sys.argv[2]]
    out = []
    done = set()
    for line in web:
        m = re.match(r'@!(\w+)=([^;]*);(.*)$', line) or \
            re.match(r'@d (\w+)(==?)(\S+)(.*)$', line)
        if line.startswith('@d stat==@{') or line.startswith('@d tats==@t@>@}'):
            # enable the `stat' sections (memory usage statistics), as web2c does
            new = line.replace('==@{', '==', 1).replace('@t@>@}', '@t@>', 1)
            out += ['@x', line, '@y', new, '@z', '']
            continue
        if line == """  if abs(mem[p+glue_offset].int)<@'4000000 then print("?.?")""":
            # glue_ratio is a double here, as in web2c, so the test for a
            # garbage 32-bit real does not apply (web2c's tex.ch drops it too)
            out += ['@x', line, '@y', '  if false then print("?.?")', '@z', '']
            continue
        if not m:
            continue
        name = m.group(1)
        if name not in over or name in done:
            continue
        if line.startswith('@!'):
            new = '@!%s=%s;%s' % (name, over[name], m.group(3))
        else:
            new = '@d %s%s%s%s' % (name, m.group(2), over[name], m.group(4))
        out += ['@x', line, '@y', new, '@z', '']
        done.add(name)
    missing = set(over) - done
    if missing:
        sys.exit('not found in tex.web: %s' % ', '.join(sorted(missing)))
    sys.stdout.write('\n'.join(out))


if __name__ == '__main__':
    main()
