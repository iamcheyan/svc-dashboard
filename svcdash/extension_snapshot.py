"""Public extension inventory: fixed display vocabulary and aggregate counts only."""
import json
import time

from svcdash import extension_library

PERIODS = ('7', '30')
AGENTS = {'agy': 'Antigravity', 'cindy': 'Cindy', 'claude': 'Claude Code', 'codebuddy': 'CodeBuddy',
          'codex': 'Codex', 'cursor': 'Cursor', 'gemini': 'Gemini CLI', 'grok': 'Grok',
          'hermes': 'Hermes', 'kimi': 'Kimi', 'kiro-cli': 'Kiro', 'omp': 'OMP', 'opencode': 'OpenCode',
          'pi': 'Pi', 'qoder': 'Qoder', 'trae': 'Trae', 'zcode': 'ZCode'}
MCP = {
    'context7': 'Library and framework documentation lookup.',
    'github': 'Repository, issue and pull request tools.',
    'magpie-artifacts': 'Create and manage agent artifacts.',
    'magpie-image': 'Image generation tools.',
    'magpie-memory': 'Search and organize agent memory.',
    'playwright': 'Browser automation and web testing.',
    'context-mode': 'Manage the size of tool output in agent context.',
    'cua_repl': 'Computer-use tools.',
}
SKILLS = {
    'magpie-quota': 'Review model allowance and reset times.',
    'magpie-api': 'Inspect model availability and routing information.',
    'magpie-setup': 'Configure model providers and routing.',
    'magpie-sessions': 'Search agent session history.',
    'dogfood': 'Run exploratory web application QA.',
    'github-pages-asset-recovery': 'Diagnose missing GitHub Pages assets.',
    'hermes-devops-development-repository-workflow': 'Maintain development repositories and verify delivery.',
    'hermes-software-development-test-driven-development': 'Build changes using a test-first workflow.',
    'hermes-web-frontend-vanilla-js-web-frontend': 'Develop dependency-free web interfaces.',
    'hermes-devops-linux-ops': 'Inspect Linux services and resource usage.',
    'hermes-devops-headless-browser-linux': 'Verify web pages in headless Chrome.',
    'hermes-software-development-systematic-debugging': 'Reproduce issues and isolate their root causes.',
    'hermes-github-github-actions-build-verification': 'Verify GitHub Actions builds and deployment.',
    'hermes-github-github-pr-workflow': 'Prepare, review and verify pull requests.',
    'hermes-github-github-code-review': 'Review GitHub changes and provide feedback.',
    'hermes-github-github-issues': 'Triage and track GitHub issues.',
    'hermes-software-development-codebase-inspection': 'Inspect codebase structure and metrics.',
    'hermes-software-development-static-site-redesign': 'Redesign static sites and verify responsive layouts.',
    'hermes-devops-github-pages-custom-domain': 'Configure and verify Pages custom domains.',
    'hermes-productivity-pdf': 'Inspect and process PDF documents.',
    'hermes-productivity-xlsx': 'Read, generate and validate spreadsheets.',
    'hermes-productivity-docx': 'Read and edit Word documents.',
    'hermes-devops-server-rendered-dashboard-diagnostics': 'Diagnose dashboard rendering and performance.',
}
TRANSPORTS = ('', 'stdio', 'http', 'sse')


def _count(value, limit=10**9):
    return type(value) is int and 0 <= value <= limit


def _rows(value):
    return (row for row in value if isinstance(row, dict)) if isinstance(value, list) else ()


def project(library, overviews, sampled=None):
    """Copy only reviewed vocabulary and numbers. Unknown entries contribute counts, never labels."""
    if not isinstance(library, dict) or library.get('ok') is not True:
        return None
    mcp, skills = {}, {}
    hidden = {'mcp': set(), 'skills': set()}
    for kind, vocabulary, target in (('mcp', MCP, mcp), ('skills', SKILLS, skills)):
        for row in _rows(library.get(kind)):
            name = row.get('name')
            if not isinstance(name, str):
                continue
            if name not in vocabulary:
                hidden[kind].add(name)
                continue
            if kind == 'mcp':
                count = row.get('agentCount')
                if not _count(count, 1000):
                    continue
                transport = row.get('transport')
                item = {'name': name, 'description': MCP[name], 'agentCount': count,
                        'transport': transport if transport in TRANSPORTS else ''}
                if name not in target or count > target[name]['agentCount']:
                    target[name] = item
            else:
                agents = row.get('agents')
                known = {agent for agent in agents if isinstance(agent, str) and agent in AGENTS} if isinstance(agents, list) else set()
                target.setdefault(name, set()).update(known)
    used = set().union(*skills.values())
    usage = {}
    for days in PERIODS:
        overview = overviews.get(days)
        source = overview.get('skills') if isinstance(overview, dict) else None
        if not isinstance(source, dict) or not _count(source.get('calls')):
            continue
        top = {}
        for row in _rows(source.get('top')):
            name, calls, sessions = (row.get(k) for k in ('name', 'calls', 'sessions'))
            if isinstance(name, str) and name in skills and _count(calls, source['calls']) and calls and _count(sessions, calls):
                top.setdefault(name, {'name': name, 'calls': calls, 'sessions': sessions})
        usage[days] = {'calls': source['calls'], 'top': sorted(top.values(), key=lambda row: (-row['calls'], row['name']))}
    return {'ok': True, 'sampledAt': sampled if sampled is not None else int(time.time()),
            'agents': [{'id': agent, 'name': AGENTS[agent]} for agent in sorted(used)],
            'mcp': sorted(mcp.values(), key=lambda row: row['name']),
            'skills': [{'name': name, 'description': SKILLS[name], 'agents': sorted(skills[name])} for name in sorted(skills)],
            'hidden': {kind: len(names) for kind, names in hidden.items()}, 'skillUsage': usage}


def _overview(days):
    from svcdash.magpie_native import read
    status, _, payload = read('sessions/overview', f'days={days}')
    if status == 200:
        try:
            return json.loads(payload)
        except ValueError:
            pass


def collect():
    code, library = extension_library.read()
    if code == 200:
        return project(library, {days: _overview(days) for days in PERIODS})


def _keys(value, keys):
    return isinstance(value, dict) and set(value) == set(keys.split())


def valid_snapshot(value):
    """Validate the exact downloadable shape; prose and identifiers must match the reviewed map."""
    if not _keys(value, 'ok sampledAt agents mcp skills hidden skillUsage') or value['ok'] is not True:
        return False
    if not _count(value['sampledAt'], 10**11) or not value['sampledAt']:
        return False
    if not _keys(value['hidden'], 'mcp skills') or not all(_count(n) for n in value['hidden'].values()):
        return False
    for field, vocab, keys in (('agents', AGENTS, 'id name'), ('mcp', MCP, 'name description transport agentCount'),
                               ('skills', SKILLS, 'name description agents')):
        rows = value[field]
        if not isinstance(rows, list) or len(rows) > len(vocab):
            return False
        seen = set()
        for row in rows:
            if not _keys(row, keys):
                return False
            name = row['id' if field == 'agents' else 'name']
            if not isinstance(name, str) or name not in vocab or name in seen:
                return False
            seen.add(name)
            if (row['name'] if field == 'agents' else row['description']) != vocab[name]:
                return False
            if field == 'mcp' and (row['transport'] not in TRANSPORTS or not _count(row['agentCount'], 1000)):
                return False
            if field == 'skills' and (not isinstance(row['agents'], list) or len(row['agents']) > len(AGENTS)
                                      or any(not isinstance(a, str) or a not in declared for a in row['agents'])
                                      or len(set(row['agents'])) != len(row['agents'])):
                return False
        if field == 'agents':
            declared = seen
    usage = value['skillUsage']
    if not isinstance(usage, dict) or set(usage) - set(PERIODS):
        return False
    for window in usage.values():
        if not _keys(window, 'calls top') or not _count(window['calls']) or not isinstance(window['top'], list) or len(window['top']) > len(seen):
            return False
        ranked = set()
        for row in window['top']:
            if (not _keys(row, 'name calls sessions') or not isinstance(row['name'], str) or row['name'] not in seen
                    or row['name'] in ranked or not _count(row['calls'], window['calls']) or not row['calls']
                    or not _count(row['sessions'], row['calls'])):
                return False
            ranked.add(row['name'])
    return True
