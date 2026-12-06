#!/usr/bin/env python3
"""Print what a Python product's dependencies are, one requirement a line, for pip install -r.

What its pyproject.toml needs to build (build-system.requires), to run (project.dependencies) and its dev and test
extras, and any requirements*.txt beside it. The image of the dependencies installs them once; the batch's image then
installs the product itself in place without fetching its build backend again.
"""
import glob
import tomllib

with open('pyproject.toml', 'rb') as handle:
    pyproject = tomllib.load(handle)

project = pyproject.get('project', {})
wanted = list(pyproject.get('build-system', {}).get('requires', ['setuptools>=61']))
wanted += project.get('dependencies', [])
for extra in ('dev', 'test', 'tests'):
    wanted += project.get('optional-dependencies', {}).get(extra, [])
for requirements in sorted(glob.glob('requirements*.txt')):
    wanted.append(f'-r {requirements}')
print('\n'.join(dict.fromkeys(wanted)))
