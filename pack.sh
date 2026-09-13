#!/usr/bin/env bash

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$script_dir"

if ! command -v node >/dev/null 2>&1; then
    echo 'Node.js was not found. Install Node.js before executing pack.sh.' >&2
    exit 1
fi

manifest_name="$(node -p "require('./package.json').name")"
manifest_version="$(node -p "require('./package.json').version")"
manifest_publisher="$(node -p "require('./package.json').publisher")"
vsix_name="${manifest_name}-${manifest_version}.vsix"
vsix_path="$script_dir/$vsix_name"
vsce_path="$script_dir/node_modules/.bin/vsce"

if [[ ! -x "$vsce_path" ]]; then
    echo 'VSCE was not found. Run npm install before executing pack.sh.' >&2
    exit 1
fi

echo "Packaging $vsix_name..."
if "$vsce_path" package --out "$vsix_path"; then
    :
else
    exit_code=$?
    echo "VSIX packaging failed with exit code $exit_code." >&2
    exit "$exit_code"
fi

code_path=''
if command -v code >/dev/null 2>&1; then
    command_path="$(command -v code)"
    if [[ -x "$command_path" ]]; then
        code_path="$command_path"
    fi
fi

if [[ -z "$code_path" ]]; then
    code_candidates=(
        '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'
        "${HOME:-}/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
        '/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code'
        "${HOME:-}/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code"
    )

    for candidate in "${code_candidates[@]}"; do
        if [[ -x "$candidate" ]]; then
            code_path="$candidate"
            break
        fi
    done
fi

if [[ -z "$code_path" ]]; then
    echo 'VS Code CLI was not found. Add code to PATH or install Visual Studio Code.' >&2
    exit 1
fi

echo "Installing $vsix_name into VS Code..."
if "$code_path" --install-extension "$vsix_path" --force; then
    :
else
    exit_code=$?
    echo "VS Code extension installation failed with exit code $exit_code." >&2
    exit "$exit_code"
fi

echo "Installed ${manifest_publisher}.${manifest_name}@${manifest_version} successfully."
echo 'Run "Developer: Reload Window" in VS Code to load the new build.'
