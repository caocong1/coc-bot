"""Read-only test audit of native persisted rules; returns hashes/lengths, never content."""
import argparse
import hashlib
import json
import pathlib
import re
import sqlite3
import sys
import uuid


def digest(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def payloads(value, depth=0):
    if depth > 8:
        return
    if isinstance(value, dict):
        if value.get('source') == 'host_chat_guidance':
            yield value
        for child in value.values():
            yield from payloads(child, depth + 1)
    elif isinstance(value, list):
        for child in value:
            yield from payloads(child, depth + 1)
    elif isinstance(value, str):
        try:
            decoded = json.loads(value)
        except (ValueError, TypeError):
            return
        if decoded != value:
            yield from payloads(decoded, depth + 1)


def audit(group, task, session, expected_hash, expected_bytes, modules):
    root = pathlib.Path.home() / '.local/share/coc-bot-sandbox/tasks' / str(group) / str(uuid.UUID(task))
    path = root / 'fs/home/.local/share/devin/cli/sessions.db'
    db = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=5)
    try:
        row = db.execute('SELECT main_chain_id FROM sessions WHERE id=?', (session,)).fetchone()
        if not row:
            raise ValueError('native session not persisted')
        node = row[0]
        chain = []
        seen = set()
        while node is not None:
            if node in seen or len(seen) >= 4096:
                raise ValueError('invalid native chain')
            seen.add(node)
            parent, raw = db.execute('SELECT parent_node_id,chat_message FROM message_nodes WHERE session_id=? AND node_id=?', (session, node)).fetchone()
            chain.append(json.loads(raw))
            node = parent
        chain.reverse()
        frames = []
        guidance_calls = set()
        loaded = []
        for message in chain:
            if message.get('role') == 'system':
                text = message.get('content', '')
                for match in re.finditer(r'<rule\s+name="AGENTS"\s+path="/workspace/AGENTS\.md">\n(.*?)\n</rule>', text, re.S):
                    content = match.group(1).strip()
                    frames.append({'bytes': len(content.encode('utf-8')), 'sha256': digest(content),
                                   'truncated': 'Rule content truncated to' in content})
            if message.get('role') == 'assistant':
                for call in message.get('tool_calls', []):
                    arguments = call.get('arguments', {})
                    if isinstance(arguments, str):
                        try:
                            arguments = json.loads(arguments)
                        except ValueError:
                            arguments = {}
                    name = call.get('name', '')
                    if (name == 'mcp_call_tool' and arguments.get('tool_name') == 'read_chat_guidance'
                            or name == 'read_chat_guidance' or name.endswith('__read_chat_guidance')):
                        guidance_calls.add(call.get('id'))
            if message.get('role') == 'tool' and message.get('tool_call_id') in guidance_calls:
                for item in payloads(message.get('content', '')):
                    expected = modules.get(item.get('id'))
                    text = item.get('text', '')
                    actual_hash, actual_bytes = digest(text), len(text.encode('utf-8'))
                    valid = bool(expected and actual_hash == item.get('sha256') == expected['sha256']
                                 and actual_bytes == item.get('bytes') == expected['bytes']
                                 and item.get('revision') == expected['revision'])
                    loaded.append({'module': item.get('id'), 'bytes': actual_bytes, 'sha256': actual_hash, 'valid': valid})
        complete = any(frame['sha256'] == expected_hash and frame['bytes'] == expected_bytes and not frame['truncated'] for frame in frames)
        return {'complete': complete, 'nativeFrames': frames, 'guidance': loaded,
                'guidanceValid': all(item['valid'] for item in loaded)}
    finally:
        db.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--group', type=int, required=True)
    parser.add_argument('--task', required=True)
    parser.add_argument('--session', required=True)
    parser.add_argument('--sha256', required=True)
    parser.add_argument('--bytes', type=int, required=True)
    parser.add_argument('--modules')
    args = parser.parse_args()
    if args.group <= 0 or not re.fullmatch(r'[a-zA-Z0-9_-]{1,200}', args.session) or not re.fullmatch(r'[0-9a-f]{64}', args.sha256):
        raise ValueError('invalid audit identifier')
    modules = json.loads(args.modules) if args.modules is not None else json.load(sys.stdin)
    print(json.dumps(audit(args.group, args.task, args.session, args.sha256, args.bytes, modules)))
