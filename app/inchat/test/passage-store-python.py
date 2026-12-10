"""Run serve.py's real PassageStore against a fixture supplied by the TypeScript differential test."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

app_dir = Path(__file__).resolve().parents[2]
repo = Path(sys.argv[1]).resolve()
case = json.load(sys.stdin)
path = case['path']
writer = case['writer']
who = writer['key']
actor = case['actor']['name']
reviews = (repo / path).parent

os.environ['CASTOR_PEOPLE'] = str(repo / '.descant' / 'people.json')
os.environ['DESCANT_CONFIG_DIR'] = str(repo / '.descant')
sys.path.insert(0, str(app_dir))
import serve
serve.REPO_ROOT = repo


def git(*args):
    return subprocess.check_output(['git', '-C', str(repo), *args], text=True)


def snapshot():
    return serve.PassageStore(path).payload()


def resolve(data, history):
    if isinstance(data, dict):
        return {key: resolve(value, history) for key, value in data.items()}
    if isinstance(data, list):
        return [resolve(item, history) for item in data]
    if not isinstance(data, str) or not data.startswith('@'):
        return data
    value = history
    for part in data[1:].split('.'):
        value = value[int(part)] if isinstance(value, list) else value[part]
    return value


def checked_file(name):
    target = repo / name
    target.parent.mkdir(parents=True, exist_ok=True)
    return target


if 'existing' not in case:
    # The fixture has its own author and inherits no hooks or network remotes.
    checked_file('.descant/people.json').write_text(
        json.dumps({who: f"{writer['name']} <{writer['email']}>"}), encoding='utf-8')
    serve.AUTHORS = serve._load_people()
    serve.FOUNDERS = (who,)
    shutil.copy2(app_dir.parents[1] / 'check.sh', repo / 'check.sh')
    git('init', '-q')
    git('config', 'user.name', writer['name'])
    git('config', 'user.email', writer['email'])
    for name, value in case['seed'].items():
        checked_file(name).write_bytes(value.encode('utf-8'))
    git('add', '.')
    git('commit', '-qm', 'Seed an article')

history = {}
for step in case['steps']:
    name, method = step['name'], step['method']
    body = resolve(step.get('body', {}), history)
    try:
        if method == 'get':
            data = snapshot()
        elif method == 'write':
            (repo / path).write_bytes(body['text'].encode('utf-8'))
            git('commit', '-qam', 'Edit the article directly')
            data = snapshot()
        else:
            store = serve.PassageStore(path)
            if method == 'agent':
                body.update(actor=actor, principal=who)
                principal, by, basis = serve.agent_interface.version_attribution(serve._agent_app(), body)
                data = store.agent_action(body, principal, by, basis)
            else:
                data = store.founder_action(body, who)
        status = 200
    except serve.PassageRefused as refused:
        status, data = refused.code, refused.payload
    except ValueError as error:
        status, data = 400, {'ok': False, 'error': str(error)}
    history[name] = {'status': status, 'body': data}

files = {p.relative_to(repo).as_posix(): p.read_bytes().decode('utf-8')
         for p in reviews.rglob('*.md') if p.is_file()}
json.dump({'history': history, 'files': files}, sys.stdout, ensure_ascii=False)
