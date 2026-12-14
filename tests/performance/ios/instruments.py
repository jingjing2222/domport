"""Read only the two app-scoped Xcode Instruments tables used by Domport."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import xml.etree.ElementTree as ET

MAX_TABLE = 64 * 1024 * 1024
SERVICE = re.compile(r'(?:com\.apple\.WebKit\.)?(WebContent|GPU|Networking)')
MARKER = re.compile(r'DP1 [0-9a-f]{40} [0-9]+ (idle|settled) [1-9][0-9]* [1-9][0-9]*')


def require(condition):
    if not condition:
        raise ValueError('Unscoped or malformed Instruments evidence')


def unsigned(text):
    require(re.fullmatch(r'0|[1-9][0-9]*', text or ''))
    return int(text)


def xml(data):
    require(len(data) <= MAX_TABLE and b'<!' not in data and b'\0' not in data)
    return ET.fromstring(data)


def export(trace, *flags):
    result = subprocess.run(['xcrun', 'xctrace', 'export', '--input', str(trace), *flags],
                            capture_output=True, timeout=100, check=True)
    return result.stdout


def from_trace(trace, pid):
    # Refuse broad traces before asking xctrace to export any data tables.
    root = xml(export(trace, '--toc'))
    require(root.tag == 'trace-toc')
    run, = root.findall('run')
    number = unsigned(run.attrib['number'])
    for kind in ['sysmon-process', 'os-signpost']:
        table, = run.findall('./data/table[@schema="' + kind + '"]')
        require(table.get('target-pid') == str(pid))
        path = '/trace-toc/run[@number="%d"]/data/table[@schema="%s"][@target-pid="%d"]' % (
            number, kind, pid)
        yield kind, export(trace, '--xpath', path)


def from_xml(directory):
    for kind in ['sysmon-process', 'os-signpost']:
        file = directory / (kind + '.xml')
        require(file.is_file() and not file.is_symlink() and file.stat().st_size <= MAX_TABLE)
        yield kind, file.read_bytes()


def parse(data, kind, target):
    root = xml(data)
    require(root.tag == 'trace-query-result')
    node, = root.findall('node')
    schema, = node.findall('schema')
    require(schema.get('name', schema.findtext('mnemonic')) == kind)
    # A predicate in the query must make process scope explicit. Some
    # Instruments exports put the exact target-pid attribute on the node.
    pid_matches = re.findall(r"""\[@target-pid=['"]([0-9]+)['"]\]""", node.get('xpath', ''))
    require((pid_matches == [str(target)] or node.get('target-pid') == str(target)) and
            node.get('target-pid', str(target)) == str(target))
    cols = [col.findtext('mnemonic') for col in schema.findall('col')]
    require(len(cols) == len(set(cols)) and all(cols))
    identifiers = {}
    for item in node.iter():
        if 'id' in item.attrib:
            identifier = item.attrib['id']
            require(identifier not in identifiers)
            identifiers[identifier] = item

    def resolve(item):
        visited = set()
        while 'ref' in item.attrib:
            key = item.attrib['ref']
            require(key not in visited and not list(item) and not item.text)
            visited.add(key)
            source = identifiers[key]
            require(item.tag == source.tag)
            item = source
        return item

    result = []
    for row in node.findall('row'):
        require(len(row) == len(cols))
        fields = dict(zip(cols, row))

        def raw(name):
            return (resolve(fields[name]).text or '').strip()

        time = str(unsigned(raw('time')))
        process = resolve(fields['process'])
        name = process.get('fmt', '')
        match = re.fullmatch(r'(.+) \(([1-9][0-9]*)\)', name)
        if match:
            name, pid = match[1], unsigned(match[2])
        else:
            pid = unsigned(resolve(process.find('pid')).text)
        if process.find('pid') is not None:
            require(unsigned(resolve(process.find('pid')).text) == pid)
        if kind == 'os-signpost':
            require(pid == target and name == 'DomportPlayground')
            # Discard unrelated signposts from the same application without
            # writing messages, backtraces, class names or labels anywhere.
            if (raw('subsystem'), raw('category'), raw('name')) != (
                    'dev.domport.startup', 'Footprint', 'DomportMemory'):
                continue
            message = raw('message')
            require(MARKER.fullmatch(message))
            result.append([time, pid, message])
        else:
            require(unsigned(raw('pid')) == pid)
            owner = unsigned(raw('responsible-pid'))
            if pid == target:
                require(name == 'DomportPlayground')
                service = 'app'
            else:
                match = SERVICE.fullmatch(name)
                require(owner == target and match)
                service = match[1]
            died = raw('recently-died').lower()
            require(died in ('true', 'false', '0', '1'))
            dead = died in ('true', '1')
            size = 0 if dead else unsigned(raw('memory-physical-footprint'))
            result.append([time, pid, owner, service, size, dead])
    require(result)
    return result


def main():
    directory = Path(sys.argv[1])
    pid = unsigned(sys.argv[2])
    require(directory.is_absolute() and not directory.is_symlink() and pid > 0)
    trace = directory / 'capture.trace'
    if trace.exists():
        require(not trace.is_symlink() and trace.is_dir() and not list(directory.glob('*.xml')))
        tables = from_trace(trace, pid)
    else:
        tables = from_xml(directory)
    selected = {}
    for kind, data in tables:
        selected[kind] = {'sha256': hashlib.sha256(data).hexdigest(), 'rows': parse(data, kind, pid)}
    # The output inventory is closed. Only numeric counters, public signpost
    # values and the four fixed process roles may cross this boundary.
    json.dump(selected, sys.stdout, separators=(',', ':'))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        # Neither filenames, other processes nor data from an export belong
        # in test logs, even when the export is malformed.
        sys.exit(1)
