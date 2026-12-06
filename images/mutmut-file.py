#!/usr/bin/env python3
"""Run mutmut over one file of a Python product and write its report in Stryker's shape (roadmap 2.80, item 6).

    python mutmut-file.py <config.json> --report <dir> [--workers N]

The config, written by the factory, names the file and the tests:
    {"file": "app/money.py", "testsDirs": ["tests/unit/"]}

mutmut 3 keeps its working copy in mutants/ of the folder it runs in, so two files at once would share it: each run
gets a copy of the product of its own, with a [tool.mutmut] that mutates only this file. What mutmut found
(`mutmut results --all true`) goes into <dir>/mutation.json in the shape mutation-testing-elements defines, which
Stryker for JavaScript and Stryker.NET write too, so the factory reads every stack's score the same way. A mutant's
place is its function's, as mutmut names a mutant by the function it changed.

It runs on the check server's Python image and on the factory's machine alike, and needs only the standard library
beside mutmut. It exits 0 when mutmut ran, whatever the mutants did; non-zero when the tests failed before any mutant.
"""
import argparse
import ast
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

# mutmut's word for each status, and the one Stryker's report uses.
STATUSES = {
    'killed': 'Killed',
    'survived': 'Survived',
    'no tests': 'NoCoverage',
    'timeout': 'Timeout',
    'suspicious': 'Timeout',
    'skipped': 'Ignored',
    'caught by type check': 'CompileError',
    'segfault': 'RuntimeError',
    'not checked': 'Pending',
}

# Folders that are not the product's source, left out of the copy.
LEFT_OUT = {'.git', 'mutants', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', 'reports', 'node_modules'}


def parse_arguments():
    """The command line.

    Returns:
        argparse.Namespace: config, report, workers
    """
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('config')
    parser.add_argument('--report', required=True)
    parser.add_argument('--workers', type=int, default=2)
    return parser.parse_args()


def read_config(path):
    """The file to mutate and the tests that judge it.

    Args:
        path (str): The config the factory wrote

    Returns:
        tuple[str, list[str]]: The file, relative to the product, and the test folders

    Raises:
        ValueError: When the file is not inside the product
    """
    with open(path, encoding='utf-8') as handle:
        config = json.load(handle)
    target = str(config.get('file', ''))
    if not target.endswith('.py') or target.startswith('/') or '..' in target.split('/'):
        raise ValueError(f'not a file of the product: {target}')
    tests = [str(folder) for folder in config.get('testsDirs', ['tests/'])]
    return target, tests


def copy_product(workspace):
    """A copy of the product to run mutmut in, without what is not its source.

    Args:
        workspace (str): The product's folder

    Returns:
        str: The copy's folder
    """
    copy = tempfile.mkdtemp(prefix='tihiro-mutmut-')
    shutil.copytree(
        workspace,
        copy,
        dirs_exist_ok=True,
        ignore=lambda folder, names: [name for name in names if name in LEFT_OUT or name.endswith('.egg-info')],
    )
    return copy


def point_mutmut_at(copy, target, tests):
    """Write a [tool.mutmut] that mutates only this file, in place of the product's own.

    mutmut copies its source paths into mutants/ and puts that first on the tests' path, so the whole package the file
    is in goes there, for its imports to resolve; only the one file gets mutants.

    Args:
        copy (str): The copy's folder
        target (str): The file
        tests (list[str]): The test folders
    """
    pyproject = os.path.join(copy, 'pyproject.toml')
    text = open(pyproject, encoding='utf-8').read() if os.path.exists(pyproject) else ''
    # The product's own section goes: a section ends where the next one starts.
    text = re.sub(r'(?ms)^\[tool\.mutmut\]\n.*?(?=^\[|\Z)', '', text)
    package = target.split('/')[0] if '/' in target else target
    section = (
        '\n[tool.mutmut]\n'
        f'source_paths = {json.dumps([package])}\n'
        f'only_mutate = {json.dumps([target])}\n'
        f'pytest_add_cli_args_test_selection = {json.dumps(tests)}\n'
    )
    with open(pyproject, 'w', encoding='utf-8') as handle:
        handle.write(text.rstrip('\n') + '\n' + section)


def statuses(copy):
    """Each mutant's status, as mutmut tells it.

    Args:
        copy (str): Where mutmut ran

    Returns:
        dict[str, str]: Status by mutant name
    """
    told = subprocess.run(
        [sys.executable, '-m', 'mutmut', 'results', '--all', 'true'],
        cwd=copy, capture_output=True, text=True, check=False,
    )
    found = {}
    for line in told.stdout.splitlines():
        name, _, status = line.strip().rpartition(': ')
        if name and status in STATUSES:
            found[name] = status
    return found


def function_places(source):
    """Where each function and method is, by the name mutmut gives it.

    Args:
        source (str): The file's text

    Returns:
        dict[str, dict]: Its place in Stryker's shape, by `x_<function>` or `xǁ<Class>ǁ<method>`
    """
    places = {}
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.ClassDef):
            for item in node.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    places[f'xǁ{node.name}ǁ{item.name}'] = item
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            places.setdefault(f'x_{node.name}', node)
    return {
        key: {
            'start': {'line': node.lineno, 'column': node.col_offset + 1},
            'end': {'line': node.end_lineno or node.lineno, 'column': (node.end_col_offset or 0) + 1},
        }
        for key, node in places.items()
    }


def report(workspace, target, found):
    """The report of one file in the shape of mutation-testing-elements.

    Args:
        workspace (str): The product's folder
        target (str): The file
        found (dict[str, str]): Status by mutant name

    Returns:
        dict: The report
    """
    source = open(os.path.join(workspace, target), encoding='utf-8').read()
    places = function_places(source)
    module = target[:-3].replace('/', '.')
    mutants = []
    for name, status in sorted(found.items()):
        if not name.startswith(module + '.'):
            continue
        key = name[len(module) + 1:].rsplit('__mutmut_', 1)[0]
        place = places.get(key, {'start': {'line': 1, 'column': 1}, 'end': {'line': 1, 'column': 1}})
        mutants.append({'id': name, 'mutatorName': 'mutmut', 'status': STATUSES[status], 'location': place})
    return {
        'schemaVersion': '1',
        'thresholds': {'high': 80, 'low': 60},
        'files': {target: {'language': 'python', 'source': source, 'mutants': mutants}},
    }


def main():
    """Run mutmut over the file and write its report.

    Returns:
        int: 0 when mutmut ran; its own code when the tests failed before any mutant
    """
    arguments = parse_arguments()
    workspace = os.getcwd()
    target, tests = read_config(arguments.config)
    copy = copy_product(workspace)
    try:
        point_mutmut_at(copy, target, tests)
        ran = subprocess.run(
            [sys.executable, '-m', 'mutmut', 'run', '--max-children', str(arguments.workers)],
            cwd=copy, check=False,
        )
        found = statuses(copy)
        if not found and ran.returncode != 0:
            return ran.returncode
        os.makedirs(os.path.join(workspace, arguments.report), exist_ok=True)
        with open(os.path.join(workspace, arguments.report, 'mutation.json'), 'w', encoding='utf-8') as handle:
            json.dump(report(workspace, target, found), handle)
        return 0
    finally:
        shutil.rmtree(copy, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main())
